import type {
  PackProgress,
  PackStage,
  PageData,
  PageFailure,
  PageResponse,
  SnapshotResponse,
  SnapshotStreamEvent,
} from '../shared/types';
import { canonicalUrlKey, normalizeInputUrl } from '../shared/url';
import { mapPage } from './fetch-page';
import { isPublicHost } from './host';
import {
  continueSnapshotPack,
  fetchLiveApi,
  fetchPendingAssets,
  packFrameSnapshot,
  setMapPageLoader,
  startSnapshotFromHtml,
  startSnapshotPack,
  type SnapshotCachedResource,
  type SnapshotPackRun,
  type SnapshotTextSession,
} from './snapshot';
import { relayWebSocket, type WsRelayInput } from './ws-relay';

setMapPageLoader(mapPage);

interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  ASSETS?: AssetFetcher;
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('origin');
  return {
    // Reflect the caller's origin so the browser can send Cloudflare's own
    // workers.dev clearance cookie when its security check asks for one.
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, X-WM-Encoding, X-WM-Cookies, Range, If-Range, Next-Action',
    'Access-Control-Expose-Headers': 'X-WM-Gzip, Content-Encoding, X-WM-Final-Url, X-WM-Title, X-WM-Host, X-WM-Upstream-Status, Content-Range, Accept-Ranges, Content-Length',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function jsonText(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function json(data: unknown, status = 200): Response {
  return jsonText(JSON.stringify(data), status);
}

// Large final snapshots can cross edge response-size limits. Compress big JSON
// bodies so they stay small on the wire; browsers and fetch decode them normally.
async function jsonTextMaybeGzip(text: string, request: Request, status = 200, gzipMaxChars = 300_000): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  // Compress small bodies. Large pack sessions and snapshots go out as plain
  // JSON: compressing them inside the Worker (buffered or streamed) added CPU
  // and memory pressure that hit the free-plan limits on big pages.
  if (
    text.length > 20_000 &&
    text.length <= gzipMaxChars &&
    /\bgzip\b/i.test(request.headers.get('accept-encoding') ?? '')
  ) {
    try {
      const source = new Response(text).body;
      if (source) {
        const compressed = source.pipeThrough(new CompressionStream('gzip'));
        const bytes = await new Response(compressed).arrayBuffer();
        headers['Content-Encoding'] = 'gzip';
        headers['X-WM-Gzip'] = '1';
        headers.Vary = 'Accept-Encoding';
        return new Response(bytes, { status, headers });
      }
    } catch {
      // Fall back to the plain body below.
    }
  }
  return new Response(text, { status, headers });
}

// A crawl often asks for the same page again (retry, reload, second tab), and
// duplicate requests can arrive together. Keep the serialized JSON briefly in
// the worker isolate and share one in-flight request for the same address.
const PAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const PAGE_CACHE_FAIL_TTL_MS = 20 * 1000;
const PAGE_CACHE_LIMIT = 16;
const PAGE_CACHE_MAX_CHARS = 600_000;

interface CachedPage {
  expires: number;
  json: string;
}

const pageCache = new Map<string, CachedPage>();
const pageInflight = new Map<string, Promise<CachedPage>>();

function rememberPage(key: string, entry: CachedPage): void {
  if (entry.json.length > PAGE_CACHE_MAX_CHARS) return;
  if (pageCache.size >= PAGE_CACHE_LIMIT && !pageCache.has(key)) {
    const oldest = pageCache.keys().next().value;
    if (oldest !== undefined) pageCache.delete(oldest);
  }
  pageCache.set(key, entry);
}

async function cachedPage(key: string, target: string, ignoreRobots = false): Promise<CachedPage> {
  const cached = pageCache.get(key);
  if (cached && cached.expires > Date.now()) return cached;
  let pending = pageInflight.get(key);
  if (!pending) {
    pending = (async () => {
      let result: PageResponse;
      try {
        result = await mapPage(target, { ignoreRobots });
      } catch {
        result = {
          ok: false,
          code: 'http_error',
          message: 'Something went wrong while reading this page. Try again or map another address.',
          url: target,
        };
      }
      const entry: CachedPage = {
        expires: Date.now() + (result.ok ? PAGE_CACHE_TTL_MS : PAGE_CACHE_FAIL_TTL_MS),
        json: JSON.stringify(result),
      };
      rememberPage(key, entry);
      return entry;
    })().finally(() => {
      pageInflight.delete(key);
    });
    pageInflight.set(key, pending);
  }
  return pending;
}

const SNAP_CACHE_TTL_MS = 5 * 60 * 1000;
const SNAP_CACHE_FAIL_TTL_MS = 20 * 1000;
const SNAP_CACHE_LIMIT = 1;

interface CachedSnapshot {
  expires: number;
  json: string;
}

const snapshotCache = new Map<string, CachedSnapshot>();

function rememberSnapshot(key: string, entry: CachedSnapshot): void {
  if (entry.json.length > 2_500_000) return;
  if (snapshotCache.size >= SNAP_CACHE_LIMIT && !snapshotCache.has(key)) {
    const oldest = snapshotCache.keys().next().value;
    if (oldest !== undefined) snapshotCache.delete(oldest);
  }
  snapshotCache.set(key, entry);
}

function pendingResponse(
  session: SnapshotTextSession,
  pendingCount: number,
  request: Request,
  progress?: PackProgress[],
): Promise<Response> {
  return (async () => {
    return jsonTextMaybeGzip(
      JSON.stringify({
        ok: false,
        code: 'assets_pending',
        session,
        pendingCount,
        message: 'Webmapper is still packing this page.',
        ...(progress && progress.length > 0 ? { progress } : {}),
      }),
      request,
      202,
    );
  })();
}

function acceptsSnapshotStream(request: Request): boolean {
  return (request.headers.get('accept') ?? '').toLowerCase().includes('application/x-ndjson');
}

function streamSnapshotRun(
  run: (report: (progress: PackProgress) => void) => Promise<SnapshotPackRun>,
  initialStage?: PackStage,
): Response {
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let closed = false;
  let writes: Promise<void> = Promise.resolve();
  const enqueueText = async (text: string): Promise<void> => {
    const bytes = encoder.encode(text);
    const chunkSize = 64 * 1024;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      if (closed) return;
      await writer.write(bytes.subarray(offset, offset + chunkSize));
    }
  };
  const send = (event: SnapshotStreamEvent) => {
    if (closed) return;
    let text: string;
    try {
      text = `${JSON.stringify(event)}\n`;
    } catch {
      closed = true;
      return;
    }
    writes = writes.then(() => enqueueText(text)).catch(() => {
      closed = true;
    });
  };
  const finish = async () => {
    if (initialStage) send({ type: 'progress', stage: initialStage });
    try {
      const result = await run((progress) => send({ type: 'progress', ...progress }));
      if (result.progress) {
        for (const progress of result.progress) send({ type: 'progress', ...progress });
      }
      if (result.status === 'pending') {
        send({
          type: 'pending',
          ok: false,
          code: 'assets_pending',
          session: result.session,
          pendingCount: result.pendingCount,
          progress: result.progress,
          message: 'Webmapper is still packing this page.',
        });
      } else {
        send({ type: 'result', response: result.response });
      }
    } catch {
      send({
        type: 'result',
        response: {
          ok: false,
          code: 'worker',
          message: 'The Webmapper Worker stopped while packing this page. This is not the site. Try again, use the static reader, or open the live page.',
          url: '',
        },
      });
    }
    await writes;
    closed = true;
    try {
      await writer.close();
    } catch {
      // The browser may have closed the stream already.
    }
  };
  void finish();
  return new Response(readable, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-WM-Stream': 'writer',
    },
  });
}

