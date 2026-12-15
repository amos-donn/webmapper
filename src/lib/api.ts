import type { PageResponse } from '../../shared/types';

export async function requestPage(url: string): Promise<PageResponse> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 26_000);

  try {
    const response = await fetch(`/api/page?url=${encodeURIComponent(url)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return {
        ok: false,
        code: 'network',
        message: 'Webmapper could not read the response from its page reader. Try again.',
        url,
      };
    }

    if (data && typeof data === 'object' && 'ok' in data) {
      return data as PageResponse;
    }

    return {
      ok: false,
      code: 'network',
      message: 'Webmapper received an unexpected response from its page reader. Try again.',
      url,
    };
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === 'AbortError';
    return {
      ok: false,
      code: aborted ? 'timeout' : 'network',
      message: aborted
        ? 'This page took too long to read. Try again or map another address.'
        : 'Webmapper could not reach its page reader. Check your connection and try again.',
      url,
    };
  } finally {
    window.clearTimeout(timer);
  }
}
