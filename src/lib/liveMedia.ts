import { workerFetch } from './worker';

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const chunk = 32768;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

export interface LiveMediaPayload {
  ok: boolean;
  status?: number;
  statusText?: string;
  mime?: string;
  url?: string;
  bodyBase64?: string;
  setCookies?: string[];
  contentRange?: string;
  acceptRanges?: string;
  contentLength?: string;
  redirected?: boolean;
  finalMethod?: string;
}

/** Fetch one media segment through the Range-capable API endpoint. */
export async function fetchLiveMedia(
  pageUrl: string,
  rawUrl: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<LiveMediaPayload | null> {
  const query =
    `?url=${encodeURIComponent(rawUrl)}&pageUrl=${encodeURIComponent(pageUrl)}`;
  const range = headers.range;
  const response = await workerFetch(`/api/media${query}`, {
    method: 'GET',
    headers: {
      Accept: '*/*',
      ...(range ? { Range: range } : {}),
    },
    cache: 'no-store',
    signal,
  });
  if (response.status !== 200 && response.status !== 206) return null;
  const buffer = await response.arrayBuffer();
  let finalUrl = rawUrl;
  const rawFinal = response.headers.get('x-wm-final-url');
  if (rawFinal) {
    try {
      finalUrl = decodeURIComponent(rawFinal);
    } catch {
      finalUrl = rawFinal;
    }
  }
  return {
    ok: true,
    status: response.status,
    statusText: response.statusText || '',
    mime: response.headers.get('content-type') || 'application/octet-stream',
    url: finalUrl,
    bodyBase64: bytesToBase64(new Uint8Array(buffer)),
    contentRange: response.headers.get('content-range') || undefined,
    acceptRanges: response.headers.get('accept-ranges') || undefined,
    contentLength: response.headers.get('content-length') || undefined,
    redirected: finalUrl !== rawUrl,
    finalMethod: 'GET',
  };
}
