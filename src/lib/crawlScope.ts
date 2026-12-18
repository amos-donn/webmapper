import type { MappedPage } from '../../shared/types';

/** Limits applied to links that enter the crawl queue. */
export interface CrawlScope {
  /** Path prefix for queued URLs. Empty means any path. */
  pathPrefix: string;
  /** Maximum link depth from each start page. 0 keeps only start pages. Null means no limit. */
  maxDepth: number | null;
}

export const MAX_CRAWL_DEPTH = 99;

export const DEFAULT_CRAWL_SCOPE: CrawlScope = {
  pathPrefix: '',
  maxDepth: null,
};

/** Clean a path prefix. Accepts a path like /blog/ or a full URL. */
export function normalizePathPrefix(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
    try {
      text = new URL(text).pathname;
    } catch {
      // Keep the typed text and normalize it as a path below.
    }
  }
  text = text.split(/[?#]/)[0].trim();
  if (!text) return '';
  if (!text.startsWith('/')) text = `/${text}`;
  text = text.replace(/\/{2,}/g, '/');
  if (text.length > 240) text = text.slice(0, 240);
  return text;
}

/** Clean a maximum depth value. Blank or invalid means no limit. */
export function normalizeMaxDepth(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!text || !/^\d+$/.test(text)) {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) return null;
    return Math.min(MAX_CRAWL_DEPTH, Math.max(0, Math.trunc(parsed)));
  }
  return Math.min(MAX_CRAWL_DEPTH, Math.max(0, Number(text)));
}

export function normalizeCrawlScope(raw: unknown): CrawlScope {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    pathPrefix: normalizePathPrefix(obj.pathPrefix),
    maxDepth: normalizeMaxDepth(obj.maxDepth),
  };
}

export function hasPathRestriction(scope: CrawlScope): boolean {
  return Boolean(scope.pathPrefix) && scope.pathPrefix !== '/';
}

export function hasCrawlRestriction(scope: CrawlScope): boolean {
  return hasPathRestriction(scope) || scope.maxDepth !== null;
}

/** True when a URL path is the prefix or sits under it. */
export function urlMatchesPathPrefix(url: string, rawPrefix: string): boolean {
  const prefix = normalizePathPrefix(rawPrefix);
  if (!prefix) return true;
  let pathname = '/';
  try {
    pathname = new URL(url).pathname || '/';
  } catch {
    return false;
  }
  if (prefix === '/') return pathname.startsWith('/');
  if (prefix.endsWith('/')) {
    const bare = prefix.slice(0, -1);
    return pathname === bare || pathname.startsWith(prefix);
  }
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** Link depth from each start page. Start pages are depth 0. */
export function pageDepthMap(pages: readonly MappedPage[]): Map<string, number> {
  const byId = new Map<string, MappedPage>();
  for (const page of pages) byId.set(page.id, page);
  const depths = new Map<string, number>();
  for (const page of pages) {
    if (depths.has(page.id)) continue;
    const trail: MappedPage[] = [];
    const seen = new Set<string>();
    let current: MappedPage | undefined = page;
    let base = -1;
    while (current && !depths.has(current.id) && !seen.has(current.id)) {
      trail.push(current);
      seen.add(current.id);
      if (!current.parentId) {
        current = undefined;
        base = -1;
        break;
      }
      const parent = byId.get(current.parentId);
      if (!parent) {
        current = undefined;
        base = -1;
        break;
      }
      current = parent;
    }
    if (current && depths.has(current.id)) base = depths.get(current.id) ?? -1;
    let nextDepth = base;
    for (let index = trail.length - 1; index >= 0; index -= 1) {
      nextDepth += 1;
      depths.set(trail[index].id, nextDepth);
    }
  }
  return depths;
}

/** True when a link from a page at parentDepth may enter the queue. */
export function crawlLinkAllowed(
  url: string,
  parentDepth: number,
  rawScope: CrawlScope,
): boolean {
  const scope = normalizeCrawlScope(rawScope);
  if (scope.maxDepth !== null && parentDepth + 1 > scope.maxDepth) return false;
  return urlMatchesPathPrefix(url, scope.pathPrefix);
}

/** Filter new queue seeds found on a page at pageDepth. */
export function filterQueueSeedsForCrawlScope<T extends { url: string }>(
  seeds: readonly T[],
  pageDepth: number,
  rawScope: CrawlScope,
): T[] {
  const scope = normalizeCrawlScope(rawScope);
  if (!hasCrawlRestriction(scope)) return [...seeds];
  return seeds.filter((seed) => crawlLinkAllowed(seed.url, pageDepth, scope));
}
