const configuredBase = String(import.meta.env.VITE_WORKER_URL ?? '')
  .trim()
  .replace(/\/+$/, '');

// GitHub Pages has no server routes, so production builds call the standalone
// Netlify Functions API. Local development keeps relative /api paths through
// Vite's proxy unless VITE_WORKER_URL is set explicitly.
export const WORKER_BASE =
  configuredBase ||
  (import.meta.env.DEV ? '' : 'https://webmapper-api-amos-donn.netlify.app');

const CLOUDFLARE_DAILY_LIMIT_MESSAGE =
  'Cloudflare has reached its daily request limit, so Webmapper cannot reach its page reader right now. Wait until 00:00 UTC or open the live page in your browser.';

export function workerUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return WORKER_BASE ? `${WORKER_BASE}${normalized}` : normalized;
}

function mimeFromUrl(url: string): string {
  const clean = url.split('?')[0].split('#')[0].toLowerCase();
  if (/\.woff2$/.test(clean)) return 'font/woff2';
  if (/\.woff$/.test(clean)) return 'font/woff';
  if (/\.ttf$/.test(clean)) return 'font/ttf';
  if (/\.otf$/.test(clean)) return 'font/otf';
  if (/\.svg$/.test(clean)) return 'image/svg+xml';
  if (/\.png$/.test(clean)) return 'image/png';
  if (/\.jpe?g$/.test(clean)) return 'image/jpeg';
  if (/\.gif$/.test(clean)) return 'image/gif';
  if (/\.webp$/.test(clean)) return 'image/webp';
  if (/\.avif$/.test(clean)) return 'image/avif';
  if (/\.ico$/.test(clean)) return 'image/x-icon';
  if (/\.css$/.test(clean)) return 'text/css';
  if (/\.m?js$/.test(clean)) return 'text/javascript';
  if (/\.json$/.test(clean)) return 'application/json';
  return 'application/octet-stream';
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read-error'));
    reader.readAsDataURL(blob);
  });
}

async function proxyAssetDataUrl(
  pageUrl: string,
  rawUrl: string,
  kind: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let resolved: string;
  try {
    resolved = new URL(rawUrl, pageUrl).href;
  } catch {
    return undefined;
  }
  if (!/^https?:/i.test(resolved)) return undefined;
  try {
    const response = await workerFetch('/api/proxy', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: '*/*' },
      body: JSON.stringify({ url: resolved, pageUrl, kind }),
      signal: signal ?? undefined,
    });
    if (!response.ok) return undefined;
    const upstreamStatus = Number(response.headers.get('x-wm-upstream-status') || '200');
    if (Number.isFinite(upstreamStatus) && upstreamStatus >= 400) return undefined;
    let mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!mime || mime === 'application/octet-stream') mime = mimeFromUrl(resolved);
    const blob = await response.blob();
    if (blob.size === 0) return undefined;
    const typed = blob.type && blob.type !== 'application/octet-stream' ? blob : new Blob([blob], { type: mime });
    return await blobToDataUrl(typed);
  } catch {
    return undefined;
  }
}

async function fetchAssetsInBrowser(init: RequestInit): Promise<Response> {
  let body: { pageUrl?: unknown; items?: unknown };
  try {
    const raw = typeof init.body === 'string' ? init.body : '';
    body = JSON.parse(raw) as { pageUrl?: unknown; items?: unknown };
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'bad-request' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const pageUrl = typeof body.pageUrl === 'string' ? body.pageUrl : '';
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const items = rawItems
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const row = item as { url?: unknown; kind?: unknown };
      if (typeof row.url !== 'string') return null;
      return { url: row.url, kind: typeof row.kind === 'string' ? row.kind : '' };
    })
    .filter((item): item is { url: string; kind: string } => Boolean(item))
    .slice(0, 16);
  const results: Array<{ url: string; dataUrl?: string; error?: string }> = new Array(items.length);
  let next = 0;
  const workerCount = Math.min(6, items.length);
  const run = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      const dataUrl = await proxyAssetDataUrl(pageUrl, item.url, item.kind, init.signal ?? undefined);
      results[index] = dataUrl ? { url: item.url, dataUrl } : { url: item.url, error: 'fetch-error' };
    }
  };
  await Promise.all(Array.from({ length: workerCount }, run));
  return new Response(JSON.stringify({ ok: true, results }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function cloudflareLimitResponse(response: Response): Promise<Response> {
  if (response.status !== 429) return response;
  let isLimit = false;
  try {
    const text = await response.clone().text();
    isLimit = /error code:\s*1027\b/i.test(text) || /\b1027\b/.test(text);
  } catch {
    isLimit = false;
  }
  if (!isLimit) return response;
  return new Response(
    JSON.stringify({
      ok: false,
      code: 'worker',
      error: 'cloudflare-daily-limit',
      message: CLOUDFLARE_DAILY_LIMIT_MESSAGE,
      url: '',
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

/** Call the API and turn a Cloudflare daily-limit page into a clear message. */
export async function workerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  if (path.startsWith('/api/fetch-assets') && (init.method ?? 'GET').toUpperCase() === 'POST') {
    return fetchAssetsInBrowser(init);
  }
  const response = await fetch(workerUrl(path), { credentials: 'include', ...init });
  return cloudflareLimitResponse(response);
}
