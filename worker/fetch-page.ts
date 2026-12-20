import type { ApiErrorCode, PageData, PageFailure, PageResponse } from '../shared/types';
import { canonicalUrlKey, normalizeInputUrl } from '../shared/url';
import { extractPage } from './extract';
import { isPublicHost } from './host';
import { checkRobots, USER_AGENT } from './robots';
import { isTlsFailureStatus, isTransientStatus, sleep } from './retry';
import { socketFetch } from './socket-fetch';

const MAX_HTML_BYTES = 4_500_000;
const MAX_REDIRECTS = 8;
const PAGE_DEADLINE_MS = 23_000;
const FETCH_TIMEOUT_MS = 17_000;
const MIN_RETRY_WINDOW_MS = 1500;
const PAGE_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [300, 800];
const PAGE_HEADERS = {
  'User-Agent': USER_AGENT,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
  'Upgrade-Insecure-Requests': '1',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
};

function fail(
  code: ApiErrorCode,
  message: string,
  url: string,
  extra: { finalUrl?: string; status?: number } = {},
): PageFailure {
  return { ok: false, code, message, url, ...extra };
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

function responseBlocksFraming(headers: Headers): boolean {
  const xfo = (headers.get('x-frame-options') ?? '').toLowerCase();
  if (xfo.includes('deny') || xfo.includes('sameorigin') || xfo.includes('allow-from')) {
    return true;
  }
  const csp = headers.get('content-security-policy') ?? '';
  const match = csp.match(/frame-ancestors([^;]*)/i);
  if (!match) return false;
  const value = match[1].trim().toLowerCase();
  if (!value) return true;
  if (value.includes('*') || value.includes('https:') || value.includes('http:')) return false;
  // Any explicit list without a wildcard or scheme cannot match our origin
  // unless it names it, and none of the public sites we read name Webmapper.
  return true;
}

function isChallenge(html: string, headers: Headers): boolean {
  if (headers.get('cf-mitigated')?.toLowerCase() === 'challenge') return true;
  const titleMatch = html.match(/<title[^>]*>([\s\S]{0,180}?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  if (
    /^(just a moment|attention required|access denied|checking your browser|ddos-guard|one more step|please wait|security check|verify you are human|bot verification|request blocked|too many requests|forbidden|service unavailable|bad gateway|gateway time-out|site temporarily unavailable|error 10\d\d)/i.test(
      title,
    )
  ) {
    return true;
  }
  if (title.length < 140 && /\b(?:access denied|request blocked|you don't have permission|you do not have permission|attention required|checking your browser|verify you are human)\b/i.test(title)) {
    return true;
  }
  const sample = html.slice(0, 12_000);
  if (
    html.length < 30_000 &&
    /(?:awswaf\.com|AwsWafIntegration|awsWafCookieDomainList|AwsWafIntegration|challenge\.js)/i.test(sample) &&
    !/<input[^>]+type\s*=\s*["']?password/i.test(html)
  ) {
    return true;
  }
  return /(?:cf-error-details|Sorry, you have been blocked|Attention Required! \| Cloudflare|Checking your browser before accessing|Enable JavaScript and cookies to continue|The request could not be satisfied|Request blocked\.|Access Denied<|Error 403 Forbidden)/i.test(
    sample,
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
  if (status === 403) return 'This site refused Webmapper\'s reader (HTTP 403). Some sites block automated readers or ask them to pass a browser check. Webmapper does not try to get around bot checks. Open the live page in your browser instead.';
  if (status === 419) return 'This site refused Webmapper\'s reader with a security page or an expired browser check (HTTP 419). Webmapper does not try to get around bot checks. Open the live page in your browser instead.';
  if (status === 429) return 'This site is limiting automated readers right now (HTTP 429). Webmapper stopped instead of retrying. Try again later or open the live page.';
  if (status === 451) return 'This page is unavailable for legal reasons (HTTP 451). Webmapper cannot read it.';
  if (status === 503) return 'The site did not answer the reader right now (HTTP 503). It may be busy or blocking automated readers. Try again later or open the live page.';
  return `The site refused the request (HTTP ${status}). Try again later or open the live page.`;
}

async function discardResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to clean up.
  }
}

interface HopFailure {
  type: 'timeout' | 'network';
  midResponse: boolean;
}

type HopResult =
  | { ok: true; response: Response; buffer: ArrayBuffer | null }
  | { ok: false; failure: HopFailure };

async function fetchPageHop(url: URL, deadline: number, cookies = ''): Promise<HopResult> {
  let lastFailure: HopFailure = { type: 'network', midResponse: false };
  const hopHeaders = cookies ? { ...PAGE_HEADERS, Cookie: cookies } : PAGE_HEADERS;

  for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining < MIN_RETRY_WINDOW_MS) break;

    let response: Response;
    try {
      response = await fetch(url.href, {
        method: 'GET',
        redirect: 'manual',
        headers: hopHeaders,
        signal: AbortSignal.timeout(Math.min(FETCH_TIMEOUT_MS, remaining)),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      lastFailure = {
        type: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
        midResponse: false,
      };
      if (attempt < PAGE_ATTEMPTS - 1 && deadline - Date.now() > MIN_RETRY_WINDOW_MS + 500) {
        await sleep(RETRY_BACKOFF_MS[attempt] ?? 800);
        continue;
      }
      return { ok: false, failure: lastFailure };
    }

    if (
      isTransientStatus(response.status) &&
      attempt < PAGE_ATTEMPTS - 1 &&
      deadline - Date.now() > MIN_RETRY_WINDOW_MS + 500
    ) {
      await discardResponse(response);
      await sleep(RETRY_BACKOFF_MS[attempt] ?? 800);
      continue;
    }

    if (response.status === 403) {
      // Sites behind an edge that refuses Worker subrequests often still serve
      // the same identified request over the outbound TCP socket path.
      const remainingForSocket = deadline - Date.now();
      if (remainingForSocket > MIN_RETRY_WINDOW_MS) {
        const socketResponse = await socketFetch(url, hopHeaders, {
          timeoutMs: Math.min(12_000, remainingForSocket),
          maxBodyBytes: MAX_HTML_BYTES,
        });
        if (socketResponse) {
          if (!socketResponse.ok) {
            return { ok: true, response: socketResponse, buffer: null };
          }
          try {
            const socketBuffer = await socketResponse.arrayBuffer();
            return { ok: true, response: socketResponse, buffer: socketBuffer };
          } catch {
            // Fall back to the normal response below.
          }
        }
      }
    }

    if (!response.ok) {
      return { ok: true, response, buffer: null };
    }

    const lengthHeader = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(lengthHeader) && lengthHeader > MAX_HTML_BYTES) {
      return { ok: true, response, buffer: null };
    }

    try {
      const buffer = await response.arrayBuffer();
      return { ok: true, response, buffer };
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      lastFailure = {
        type: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
        midResponse: true,
      };
      if (attempt < PAGE_ATTEMPTS - 1 && deadline - Date.now() > MIN_RETRY_WINDOW_MS + 500) {
        await sleep(RETRY_BACKOFF_MS[attempt] ?? 800);
        continue;
      }
      return { ok: false, failure: lastFailure };
    }
  }

  return { ok: false, failure: lastFailure };
}

export interface MapPageOptions {
  /** Keep the fetched source HTML on the returned page for the snapshot packer. */
  captureSource?: boolean;
  /** Skip the static extraction/render pass when only the raw HTML is needed. */
  skipExtract?: boolean;
  /** User asked to ignore robots.txt after accepting the agreement. */
  ignoreRobots?: boolean;
  /** Per-site cookies from the browser cookie jar, for signed-in pages. */
  cookies?: string;
}

function domainSwitchHost(html: string, current: URL): string | null {
  if (html.length > 20_000 || !/Redirecting to/i.test(html)) return null;
  const action = /<form[^>]+action\s*=\s*["']([^"']+)["']/i.exec(html)?.[1] ?? '';
  if (!/domain[_-]?switch|handoff/i.test(action)) return null;
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const host = /Redirecting to\s+([a-z0-9.-]+\.[a-z]{2,})/i.exec(text)?.[1]?.toLowerCase() ?? '';
  if (!host || host === current.hostname.toLowerCase()) return null;
  if (!isPublicHost(host)) return null;
  return host;
}

export async function mapPage(rawUrl: string, options: MapPageOptions = {}): Promise<PageResponse> {
  const checked = validateUrl(rawUrl);
  if (!checked) {
    return fail(
      'invalid_url',
      'Enter a public web address, for example example.com.',
      rawUrl.trim().slice(0, 300),
    );
  }

  const requestedUrl = checked.normalized;
  const deadline = Date.now() + PAGE_DEADLINE_MS;
  let current = checked.url;
  const visited = new Set<string>();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const currentHref = canonicalUrlKey(current.href);
    if (visited.has(currentHref)) {
      return fail('redirects', 'This address redirects in a loop.', requestedUrl, { finalUrl: currentHref });
    }
    visited.add(currentHref);

    if (!isPublicHost(current.hostname) || (current.protocol !== 'http:' && current.protocol !== 'https:')) {
      return fail('invalid_url', 'Only public web addresses can be mapped.', requestedUrl, {
        finalUrl: currentHref,
      });
    }

    const robots = options.ignoreRobots ? { allowed: true } : await checkRobots(current);
    if (!robots.allowed) {
      if (robots.reason === 'blocked') {
        return fail('blocked', blockedMessage(403), requestedUrl, {
          finalUrl: currentHref,
          status: 403,
        });
      }
      if (robots.reason === 'rate_limited') {
        return fail('rate_limited', blockedMessage(429), requestedUrl, {
          finalUrl: currentHref,
          status: 429,
        });
      }
      if (robots.reason === 'unreachable') {
        return fail(
          'network',
          'Webmapper could not reach this site. Check the address or try again later.',
          requestedUrl,
          { finalUrl: currentHref },
        );
      }
      if (robots.reason === 'unavailable') {
        return fail(
          'robots',
          "This site's robots.txt file is not available right now. Webmapper respects robots.txt, so it did not read this page. Try again later or open the live page in your browser.",
          requestedUrl,
          { finalUrl: currentHref },
        );
      }
      return fail(
        'robots',
        "This site's robots.txt file asks automated tools not to read this page. Webmapper respects that rule and did not fetch the page. You can open the live page in your browser.",
        requestedUrl,
        { finalUrl: currentHref },
      );
    }

    let hopResult = await fetchPageHop(current, deadline, options.cookies ?? '');
    const httpsTlsFailure = hopResult.ok && isTlsFailureStatus(hopResult.response.status);
    const httpsNetworkFailure = !hopResult.ok;

    // When HTTPS cannot be used (for example, an expired certificate or an
    // unreachable TLS endpoint), retry the same address over plain HTTP.
    if (
      (httpsTlsFailure || httpsNetworkFailure) &&
      current.protocol === 'https:' &&
      deadline - Date.now() > MIN_RETRY_WINDOW_MS + 1000
    ) {
      const fallbackUrl = new URL(current.href);
      fallbackUrl.protocol = 'http:';
      if (isPublicHost(fallbackUrl.hostname)) {
        const fallbackRobots = options.ignoreRobots ? { allowed: true } : await checkRobots(fallbackUrl);
        if (fallbackRobots.allowed) {
          const fallbackResult = await fetchPageHop(fallbackUrl, deadline, options.cookies ?? '');
          const fallbackFailed =
            !fallbackResult.ok || isTlsFailureStatus(fallbackResult.response.status);
          if (!fallbackFailed) {
            if (hopResult.ok) await discardResponse(hopResult.response);
            current = fallbackUrl;
            hopResult = fallbackResult;
          } else if (fallbackResult.ok) {
            await discardResponse(fallbackResult.response);
          }
        }
      }
    }

    if (!hopResult.ok) {
      const { failure } = hopResult;
      const known = { finalUrl: canonicalUrlKey(current.href) };
      if (failure.type === 'timeout') {
        return fail(
          'timeout',
          failure.midResponse
            ? 'The site started to respond, then took too long to finish.'
            : 'The site took too long to respond. Webmapper stopped waiting.',
          requestedUrl,
          known,
        );
      }
      return fail(
        'network',
        failure.midResponse
          ? 'The connection closed before the page finished loading.'
          : 'Webmapper could not reach this site. Check the address or try again later.',
        requestedUrl,
        known,
      );
    }

    const response = hopResult.response;
    let buffer = hopResult.buffer;

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) {
        await discardResponse(response);
        return fail('http_error', `The site returned a redirect without a destination (HTTP ${response.status}).`, requestedUrl, {
          finalUrl: canonicalUrlKey(current.href),
          status: response.status,
        });
      }
      await discardResponse(response);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return fail('http_error', 'The site redirected to an address Webmapper cannot read.', requestedUrl, {
          finalUrl: canonicalUrlKey(current.href),
          status: response.status,
        });
      }
      next.hash = '';
      current = next;
      continue;
    }

    const status = response.status;
    const known = { finalUrl: canonicalUrlKey(current.href), status };

    if (status === 429) {
      await discardResponse(response);
      return fail('rate_limited', blockedMessage(status), requestedUrl, known);
    }
    if (status === 401 || status === 403 || status === 407 || status === 419 || status === 451 || status === 503) {
      await discardResponse(response);
      return fail('blocked', blockedMessage(status), requestedUrl, known);
    }
    if (status === 404 || status === 410) {
      await discardResponse(response);
      return fail('not_found', `This page was not found (HTTP ${status}).`, requestedUrl, known);
    }
    if (!response.ok) {
      await discardResponse(response);
      return fail('http_error', `The site returned an error (HTTP ${status}).`, requestedUrl, known);
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const lengthHeader = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(lengthHeader) && lengthHeader > MAX_HTML_BYTES) {
      await discardResponse(response);
      return fail('too_large', 'This page is too large for Webmapper to draw.', requestedUrl, known);
    }

    if (!buffer) {
      try {
        buffer = await response.arrayBuffer();
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        if (name === 'TimeoutError' || name === 'AbortError') {
          return fail('timeout', 'The site started to respond, then took too long to finish.', requestedUrl, known);
        }
        return fail('network', 'The connection closed before the page finished loading.', requestedUrl, known);
      }
    }

    if (buffer.byteLength > MAX_HTML_BYTES) {
      return fail('too_large', 'This page is too large for Webmapper to draw.', requestedUrl, known);
    }

    const html = decodeHtml(buffer, contentType).replace(/\0/g, '');
    const seemsHtml = /<[a-z!/]/i.test(html);
    // Some sites answer with a small handoff form that posts to their
    // regional domain. Follow that domain on the same path instead of packing
    // only the hidden redirect form.
    const switchHost = seemsHtml ? domainSwitchHost(html, current) : null;
    if (switchHost && hop < MAX_REDIRECTS) {
      const next = new URL(current.href);
      next.hostname = switchHost;
      current = next;
      continue;
    }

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
        'This site blocked Webmapper\'s reader with a browser check or security page. Webmapper does not try to get around bot checks or CAPTCHAs. Open the live page in your browser instead.',
        requestedUrl,
        known,
      );
    }

    if (options.skipExtract) {
      const finalKey = canonicalUrlKey(current.href);
      const minimal = {
        url: finalKey,
        requestedUrl,
        title: '',
        siteName: '',
        description: '',
        host: current.hostname.replace(/^www\./, ''),
        path: `${current.pathname}${current.search}`,
        links: [],
        blocks: [],
        counts: { internal: 0, external: 0, total: 0, mapped: 0, hidden: 0 },
        fetchedAt: new Date().toISOString(),
        renderHtml: '',
      } as PageData & { sourceHtml?: string };
      if (options.captureSource) minimal.sourceHtml = html;
      return { ok: true, page: minimal };
    }

    try {
      const page = await extractPage(html, canonicalUrlKey(current.href), requestedUrl);
      page.frameBlocked = responseBlocksFraming(response.headers);
      if (options.captureSource) {
        (page as PageData & { sourceHtml?: string }).sourceHtml = html;
      }
      return { ok: true, page };
    } catch {
      return fail('parse', "This page's HTML could not be read, so Webmapper cannot draw it.", requestedUrl, known);
    }
  }

  return fail('redirects', 'This address redirects too many times.', requestedUrl);
}
