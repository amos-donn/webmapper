const configuredBase = String(import.meta.env.VITE_WORKER_URL ?? '')
  .trim()
  .replace(/\/+$/, '');

// GitHub Pages has no server routes, so production builds call the standalone
// Cloudflare Worker. Local development keeps relative /api paths through Vite's
// proxy unless VITE_WORKER_URL is set explicitly.
export const WORKER_BASE =
  configuredBase ||
  (import.meta.env.DEV ? '' : 'https://webmapper-api.lucky-anorak.workers.dev');

export function workerUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return WORKER_BASE ? `${WORKER_BASE}${normalized}` : normalized;
}

/** Call the Worker and allow Cloudflare's workers.dev clearance cookie when needed. */
export function workerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(workerUrl(path), { credentials: 'include', ...init });
}