function storeSnapshotResult(key: string, result: SnapshotResponse): string {
  const entry: CachedSnapshot = {
    expires: Date.now() + (result.ok ? SNAP_CACHE_TTL_MS : SNAP_CACHE_FAIL_TTL_MS),
    json: JSON.stringify(result),
  };
  rememberSnapshot(key, entry);
  return entry.json;
}

function sanitizeCachedResources(raw: unknown): SnapshotCachedResource[] | null {
  if (!Array.isArray(raw) || raw.length > 240) return null;
  const out: SnapshotCachedResource[] = [];
  let textBudget = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const res = item as Record<string, unknown>;
    if (typeof res.url !== 'string' || res.url.length > 2048) return null;
    if (res.kind !== 'css' && res.kind !== 'js' && res.kind !== 'data') return null;
    if (res.text !== undefined && typeof res.text !== 'string') return null;
    if (res.textRef !== undefined && (typeof res.textRef !== 'string' || res.textRef.length > 2048)) return null;
    if (res.base64 !== undefined && typeof res.base64 !== 'string') return null;
    const size = (typeof res.text === 'string' ? res.text.length : 0) + (typeof res.base64 === 'string' ? res.base64.length : 0);
    textBudget += size;
    if (textBudget > 24_000_000) return null;
    out.push({
      ok: Boolean(res.ok),
      url: res.url,
      finalUrl: typeof res.finalUrl === 'string' ? res.finalUrl.slice(0, 2048) : res.url,
      kind: res.kind,
      status: Number(res.status) || 0,
      mime: typeof res.mime === 'string' ? res.mime.slice(0, 120) : '',
      bytes: Number(res.bytes) || 0,
      ...(typeof res.reason === 'string' ? { reason: res.reason.slice(0, 120) } : {}),
      ...(typeof res.text === 'string' ? { text: res.text } : {}),
      ...(typeof res.textRef === 'string' ? { textRef: res.textRef } : {}),
      ...(typeof res.base64 === 'string' ? { base64: res.base64 } : {}),
    });
  }
  return out;
}

