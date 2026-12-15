import type { ApiErrorCode, PageFailure, PageResponse } from '../shared/types';
import { canonicalUrlKey, normalizeInputUrl } from '../shared/url';
import { extractPage } from './extract';
import { checkRobots, USER_AGENT } from './robots';

const MAX_HTML_BYTES = 2_500_000;
const MAX_REDIRECTS = 6;
const FETCH_TIMEOUT_MS = 15_000;

function fail(
  code: ApiErrorCode,
  message: string,
  url: string,
  extra: { finalUrl?: string; status?: number } = {},
): PageFailure {
  return { ok: false, code, message, url, ...extra };
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function isPublicHost(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.$/, '');
  if (!host) return false;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata.google.internal'
  ) {
    return false;
  }

  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return !isPrivateIpv4(host);

  if (host.includes(':')) {
    if (host === '::' || host === '::1') return false;
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return false;
    if (host.startsWith('::ffff:')) return false;
  }

  if (!host.includes('.') && !host.includes(':')) return false;
  return true;
}

function validateUrl(raw: string): { url: URL; normalized: string } | null {
  const normalized = normalizeInputUrl(raw);
  if (!normalized) return null;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return null;
  }
  if (!isPublicHost(url.hostname)) return null;
  return { url, normalized };
}

function isChallenge(html: string, headers: Headers): boolean {
  if (headers.get('cf-mitigated')?.toLowerCase() === 'challenge') return true;
  const titleMatch = html.match(/<title[^>]*>([\s\S]{0,180}?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  return /^(just a moment|attention required|access denied|checking your browser|ddos-guard|one more step|please wait|security check|verify you are human|bot verification)/i.test(
    title,
  );
}

function decodeHtml(buffer: ArrayBuffer, contentType: string): string {
  const bytes = new Uint8Array(buffer);
  const head = new TextDecoder('latin1').decode(bytes.slice(0, 4096));
  const fromHeader = contentType.match(/charset\s*=\s*["']?([\w.:-]+)/i)?.[1];
  const fromMeta = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i)?.[1];
  const fromMetaHttp = head.match(/content\s*=\s*["'][^"']*charset\s*=\s*([\w.:-]+)/i)?.[1];
  const charset = (fromHeader ?? fromMeta ?? fromMetaHttp ?? 'utf-8').trim().toLowerCase();

  if (charset && !/^utf-?8$/.test(charset)) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // Unknown encoding label: fall back to UTF-8.
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function blockedMessage(status: number): string {
  if (status === 401) return 'This page needs a sign-in (HTTP 401), so Webmapper cannot read it.';
  if (status === 403) return 'This site blocks automated readers (HTTP 403). Webmapper does not try to get around bot checks.';
  if (status === 429) return 'This site is limiting automated readers right now (HTTP 429). Webmapper stopped instead of retrying.';
  if (status === 451) return 'This page is unavailable for legal reasons (HTTP 451).';
  if (status === 503) return 'The site refused the request (HTTP 503). It may be blocking automated readers or temporarily unavailable.';
  return `The site refused the request (HTTP ${status}).`;
}

export async function mapPage(rawUrl: string): Promise<PageResponse> {
  const checked = validateUrl(rawUrl);
  if (!checked) {
    return fail(
      'invalid_url',
      'Enter a public web address, for example example.com.',
      rawUrl.trim().slice(0, 300),
    );
  }

  const requestedUrl = checked.normalized;
  let current = checked.url;
  const visited = new Set<string>();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const currentHref = canonicalUrlKey(current.href);
    if (visited.has(currentHref)) {
      return fail('network', 'This address redirects in a loop.', requestedUrl, { finalUrl: currentHref });
    }
    visited.add(currentHref);

    if (!isPublicHost(current.hostname) || (current.protocol !== 'http:' && current.protocol !== 'https:')) {
      return fail('invalid_url', 'Only public web addresses can be mapped.', requestedUrl, {
        finalUrl: currentHref,
      });
    }

    const robots = await checkRobots(current);
    if (!robots.allowed) {
      if (robots.reason === 'unavailable') {
        return fail(
          'robots',
          "This site's robots.txt could not be read, so Webmapper stopped here.",
          requestedUrl,
          { finalUrl: currentHref },
        );
      }
      return fail(
        'robots',
        "This site's robots.txt asks automated readers to stay out of this page, so Webmapper did not fetch it.",
        requestedUrl,
        { finalUrl: currentHref },
      );
    }

    let response: Response;
    try {
      response = await fetch(current.href, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'Accept-Language': 'en-US,en;q=0.8',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        return fail('timeout', 'The site took too long to respond. Webmapper stopped waiting.', requestedUrl, {
          finalUrl: currentHref,
        });
      }
      return fail('network', 'Webmapper could not reach this site. Check the address or try again later.', requestedUrl, {
        finalUrl: currentHref,
      });
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) {
        return fail('http_error', `The site returned a redirect without a destination (HTTP ${response.status}).`, requestedUrl, {
          finalUrl: currentHref,
          status: response.status,
        });
      }
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to clean up.
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return fail('http_error', 'The site redirected to an address Webmapper cannot read.', requestedUrl, {
          finalUrl: currentHref,
          status: response.status,
        });
      }
      next.hash = '';
      current = next;
      continue;
    }

    const status = response.status;
    const known = { finalUrl: canonicalUrlKey(current.href), status };

    if (status === 401 || status === 403 || status === 407 || status === 429 || status === 451 || status === 503) {
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to clean up.
      }
      return fail('blocked', blockedMessage(status), requestedUrl, known);
    }
    if (status === 404 || status === 410) {
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to clean up.
      }
      return fail('not_found', `This page was not found (HTTP ${status}).`, requestedUrl, known);
    }
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to clean up.
      }
      return fail('http_error', `The site returned an error (HTTP ${status}).`, requestedUrl, known);
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const lengthHeader = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(lengthHeader) && lengthHeader > MAX_HTML_BYTES) {
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to clean up.
      }
      return fail('too_large', 'This page is too large for Webmapper to draw.', requestedUrl, known);
    }

    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        return fail('timeout', 'The site started to respond, then took too long to finish.', requestedUrl, known);
      }
      return fail('network', 'The connection closed before the page finished loading.', requestedUrl, known);
    }

    if (buffer.byteLength > MAX_HTML_BYTES) {
      return fail('too_large', 'This page is too large for Webmapper to draw.', requestedUrl, known);
    }

    const html = decodeHtml(buffer, contentType).replace(/\0/g, '');
    const seemsHtml = /<[a-z!/]/i.test(html);

    if (!seemsHtml) {
      return fail(
        'not_html',
        'This address does not return an HTML page, so there is nothing to draw.',
        requestedUrl,
        known,
      );
    }
    if (contentType && !/text\/html|application\/xhtml\+xml|text\/plain/.test(contentType)) {
      return fail(
        'not_html',
        'This address is not an HTML page, so there is nothing to draw.',
        requestedUrl,
        known,
      );
    }
    if (isChallenge(html, response.headers)) {
      return fail(
        'blocked',
        'This site blocks automated readers. Webmapper does not try to get around bot checks or CAPTCHAs.',
        requestedUrl,
        known,
      );
    }

    try {
      const page = extractPage(html, canonicalUrlKey(current.href), requestedUrl);
      return { ok: true, page };
    } catch {
      return fail('parse', "This page's HTML could not be read, so Webmapper cannot draw it.", requestedUrl, known);
    }
  }

  return fail('http_error', 'This address redirects too many times.', requestedUrl);
}
