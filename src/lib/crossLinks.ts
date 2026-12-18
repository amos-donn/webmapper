import type { MappedPage, PageLink } from '../../shared/types';
import { canonicalUrlKey, siteDomain } from '../../shared/url';

export interface CrossSiteSource {
  page: MappedPage;
  links: PageLink[];
}

/**
 * Find every mapped page in another site that links to this page, with the
 * links on that source page that point here. Used to name the connector
 * origins in the page panel and to jump back to them.
 */
export function findCrossSiteSources(
  target: MappedPage,
  pages: MappedPage[],
): CrossSiteSource[] {
  const keys = new Set<string>();
  for (const alias of target.aliases) {
    const key = canonicalUrlKey(alias);
    if (key) keys.add(key);
  }
  const ownKey = canonicalUrlKey(target.url);
  if (ownKey) keys.add(ownKey);
  const targetSite = siteDomain(target.url);
  const sources: CrossSiteSource[] = [];
  const ordered = [...pages].sort(
    (a, b) => a.order - b.order || a.id.localeCompare(b.id),
  );
  for (const page of ordered) {
    if (page.id === target.id || page.status !== 'ok' || !page.data) continue;
    if (siteDomain(page.url) === targetSite) continue;
    const links = page.data.links
      .filter((link) => keys.has(canonicalUrlKey(link.url)))
      .sort((a, b) => a.number - b.number || a.id - b.id);
    if (links.length > 0) sources.push({ page, links });
  }
  return sources;
}