function sanitizeTextSession(raw: unknown): SnapshotTextSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.sourceHtml !== 'string' || !s.sourceHtml || s.sourceHtml.length > 4_500_000) return null;
  if (typeof s.finalUrl !== 'string' || typeof s.requestedUrl !== 'string') return null;
  const finalNorm = normalizeInputUrl(s.finalUrl);
  const requestedNorm = normalizeInputUrl(s.requestedUrl);
  if (!finalNorm || !requestedNorm) return null;
  try {
    if (!isPublicHost(new URL(finalNorm).hostname)) return null;
  } catch {
    return null;
  }
  const resources = sanitizeCachedResources(s.resources);
  if (!resources) return null;
  const kindBytesRaw = (s.kindBytes && typeof s.kindBytes === 'object' ? s.kindBytes : {}) as Record<string, unknown>;
  const kindBytes = {
    css: Number(kindBytesRaw.css) || 0,
    js: Number(kindBytesRaw.js) || 0,
    image: Number(kindBytesRaw.image) || 0,
    font: Number(kindBytesRaw.font) || 0,
    icon: Number(kindBytesRaw.icon) || 0,
    media: Number(kindBytesRaw.media) || 0,
    data: Number(kindBytesRaw.data) || 0,
  };
  const metaRaw = (s.meta && typeof s.meta === 'object' ? s.meta : {}) as Record<string, unknown>;
  return {
    sourceHtml: s.sourceHtml,
    finalUrl: canonicalUrlKey(finalNorm),
    requestedUrl: canonicalUrlKey(requestedNorm),
    meta: {
      ...(typeof metaRaw.title === 'string' ? { title: metaRaw.title.slice(0, 300) } : {}),
      ...(typeof metaRaw.host === 'string' ? { host: metaRaw.host.slice(0, 300) } : {}),
    },
    rawBytes: Number(s.rawBytes) || 0,
    kindBytes,
    advanced: s.advanced === true,
    resources,
  };
}

function badRequest(message: string, url: string): Response {
  const failure: PageFailure = { ok: false, code: 'invalid_url', message, url };
  return json(failure, 400);
}

// Netlify Functions enforced these frame limits in netlify/functions/api.ts.
// Keep the same limits on the Worker so packed frames behave the same way.
const FRAME_TIMEOUT_MS = 45_000;
const MAX_FRAME_HTML_BYTES = 9_000_000;
const MAX_IMPORT_MAP_CHARS = 6_500_000;

type FramePackResult = Awaited<ReturnType<typeof packFrameSnapshot>>;

async function packFrameWithLimits(pageUrl: string, frameUrl: string, advanced: boolean): Promise<FramePackResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<FramePackResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), FRAME_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([packFrameSnapshot(pageUrl, frameUrl, advanced), timeout]);
    if (result.ok === true && typeof result.html === 'string') {
      const htmlBytes = new TextEncoder().encode(result.html).byteLength;
      const match = /<script type="importmap">([\s\S]*?)<\/script>/i.exec(result.html);
      const importMapChars = match ? match[1].length : 0;
      if (htmlBytes > MAX_FRAME_HTML_BYTES || importMapChars > MAX_IMPORT_MAP_CHARS) {
        return { ok: false, reason: 'too_large' };
      }
    }
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Ask Cloudflare not to edit HTML at the edge. Without this, the zone can
// inject its Web Analytics beacon into pages before they reach the browser.
function noTransformHtml(response: Response): Response {
  const type = response.headers.get('content-type') ?? '';
  if (!type.toLowerCase().includes('text/html')) return response;
  const wrapped = new Response(response.body, response);
  const cacheControl = wrapped.headers.get('cache-control') ?? '';
  if (!/no-transform/i.test(cacheControl)) {
    wrapped.headers.set(
      'cache-control',
      cacheControl ? `${cacheControl}, no-transform` : 'public, max-age=0, must-revalidate, no-transform',
    );
  }
  return wrapped;
}

