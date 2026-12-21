import type { PackProgress, SnapshotFailure, SnapshotResponse } from '../../shared/types';
import {
  continueSnapshotPack,
  setPackFetch,
  startSnapshotFromHtml,
  type SnapshotPackRun,
} from '../../worker/snapshot';
import { workerFetch } from './worker';
import { hostnameOf, isScriptAsset, readSettings } from './settings';

type ProgressListener = (progress: PackProgress) => void;

let installed = false;
let activeCookies = '';
let activePageUrl = '';

interface ProxyQueueItem {
  url: string;
  kind: string;
  referer: string;
  cookies: string;
  signal?: AbortSignal;
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
}

let proxyQueue: ProxyQueueItem[] = [];
let proxyFlushTimer: number | null = null;

function decodeDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  const comma = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || comma < 0) return null;
  const meta = dataUrl.slice(5, comma);
  const isBase64 = /;base64$/i.test(meta);
  const mime = meta.replace(/;base64$/i, '') || 'application/octet-stream';
  if (!isBase64) return null;
  try {
    const bin = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return { mime, bytes };
  } catch {
    return null;
  }
}

function proxyKindCategory(kind: string): 'js' | 'css' | 'media' | 'other' {
  const k = kind.toLowerCase();
  if (k === 'js' || k === 'worker' || k === 'script') return 'js';
  if (k === 'css') return 'css';
  if (k === 'media') return 'media';
  return 'other';
}

function proxyBatchLimit(category: 'js' | 'css' | 'media' | 'other'): number {
  if (category === 'js') return 24;
  if (category === 'css') return 16;
  if (category === 'media') return 2;
  return 16;
}

async function proxyFetchOne(item: ProxyQueueItem): Promise<Response> {
  const response = await workerFetch('/api/proxy', {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Accept: '*/*' },
    body: JSON.stringify({
      url: item.url,
      pageUrl: item.referer,
      kind: item.kind,
      cookies: item.cookies,
    }),
    signal: item.signal,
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
}

function errorStatus(error: string | undefined): number {
  if (!error) return 502;
  if (error.startsWith('http-')) {
    const code = Number(error.slice(5));
    if (Number.isFinite(code) && code >= 400 && code < 600) return code;
  }
  if (error === 'tracker') return 403;
  if (error === 'too-large') return 413;
  if (error === 'invalid' || error === 'invalid-url') return 400;
  return 502;
}

async function runProxyBatch(batch: ProxyQueueItem[]): Promise<void> {
  const pageUrl = batch.find((item) => item.referer)?.referer || '';
  try {
    const response = await workerFetch('/api/fetch-assets', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        pageUrl,
        items: batch.map((item) => ({ url: item.url, kind: item.kind || undefined })),
      }),
    });
    if (!response.ok) throw new Error(`fetch-assets-${response.status}`);
    const data = (await response.json()) as { ok?: boolean; results?: Array<{ url?: string; dataUrl?: string; error?: string }> };
    if (!data || data.ok !== true || !Array.isArray(data.results)) throw new Error('fetch-assets-invalid');
    const byUrl = new Map<string, { dataUrl?: string; error?: string }>();
    for (const row of data.results) {
      if (row && typeof row.url === 'string') byUrl.set(row.url, row);
    }
    for (let index = 0; index < batch.length; index += 1) {
      const item = batch[index];
      if (item.signal?.aborted) {
        item.reject(new DOMException('Aborted', 'AbortError'));
        continue;
      }
      const row = data.results[index] ?? byUrl.get(item.url);
      if (row && typeof row.dataUrl === 'string' && row.dataUrl.startsWith('data:')) {
        const decoded = decodeDataUrl(row.dataUrl);
        if (decoded) {
          item.resolve(
            new Response(decoded.bytes as unknown as BodyInit, {
              status: 200,
              statusText: 'OK',
              headers: { 'Content-Type': decoded.mime, 'X-WM-Upstream-Status': '200' },
            }),
          );
          continue;
        }
      }
      item.resolve(new Response(null, { status: errorStatus(row?.error), statusText: row?.error || 'fetch-error' }));
    }
  } catch {
    // Keep older or temporarily failing batch endpoints working by falling
    // back to the per-resource proxy path.
    await Promise.all(
      batch.map(async (item) => {
        try {
          item.resolve(await proxyFetchOne(item));
        } catch (error) {
          item.reject(error);
        }
      }),
    );
  }
}

function flushProxyQueue(): void {
  while (proxyQueue.length > 0) {
    const first = proxyQueue[0];
    const category = proxyKindCategory(first.kind);
    const limit = proxyBatchLimit(category);
    const batch: ProxyQueueItem[] = [];
    let index = 0;
    while (index < proxyQueue.length && batch.length < limit) {
      if (proxyKindCategory(proxyQueue[index].kind) === category) {
        batch.push(proxyQueue.splice(index, 1)[0]);
      } else {
        index += 1;
      }
    }
    void runProxyBatch(batch);
  }
}

function queueProxyFetch(item: ProxyQueueItem): void {
  proxyQueue.push(item);
  if (proxyFlushTimer !== null) return;
  proxyFlushTimer = window.setTimeout(() => {
    proxyFlushTimer = null;
    flushProxyQueue();
  }, 20);
}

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
    const cookies = activeCookies;
    return await new Promise<Response>((resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const settings = readSettings();
      if (settings.offline) {
        resolve(new Response(null, { status: 503, statusText: 'offline' }));
        return;
      }
      if (settings.lightMode || settings.externalFilesOff) {
        const pageHost = hostnameOf(activePageUrl || referer);
        if (pageHost && hostnameOf(target, activePageUrl || referer) !== pageHost) {
          resolve(new Response(null, { status: 404, statusText: 'external-off' }));
          return;
        }
      }
      if ((settings.lightMode || settings.scriptsOff) && isScriptAsset(target, kind)) {
        resolve(new Response(null, { status: 404, statusText: 'scripts-off' }));
        return;
      }
      if (cookies) {
        proxyFetchOne({
          url: target,
          kind,
          referer,
          cookies,
          signal: init?.signal ?? undefined,
          resolve,
          reject,
        }).then(resolve, reject);
        return;
      }
      queueProxyFetch({
        url: target,
        kind,
        referer,
        cookies,
        signal: init?.signal ?? undefined,
        resolve,
        reject,
      });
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

interface PackSourceOk {
  ok: true;
  html: string;
  finalUrl: string;
  title: string;
  host: string;
}

interface PackSourceFailure {
  ok: false;
  response: SnapshotFailure;
}

type PackSourceResult = PackSourceOk | PackSourceFailure;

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
  activePageUrl = finalUrl || requestedUrl;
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
      const knownBytes = run.response.snapshot.stats?.bytes;
      const bytes = typeof knownBytes === 'number' ? knownBytes : new TextEncoder().encode(html).byteLength;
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
    activePageUrl = '';
  }
}
