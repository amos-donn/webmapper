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

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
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

export function isSameOrDescendantUrl(candidate: string, parent: string): boolean {
  try {
    const child = new URL(candidate);
    const base = new URL(parent);
    return child.origin === base.origin;
  } catch {
    return false;
  }
}
