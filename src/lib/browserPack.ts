import type { PackProgress, SnapshotFailure, SnapshotResponse } from '../../shared/types';
import {
  continueSnapshotPack,
  setPackFetch,
  startSnapshotFromHtml,
  type SnapshotPackRun,
} from '../../worker/snapshot';
import { workerFetch, workerUrl } from './worker';

type ProgressListener = (progress: PackProgress) => void;

let installed = false;
let activeCookies = '';

function installProxyFetch(): void {
  if (installed) return;
  installed = true;
  setPackFetch(async (input, init) => {
    const target =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const headers = new Headers(init?.headers ?? undefined);
    const kind = headers.get('x-wm-kind') ?? '';
    const referer = headers.get('referer') ?? '';
    const response = await fetch(workerUrl('/api/proxy'), {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: '*/*' },
      body: JSON.stringify({
        url: target,
        pageUrl: referer,
        kind,
        cookies: activeCookies,
      }),
      signal: init?.signal ?? undefined,
    });
    const upstreamHeader = response.headers.get('x-wm-upstream-status');
    if (upstreamHeader === null) return response;
    const upstreamStatus = Number(upstreamHeader);
    if (!Number.isFinite(upstreamStatus) || upstreamStatus < 200 || upstreamStatus === response.status) return response;
    const nullBody = upstreamStatus === 204 || upstreamStatus === 205 || upstreamStatus === 304;
    return new Response(nullBody ? null : response.body, {
      status: upstreamStatus,
      statusText: response.statusText,
      headers: response.headers,
    });
  });
}

function decodeHeader(value: string | null): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface PackSourceOk {
  ok: true;
  html: string;
  finalUrl: string;
  title: string;
  host: string;
}

export interface PackSourceFailure {
  ok: false;
  response: SnapshotFailure;
}

export type PackSourceResult = PackSourceOk | PackSourceFailure;

export async function fetchPackSource(
  url: string,
  ignoreRobots: boolean,
  cookies: string,
  signal: AbortSignal,
): Promise<PackSourceResult> {
  const query = `?url=${encodeURIComponent(url)}${ignoreRobots ? '&ignoreRobots=1' : ''}`;
  const headers: Record<string, string> = { Accept: 'text/html, application/json' };
  if (cookies) headers['X-WM-Cookies'] = cookies;
  const response = await workerFetch(`/api/pack-source${query}`, {
    method: 'GET',
    headers,
    cache: 'no-store',
    signal,
  });
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!response.ok || contentType.includes('application/json')) {
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (data && typeof data === 'object' && 'ok' in data) {
      return { ok: false, response: data as SnapshotFailure };
    }
    return {
      ok: false,
      response: {
        ok: false,
        code: 'network',
        message: 'Webmapper could not read this page. Try again or open the live page.',
        url,
      },
    };
  }
  const html = await response.text();
  const finalUrl = decodeHeader(response.headers.get('x-wm-final-url')) || url;
  const title = decodeHeader(response.headers.get('x-wm-title'));
  const host = decodeHeader(response.headers.get('x-wm-host'));
  if (!html) {
    return {
      ok: false,
      response: {
        ok: false,
        code: 'unpackable',
        message: 'Webmapper could not keep a copy of this page to pack into a snapshot.',
        url: finalUrl,
      },
    };
  }
  return { ok: true, html, finalUrl, title, host };
}

export async function packHtmlInBrowser(
  html: string,
  finalUrl: string,
  requestedUrl: string,
  advanced: boolean,
  cookies: string,
  onProgress?: ProgressListener,
  deadline?: number,
): Promise<SnapshotResponse> {
  installProxyFetch();
  activeCookies = cookies;
  const packStartedAt = Date.now();
  const packDeadline = deadline ?? packStartedAt + 30_000;
  try {
    let run: SnapshotPackRun = await startSnapshotFromHtml(
      html,
      finalUrl,
      requestedUrl,
      advanced,
      onProgress,
      480,
      Math.max(1, packDeadline - Date.now()),
    );
    let rounds = 0;
    while (run.status === 'pending' && rounds < 24) {
      const remaining = packDeadline - Date.now();
      if (remaining <= 0) break;
      run = await continueSnapshotPack(run.session, onProgress, remaining);
      rounds += 1;
    }
    if (run.status === 'pending') {
      const elapsed = ((Date.now() - packStartedAt) / 1000).toFixed(1);
      return {
        ok: false,
        code: 'timeout',
        message: `This page took too long to pack (${elapsed}s elapsed). Webmapper stopped instead of keeping your browser waiting. Try again or open the live page.`,
        url: requestedUrl,
      };
    }
    if (run.response.ok) {
      const html = run.response.snapshot.html || '';
      const bytes = new TextEncoder().encode(html).byteLength;
      const importMapMatch = /<script type="importmap">([\s\S]*?)<\/script>/i.exec(html);
      const importMapChars = importMapMatch ? importMapMatch[1].length : 0;
      // Module-heavy pages with a huge packed HTML document can exhaust a
      // browser tab while starting. Stop before loading the frame and show a
      // measured size card instead of crashing.
      if (bytes > 9_000_000 && importMapChars > 6_500_000) {
        const mb = (bytes / 1_000_000).toFixed(1);
        return {
          ok: false,
          code: 'too_large',
          message: `This page is too large to run offline (${mb} MB packed). Webmapper stopped before loading it to keep your browser safe. Open the live page instead.`,
          url: run.response.snapshot.url || requestedUrl,
        };
      }
    }
    return run.response;
  } catch {
    return {
      ok: false,
      code: 'network',
      message: 'Webmapper could not pack this page in your browser. Try again or open the live page.',
      url: requestedUrl,
    };
  } finally {
    activeCookies = '';
  }
}
