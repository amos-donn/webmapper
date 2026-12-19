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
  const response = await fetch(workerUrl(path), { credentials: 'include', ...init });
  return cloudflareLimitResponse(response);
}