function withAssetCache(response: Response, url: URL): Response {
  if (response.status !== 200 || !url.pathname.startsWith('/assets/')) return response;
  // Vite gives every file under /assets/ a content hash, so it never changes.
  const wrapped = new Response(response.body, response);
  wrapped.headers.set('cache-control', 'public, max-age=31536000, immutable');
  return wrapped;
}

function frameShellResponse(): Response {
  return new Response(FRAME_SHELL_HTML, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function serveAsset(request: Request, env: Env, url: URL): Promise<Response> {
  const frameDest = (request.headers.get('sec-fetch-dest') ?? '').toLowerCase();
  if (request.method === 'GET' && (frameDest === 'iframe' || frameDest === 'frame')) {
    // A snapshot frame can reload its clean page path after the shell removed
    // the internal query marker. Serve the shell again so the host can re-init.
    return frameShellResponse();
  }
  const assets = env.ASSETS;
  if (!assets) {
    return new Response('Webmapper API. The app is served from GitHub Pages.', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  const response = await assets.fetch(request);
  if (response.status !== 404) return noTransformHtml(withAssetCache(response, url));

  const accept = request.headers.get('accept') ?? '';
  const lastSegment = url.pathname.split('/').pop() ?? '';
  const looksLikeFile = lastSegment.includes('.');
  if (!looksLikeFile && accept.includes('text/html')) {
    const indexUrl = new URL('/', url);
    const fallback = await assets.fetch(
      new Request(indexUrl.toString(), { method: 'GET', headers: request.headers }),
    );
    return noTransformHtml(fallback);
  }
  return response;
}

const FRAME_SHELL_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src blob: data:; child-src blob: data:; object-src 'none'; form-action 'none'; worker-src blob:; manifest-src 'none'; base-uri 'none'"><title>Webmapper snapshot frame</title>
<style>html,body{margin:0;height:100%;background:#fff}</style></head>
<body><script>
(function(){
  try {
    var clean = new URL(location.href);
    clean.searchParams.delete('__wm_frame');
    clean.searchParams.delete('__wm_frame_n');
    history.replaceState(null, '', clean.pathname + clean.search + clean.hash);
  } catch (e) {}
  var applied = false;
  window.addEventListener('message', function(event){
    if (!event.data || event.data.source !== 'webmapper-host' || event.data.type !== 'init') return;
    if (applied || typeof event.data.html !== 'string') return;
    applied = true;
    try {
      document.open();
      document.write(event.data.html);
      document.close();
    } catch (e) {
      try { parent.postMessage({ source: 'webmapper-snapshot-frame', type: 'shell-error', message: String(e) }, '*'); } catch (err) {}
    }
  });
  try { parent.postMessage({ source: 'webmapper-snapshot-shell', type: 'shell-ready' }, '*'); } catch (e) {}
})();
</script></body></html>`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(request);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    let response: Response;
    try {
      response = await handleRequest(request, env);
    } catch {
      response = json(
        {
          ok: false,
          code: 'worker',
          error: 'worker',
          message:
            'The Webmapper Worker had a problem finishing this request. This is not the site. Try again in a moment or open the live page.',
          url: '',
        },
        500,
      );
    }
    // GitHub Pages runs on a different origin from this Worker. Add the CORS
    // headers once for every API, stream and frame-shell response.
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(cors)) headers.set(name, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  {
    const url = new URL(request.url);

    if (url.pathname === '/api/page') {
      if (request.method !== 'GET') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET' },
        });
      }

      const target = url.searchParams.get('url');
      if (!target || !target.trim()) {
        return badRequest('Add a web address to map.', '');
      }
      if (target.length > 2048) {
        return badRequest('That web address is too long.', target.slice(0, 300));
      }

      const ignoreRobots = url.searchParams.get('ignoreRobots') === '1';
      const cacheKey = `${ignoreRobots ? 'ignore-robots:' : ''}${canonicalUrlKey(target.trim())}`;
      const cached = await cachedPage(cacheKey, target, ignoreRobots);
      return jsonText(cached.json);
    }

    if (url.pathname === '/api/pack-source') {
      if (request.method !== 'GET') {
        return json({ ok: false, error: 'Method not allowed' }, 405);
      }
      const target = (url.searchParams.get('url') ?? '').trim();
      if (!target || target.length > 2048) return badRequest('Add a web address to pack.', target.slice(0, 300));
      const ignoreRobots = url.searchParams.get('ignoreRobots') === '1';
      const cookies = (request.headers.get('x-wm-cookies') ?? '').trim().slice(0, 4000);
      const result = await mapPage(target, { captureSource: true, skipExtract: true, ignoreRobots, cookies });
      if (!result.ok) return json(result, 422);
      const page = result.page as PageData & { sourceHtml?: string };
      if (!page.sourceHtml) {
        return json({ ok: false, code: 'unpackable', message: 'Webmapper could not keep a copy of this page to pack into a snapshot.', url: target }, 422);
      }
      return new Response(page.sourceHtml, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-WM-Final-Url': encodeURIComponent(page.url || target),
          'X-WM-Title': encodeURIComponent(page.title || ''),
          'X-WM-Host': encodeURIComponent(page.host || ''),
        },
      });
    }

    if (url.pathname === '/api/proxy') {
      if (request.method !== 'POST') {
        return json({ ok: false, error: 'Method not allowed' }, 405);
      }
      let body: { url?: unknown; pageUrl?: unknown; kind?: unknown; cookies?: unknown };
      try {
        const raw = await request.text();
        if (raw.length > 12_000) return json({ ok: false, error: 'too-large' }, 413);
        body = JSON.parse(raw) as { url?: unknown; pageUrl?: unknown; kind?: unknown; cookies?: unknown };
      } catch {
        return json({ ok: false, error: 'invalid' }, 400);
      }
      const target = typeof body.url === 'string' ? body.url.trim() : '';
      if (!target || target.length > 4096) return json({ ok: false, error: 'invalid-url' }, 400);
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch {
        return json({ ok: false, error: 'invalid-url' }, 400);
      }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isPublicHost(parsed.hostname)) {
        return json({ ok: false, error: 'invalid-url' }, 400);
      }
      const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl.trim() : '';
      const referer = pageUrl ? normalizeInputUrl(pageUrl) : null;
      const kind = typeof body.kind === 'string' ? body.kind.toLowerCase() : '';
      const accept =
        kind === 'css'
          ? 'text/css,*/*;q=0.1'
          : kind === 'js'
            ? '*/*'
            : kind === 'image' || kind === 'icon'
              ? 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
              : kind === 'font'
                ? 'font/woff2,font/woff,font/ttf,*/*;q=0.5'
                : kind === 'data'
                  ? 'application/json,text/plain,application/xml,*/*;q=0.5'
                  : '*/*';
      const headers: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: accept,
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
      };
      if (referer) headers.Referer = referer;
      const cookies = typeof body.cookies === 'string' ? body.cookies.trim().slice(0, 4000) : '';
      if (cookies) headers.Cookie = cookies;
      try {
        const upstream = await fetch(target, {
          method: 'GET',
          redirect: 'follow',
          headers,
          signal: AbortSignal.timeout(20_000),
        });
        const responseHeaders: Record<string, string> = {
          'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-WM-Final-Url': encodeURIComponent(upstream.url || target),
          'X-WM-Upstream-Status': String(upstream.status),
        };
        const length = upstream.headers.get('content-length');
        if (length) responseHeaders['Content-Length'] = length;
        return new Response(upstream.body, {
          status: 200,
          headers: responseHeaders,
        });
      } catch {
        return new Response(JSON.stringify({ ok: false, error: 'fetch-error' }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-WM-Upstream-Status': '502',
          },
        });
      }
    }

    if (url.pathname === '/api/snapshot') {
      if (request.method === 'POST') {
        let body: { url?: unknown; requestedUrl?: unknown; html?: unknown; advanced?: unknown; ignoreRobots?: unknown };
        try {
          body = (await request.json()) as { url?: unknown; requestedUrl?: unknown; html?: unknown; advanced?: unknown; ignoreRobots?: unknown };
        } catch {
          return badRequest('Webmapper could not read the browser copy of this page.', '');
        }
        const rawFinal = typeof body.url === 'string' ? body.url.trim() : '';
        const rawRequested = typeof body.requestedUrl === 'string' ? body.requestedUrl.trim() : rawFinal;
        const rawHtml = typeof body.html === 'string' ? body.html : '';
        const finalNorm = normalizeInputUrl(rawFinal);
        const requestedNorm = normalizeInputUrl(rawRequested || rawFinal);
        if (!finalNorm || !requestedNorm) return badRequest('Enter a public web address to pack.', rawRequested.slice(0, 300));
        let finalUrl: URL;
        try {
          finalUrl = new URL(finalNorm);
        } catch {
          return badRequest('Enter a public web address to pack.', rawRequested.slice(0, 300));
        }
        if (!isPublicHost(finalUrl.hostname)) return badRequest('Enter a public web address to pack.', rawRequested.slice(0, 300));
        if (!rawHtml || rawHtml.length > 4_500_000) {
          return badRequest('The browser copy of this page is empty or too large to pack.', rawRequested.slice(0, 300));
        }
        const requestedKey = canonicalUrlKey(requestedNorm);
        const advanced = body.advanced === true;
        const ignoreRobots = body.ignoreRobots === true;
        const snapshotPrefix = `${ignoreRobots ? 'ignore-robots:' : ''}${advanced ? 'advanced:' : 'standard:'}`;
        if (acceptsSnapshotStream(request)) {
          return streamSnapshotRun(async (report) => {
            const run = await startSnapshotFromHtml(
              rawHtml,
              canonicalUrlKey(finalNorm),
              requestedKey,
              advanced,
              report,
            );
            if (run.status === 'done') {
              storeSnapshotResult(`${snapshotPrefix}${requestedKey}`, run.response);
            }
            return run;
          }, 'page');
        }
        const run = await startSnapshotFromHtml(rawHtml, canonicalUrlKey(finalNorm), requestedKey, advanced);
        if (run.status === 'pending') {
          return await pendingResponse(run.session, run.pendingCount, request, run.progress);
        }
        return await jsonTextMaybeGzip(
          storeSnapshotResult(`${snapshotPrefix}${requestedKey}`, run.response),
          request,
        );
      }
      if (request.method !== 'GET') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET, POST' },
        });
      }

      const target = url.searchParams.get('url');
      if (!target || !target.trim()) {
        return badRequest('Add a web address to pack.', '');
      }
      if (target.length > 2048) {
        return badRequest('That web address is too long.', target.slice(0, 300));
      }

      const advanced = url.searchParams.get('advanced') === '1' || url.searchParams.get('mode') === 'game';
      const force = url.searchParams.get('force') === '1';
      const ignoreRobots = url.searchParams.get('ignoreRobots') === '1';
      const cookies = (request.headers.get('x-wm-cookies') ?? '').trim().slice(0, 4000);
      const personal = cookies.length > 0;
      const cacheKey = `${ignoreRobots ? 'ignore-robots:' : ''}${advanced ? 'advanced:' : 'standard:'}${canonicalUrlKey(target.trim())}`;
      const cached = snapshotCache.get(cacheKey);
      if (!personal && !force && cached && cached.expires > Date.now()) return jsonTextMaybeGzip(cached.json, request);
      if (acceptsSnapshotStream(request)) {
        return streamSnapshotRun(async (report) => {
          const run = await startSnapshotPack(target.trim(), advanced, report, ignoreRobots, cookies);
          if (!personal && run.status === 'done') storeSnapshotResult(cacheKey, run.response);
          return run;
        }, 'page');
      }
      const run = await startSnapshotPack(target.trim(), advanced, undefined, ignoreRobots, cookies);
      if (run.status === 'pending') {
        return await pendingResponse(run.session, run.pendingCount, request, run.progress);
      }
      return jsonTextMaybeGzip(personal ? JSON.stringify(run.response) : storeSnapshotResult(cacheKey, run.response), request);
    }

    if (url.pathname === '/api/snapshot-continue') {
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' },
        });
      }
      let body: { session?: unknown; sessionToken?: unknown };
      try {
        let raw: string;
        const encoding = (request.headers.get('x-wm-encoding') ?? '').toLowerCase();
        if (encoding === 'gzip') {
          const packed = await request.arrayBuffer();
          if (packed.byteLength > 26_000_000) {
            return json({ ok: false, code: 'too_large', message: 'This page is too large to pack. Try the static reader or the live page.' }, 413);
          }
          const stream = new Response(packed).body;
          if (!stream) throw new Error('empty');
          raw = await new Response(stream.pipeThrough(new DecompressionStream('gzip'))).text();
        } else {
          raw = await request.text();
        }
        if (raw.length > 26_000_000) {
          return json({ ok: false, code: 'too_large', message: 'This page is too large to pack. Try the static reader or the live page.' }, 413);
        }
        body = JSON.parse(raw) as { session?: unknown; sessionToken?: unknown };
      } catch {
        return json({ ok: false, code: 'network', message: 'Webmapper could not continue packing this page. Try again.' }, 400);
      }
      const session = sanitizeTextSession(body.session);
      if (!session) {
        return json({ ok: false, code: 'network', message: 'Webmapper could not continue packing this page. Try again.' }, 400);
      }
      if (acceptsSnapshotStream(request)) {
        return streamSnapshotRun(async (report) => {
          const run = await continueSnapshotPack(session, report);
          if (run.status === 'done') {
            const modeKey = session.advanced ? 'advanced:' : 'standard:';
            storeSnapshotResult(`${modeKey}${session.requestedUrl}`, run.response);
          }
          return run;
        });
      }
      let outputJson = '';
      let pendingRun: { session: SnapshotTextSession; pendingCount: number; progress?: PackProgress[] } | null = null;
      try {
        const run = await continueSnapshotPack(session);
        if (run.status === 'pending') {
          pendingRun = { session: run.session, pendingCount: run.pendingCount, progress: run.progress };
        } else {
          const modeKey = session.advanced ? 'advanced:' : 'standard:';
          outputJson = storeSnapshotResult(`${modeKey}${session.requestedUrl}`, run.response);
        }
      } catch {
        return json(
          {
            ok: false,
            code: 'network',
            message: 'Webmapper could not finish packing this page. Try again or use the static reader.',
          },
          500,
        );
      }
      // Drop the parsed pack session before sending or compressing the result;
      // large pages carry over 10 MB of resource text that is no longer needed.
      try {
        session.resources.length = 0;
        session.sourceHtml = '';
      } catch {
        // Ignore cleanup failures.
      }
      if (pendingRun) {
        return await pendingResponse(pendingRun.session, pendingRun.pendingCount, request, pendingRun.progress);
      }
      return await jsonTextMaybeGzip(outputJson, request);
    }

    if (url.pathname === '/api/ws') {
      if (request.method !== 'POST') {
        return json({ ok: false, error: 'method-not-allowed' }, 405);
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ ok: false, error: 'invalid' }, 400);
      }
      if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid' }, 400);
      const result = await relayWebSocket(body as WsRelayInput);
      return json(result);
    }

    if (url.pathname === '/api/frame') {
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' },
        });
      }
      let body: { pageUrl?: unknown; frameUrl?: unknown; advanced?: unknown };
      try {
        const raw = await request.text();
        if (raw.length > 8000) return json({ ok: false, reason: 'too_large' }, 413);
        body = JSON.parse(raw) as { pageUrl?: unknown; frameUrl?: unknown; advanced?: unknown };
      } catch {
        return json({ ok: false, reason: 'invalid' }, 400);
      }
      const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl.trim() : '';
      const frameUrl = typeof body.frameUrl === 'string' ? body.frameUrl.trim() : '';
      if (!pageUrl || !frameUrl) return json({ ok: false, reason: 'invalid' }, 400);
      const result = await packFrameWithLimits(pageUrl, frameUrl, body.advanced === true);
      return json(result);
    }

    if (url.pathname === '/api/media') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET, HEAD' },
        });
      }
      const target = (url.searchParams.get('url') ?? '').trim();
      if (!target || target.length > 4096) return json({ ok: false, error: 'invalid-url' }, 400);
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch {
        return json({ ok: false, error: 'invalid-url' }, 400);
      }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isPublicHost(parsed.hostname)) {
        return json({ ok: false, error: 'invalid-url' }, 400);
      }
      const rawPage = (url.searchParams.get('pageUrl') ?? '').trim();
      let referer = '';
      if (rawPage) {
        try {
          const p = new URL(rawPage);
          if ((p.protocol === 'http:' || p.protocol === 'https:') && isPublicHost(p.hostname)) referer = p.href;
        } catch {
          // Ignore a malformed referer.
        }
      }
      const headers: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
      };
      if (referer) headers.Referer = referer;
      const range = (request.headers.get('range') ?? '').trim();
      if (range && range.length <= 120 && /^bytes=\d*-\d*(?:\s*,\s*\d*-\d*)*$/i.test(range)) headers.Range = range;
      try {
        const upstream = await fetch(target, {
          method: request.method,
          redirect: 'follow',
          headers,
          signal: AbortSignal.timeout(20_000),
        });
        const responseHeaders: Record<string, string> = {
          'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-WM-Final-Url': encodeURIComponent(upstream.url || target),
          'X-WM-Upstream-Status': String(upstream.status),
          'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
        };
        const contentRange = upstream.headers.get('content-range');
        if (contentRange) responseHeaders['Content-Range'] = contentRange;
        const length = upstream.headers.get('content-length');
        if (length) responseHeaders['Content-Length'] = length;
        return new Response(request.method === 'HEAD' ? null : upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: responseHeaders,
        });
      } catch {
        return new Response(JSON.stringify({ ok: false, error: 'fetch-error' }), {
          status: 502,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }
    }

    if (url.pathname === '/api/live-api') {
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' },
        });
      }
      let body: Record<string, unknown>;
      try {
        const raw = await request.text();
        if (raw.length > 2_500_000) return json({ ok: false, error: 'too-large' }, 413);
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object') return json({ ok: false, error: 'invalid' }, 400);
        body = parsed as Record<string, unknown>;
      } catch {
        return json({ ok: false, error: 'invalid' }, 400);
      }
      const pageUrlNorm = typeof body.pageUrl === 'string' ? normalizeInputUrl(body.pageUrl) : null;
      if (!pageUrlNorm) return json({ ok: false, error: 'invalid-page' }, 400);
      try {
        if (!isPublicHost(new URL(pageUrlNorm).hostname)) {
          return json({ ok: false, error: 'invalid-page' }, 400);
        }
      } catch {
        return json({ ok: false, error: 'invalid-page' }, 400);
      }
      const target = typeof body.url === 'string' ? body.url.trim() : '';
      if (!target || target.length > 4096) return json({ ok: false, error: 'invalid-url' }, 400);
      const method = typeof body.method === 'string' ? body.method.toUpperCase() : 'GET';
      const headers: Record<string, string> = {};
      if (body.headers && typeof body.headers === 'object') {
        let count = 0;
        for (const [key, value] of Object.entries(body.headers as Record<string, unknown>)) {
          if (count >= 24) break;
          if (typeof value === 'string' && key.length <= 64 && value.length <= 1024) {
            headers[key.toLowerCase()] = value;
            count += 1;
          }
        }
      }
      const bodyBase64 = typeof body.bodyBase64 === 'string' ? body.bodyBase64 : undefined;
      if (bodyBase64 && bodyBase64.length > 1_400_000) {
        return json({ ok: false, error: 'too-large' }, 413);
      }
      const result = await fetchLiveApi({
        pageUrl: pageUrlNorm,
        url: target,
        method,
        headers,
        bodyBase64,
      });
      return json(result);
    }

    if (url.pathname === '/api/fetch-assets') {
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' },
        });
      }
      let body: { pageUrl?: unknown; items?: unknown };
      try {
        const raw = await request.text();
        if (raw.length > 80_000) return badRequest('The asset list is too large.', '');
        body = JSON.parse(raw) as { pageUrl?: unknown; items?: unknown };
      } catch {
        return badRequest('Webmapper could not read the asset list.', '');
      }
      const pageUrlNorm = typeof body.pageUrl === 'string' ? normalizeInputUrl(body.pageUrl) : null;
      if (!pageUrlNorm) return badRequest('Invalid page address for assets.', '');
      try {
        if (!isPublicHost(new URL(pageUrlNorm).hostname)) return badRequest('Invalid page address for assets.', pageUrlNorm.slice(0, 300));
      } catch {
        return badRequest('Invalid page address for assets.', pageUrlNorm.slice(0, 300));
      }
      if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 24) {
        return badRequest('Send one to twenty-four asset files at a time.', '');
      }
      const items = body.items
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const row = item as Record<string, unknown>;
          if (typeof row.url !== 'string' || row.url.length > 2048) return null;
          return { url: row.url, kind: typeof row.kind === 'string' ? row.kind : undefined };
        })
        .filter((item): item is { url: string; kind: string | undefined } => Boolean(item));
      if (items.length !== body.items.length) return badRequest('One or more asset addresses are invalid.', '');
      const results = await fetchPendingAssets(pageUrlNorm, items, 20_000);
      return json({ ok: true, results });
    }

    if (url.pathname === '/api/health') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      return json({ ok: true, service: 'webmapper' });
    }

    // Snapshot frame shells can use paths like /api/fs.html from the source
    // page. Serve them before the /api/ catch-all so those pages can start.
    if (request.method === 'GET' && url.searchParams.has('__wm_frame')) {
      return frameShellResponse();
    }

    if (url.pathname.startsWith('/api/')) {
      return json({ ok: false, error: 'Not found' }, 404);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    return serveAsset(request, env, url);
  }
}
