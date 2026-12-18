import type { MappedPage, QueueItem } from '../../shared/types';
import { siteDomain } from '../../shared/url';

export const ALL_SITES = 'all';

export interface SiteSummary {
  site: string;
  count: number;
}

export function pageSite(page: MappedPage): string {
  return siteDomain(page.url);
}

export function siteGroups(pages: MappedPage[]): Array<{ site: string; pages: MappedPage[] }> {
  const groups: Array<{ site: string; pages: MappedPage[] }> = [];
  const bySite = new Map<string, MappedPage[]>();
  const ordered = [...pages].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  for (const page of ordered) {
    const site = pageSite(page);
    let list = bySite.get(site);
    if (!list) {
      list = [];
      bySite.set(site, list);
      groups.push({ site, pages: list });
    }
    list.push(page);
  }
  return groups;
}

export function siteEntryPage(pages: MappedPage[], site: string): MappedPage | null {
  const scoped = scopePages(pages, site);
  return (
    scoped.find((page) => page.parentId === null && page.status === 'ok') ??
    scoped.find((page) => page.status === 'ok') ??
    scoped.find((page) => page.parentId === null) ??
    scoped[0] ??
    null
  );
}

export interface SiteRemoval {
  pages: MappedPage[];
  queue: QueueItem[];
  removedPageIds: Set<string>;
  removedCount: number;
  removedQueueCount: number;
}

export function removeSiteFromMap(pages: MappedPage[], queue: QueueItem[], site: string): SiteRemoval {
  const removed = pages.filter((page) => pageSite(page) === site);
  const removedPageIds = new Set(removed.map((page) => page.id));
  if (removedPageIds.size === 0) {
    return { pages, queue, removedPageIds, removedCount: 0, removedQueueCount: 0 };
  }
  const byId = new Map(pages.map((page) => [page.id, page]));
  const nextPages = pages
    .filter((page) => !removedPageIds.has(page.id))
    .map((page) => {
      let parentId = page.parentId;
      while (parentId && removedPageIds.has(parentId)) {
        parentId = byId.get(parentId)?.parentId ?? null;
      }
      return parentId === page.parentId ? page : { ...page, parentId };
    });
  const nextQueue = queue.filter(
    (item) => !removedPageIds.has(item.fromPageId) && siteDomain(item.url) !== site,
  );
  return {
    pages: nextPages,
    queue: nextQueue,
    removedPageIds,
    removedCount: removedPageIds.size,
    removedQueueCount: queue.length - nextQueue.length,
  };
}

export function siteSummaries(pages: MappedPage[]): SiteSummary[] {
  return siteGroups(pages).map((group) => ({ site: group.site, count: group.pages.length }));
}

export function siteScopeLabel(scope: string): string {
  return scope === ALL_SITES ? 'All sites' : scope;
}

export function scopePages(pages: MappedPage[], scope: string): MappedPage[] {
  if (scope === ALL_SITES) return pages;
  return pages.filter((page) => pageSite(page) === scope);
}

export function pageCountsBySite(pages: MappedPage[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const page of pages) {
    const site = pageSite(page);
    counts.set(site, (counts.get(site) ?? 0) + 1);
  }
  return counts;
}

export function siteHasRoom(
  counts: Map<string, number>,
  site: string,
  target: number,
): boolean {
  if (!Number.isFinite(target)) return true;
  return (counts.get(site) ?? 0) < target;
}

export function queueForScope(
  pages: MappedPage[],
  queue: QueueItem[],
  scope: string,
): QueueItem[] {
  if (scope === ALL_SITES) return queue;
  const byId = new Map(pages.map((page) => [page.id, page]));
  return queue.filter((item) => {
    const parent = byId.get(item.fromPageId);
    return Boolean(parent && pageSite(parent) === scope);
  });
}

/** Queue items that can load now for this scope without passing a per-site card limit. */
export function eligibleQueueForScope(
  pages: MappedPage[],
  queue: QueueItem[],
  scope: string,
  target: number,
): QueueItem[] {
  const byId = new Map(pages.map((page) => [page.id, page]));
  const counts = pageCountsBySite(pages);
  return queue.filter((item) => {
    const parent = byId.get(item.fromPageId);
    if (!parent) return false;
    const parentSite = pageSite(parent);
    if (scope !== ALL_SITES && parentSite !== scope) return false;
    // An external target adds a card to its own site cluster, so its card
    // limit is the target site's limit, not the source site's.
    const limitSite = item.external ? siteDomain(item.url) : parentSite;
    return siteHasRoom(counts, limitSite, target);
  });
}

/** Largest card count of any site in scope. Used to raise a per-site limit. */
export function largestScopedSiteCount(pages: MappedPage[], scope: string): number {
  if (scope !== ALL_SITES) return pages.filter((page) => pageSite(page) === scope).length;
  let largest = 0;
  for (const count of pageCountsBySite(pages).values()) {
    if (count > largest) largest = count;
  }
  return largest;
}
