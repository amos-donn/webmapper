export function normalizeInputUrl(input: string): string | null {
  let raw = input.trim();
  if (!raw) return null;
  if (!/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(raw)) raw = `https://${raw}`;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  if (url.username || url.password) return null;

  const host = url.hostname.toLowerCase();
  if (!host.includes('.') && !host.startsWith('[') && host !== 'localhost') return null;

  url.hash = '';
  return url.href;
}

export function canonicalUrlKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url;
  }
}

export function fetchPathLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const path = `${parsed.pathname}${parsed.search}`;
    if (path && path !== '/') {
      return path.length > 34 ? `${path.slice(0, 31)}…` : path;
    }
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

const SECOND_LEVEL_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.au',
  'net.au',
  'org.au',
  'co.nz',
  'com.br',
  'co.in',
  'com.cn',
  'com.hk',
  'com.sg',
  'co.za',
  'com.mx',
  'com.tr',
  'com.tw',
]);

/** A site is the registrable domain, with www and subdomains folded in. */
export function siteDomain(urlOrHost: string): string {
  let host: string;
  try {
    host = new URL(urlOrHost).hostname.toLowerCase();
  } catch {
    host = urlOrHost.trim().toLowerCase();
  }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || !host.includes('.')) return host;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return host;
  const parts = host.split('.');
  if (parts.length >= 3) {
    const lastTwo = parts.slice(-2).join('.');
    if (SECOND_LEVEL_SUFFIXES.has(lastTwo)) return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

export function chromeUrlParts(url: string): { host: string; path: string } {
  try {
    const parsed = new URL(url);
    const path = `${parsed.pathname}${parsed.search}`;
    return {
      host: parsed.hostname.replace(/^www\./, ''),
      path: path === '/' ? '' : path,
    };
  } catch {
    return { host: url, path: '' };
  }
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat('en-US').format(value);
}

