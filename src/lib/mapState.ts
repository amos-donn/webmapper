import type { MappedPage, PageData, QueueItem, QueueLinkSeed } from '../../shared/types';
import { canonicalUrlKey } from '../../shared/url';
import { crawlLinkAllowed, pageDepthMap, type CrawlScope } from './crawlScope';

export type PageDraft = Omit<MappedPage, 'order' | 'col'>;

export interface MapState {
  pages: MappedPage[];
  queue: QueueItem[];
  selectedId: string | null;
}

export type MapAction =
  | { type: 'reset' }
  | {
      type: 'pageLoaded';
      draft: PageDraft;
      internalQueue: QueueLinkSeed[];
      select: boolean;
    }
  | { type: 'select'; id: string | null }
  | { type: 'addPending'; page: MappedPage; select: boolean }
  | {
      type: 'resolvePending';
      pageId: string;
      draft: PageDraft;
      internalQueue: QueueLinkSeed[];
      select: boolean;
    }
  | { type: 'removePending'; pageId: string }
  | { type: 'assignNumbers'; pageId: string; numbers: Record<number, number> }
  | { type: 'assignNumbersBatch'; changes: Record<string, Record<number, number>> }
  | { type: 'patchPageData'; pageId: string; patch: Partial<PageData> }
  | { type: 'clearQueue' }
  | { type: 'replaceData'; pages: MappedPage[]; queue: QueueItem[] };

export const EMPTY_MAP: MapState = { pages: [], queue: [], selectedId: null };

export interface TargetLookup {
  mapped: Map<string, { pageId: string; status: 'ok' | 'error' }>;
  queued: Set<string>;
  fetchingUrls: ReadonlySet<string>;
}

export function mapReducer(state: MapState, action: MapAction): MapState {
  switch (action.type) {
    case 'reset':
      return EMPTY_MAP;

    case 'select':
      return { ...state, selectedId: action.id };

    case 'addPending': {
      const page = action.page;
      const existing = state.pages.find((candidate) =>
        candidate.aliases.some((alias) => page.aliases.includes(alias)),
      );
      if (existing) {
        return action.select ? { ...state, selectedId: existing.id } : state;
      }
      const newPage: MappedPage = {
        ...page,
        order: state.pages.length,
        col: 0,
      };
      return {
        ...state,
        pages: [...state.pages, newPage],
        selectedId: action.select ? newPage.id : state.selectedId,
      };
    }

    case 'resolvePending': {
      const pending = state.pages.find((candidate) => candidate.id === action.pageId);
      if (!pending) {
        return mapReducer(state, {
          type: 'pageLoaded',
          draft: action.draft,
          internalQueue: action.internalQueue,
          select: action.select,
        });
      }
      const draft = action.draft;
      const draftAliases = new Set(draft.aliases);
      const existing = state.pages.find(
        (candidate) =>
          candidate.id !== action.pageId &&
          candidate.aliases.some((alias) => draftAliases.has(alias)),
      );
      if (existing) {
        const merged = Array.from(new Set([...existing.aliases, ...draft.aliases]));
        return {
          ...state,
          pages: state.pages
            .filter((candidate) => candidate.id !== action.pageId)
            .map((candidate) =>
              candidate.id === existing.id ? { ...candidate, aliases: merged } : candidate,
            ),
          selectedId: action.select ? existing.id : state.selectedId === action.pageId ? existing.id : state.selectedId,
          queue: state.queue.filter((item) => !draftAliases.has(item.url)),
        };
      }
      const newPage: MappedPage = {
        ...draft,
        order: pending.order,
        col: 0,
      };
      const newAliases = new Set(newPage.aliases);
      const queue = state.queue.filter((item) => !newAliases.has(item.url));
      const queued = new Set(queue.map((item) => item.url));
      const known = new Set<string>();
      for (const page of state.pages) {
        if (page.id === action.pageId) continue;
        for (const alias of page.aliases) known.add(alias);
      }
      for (const alias of newPage.aliases) known.add(alias);
      for (const link of action.internalQueue) {
        const url = canonicalUrlKey(link.url);
        if (known.has(url) || queued.has(url)) continue;
        queued.add(url);
        queue.push({
          url,
          fromPageId: newPage.id,
          linkId: link.linkId,
          ...(link.external ? { external: true } : {}),
        });
      }
      return {
        ...state,
        pages: state.pages.map((candidate) => (candidate.id === action.pageId ? newPage : candidate)),
        queue,
        selectedId: action.select ? newPage.id : state.selectedId,
      };
    }

    case 'removePending': {
      if (!state.pages.some((candidate) => candidate.id === action.pageId)) return state;
      return {
        ...state,
        pages: state.pages.filter((candidate) => candidate.id !== action.pageId),
        selectedId: state.selectedId === action.pageId ? null : state.selectedId,
      };
    }

    case 'assignNumbers': {
      const page = state.pages.find((candidate) => candidate.id === action.pageId);
      if (!page || page.status !== 'ok' || !page.data) return state;
      let changed = false;
      const links = page.data.links.map((link) => {
        const next = action.numbers[link.id];
        if (next == null || next === link.number) return link;
        changed = true;
        return { ...link, number: next };
      });
      // Keep queued links from this page in reading-order (stored number)
      // order for both Expand and Crawl.
      const numberAt = (linkId: number) => action.numbers[linkId] ?? Number.MAX_SAFE_INTEGER;
      const positions: number[] = [];
      state.queue.forEach((item, index) => {
        if (item.fromPageId === page.id) positions.push(index);
      });
      const orderedItems = positions
        .map((index) => state.queue[index])
        .sort((a, b) => numberAt(a.linkId) - numberAt(b.linkId));
      const queue = [...state.queue];
      positions.forEach((index, i) => {
        queue[index] = orderedItems[i];
      });
      const queueChanged = positions.some((index) => state.queue[index] !== queue[index]);

      if (!changed && !queueChanged) return state;
      return {
        ...state,
        pages: state.pages.map((candidate) =>
          candidate.id === page.id
            ? { ...candidate, data: { ...page.data!, links } }
            : candidate,
        ),
        queue,
      };
    }

    case 'assignNumbersBatch': {
      const changes = action.changes;
      if (Object.keys(changes).length === 0) return state;
      let pagesChanged = false;
      const numberAtFor = (pageId: string, linkId: number) =>
        changes[pageId]?.[linkId] ?? Number.MAX_SAFE_INTEGER;
      const pages = state.pages.map((page) => {
        const numbers = changes[page.id];
        if (!numbers || page.status !== 'ok' || !page.data) return page;
        let changed = false;
        const links = page.data.links.map((link) => {
          const next = numbers[link.id];
          if (next == null || next === link.number) return link;
          changed = true;
          return { ...link, number: next };
        });
        if (!changed) return page;
        pagesChanged = true;
        return { ...page, data: { ...page.data, links } };
      });
      if (!pagesChanged) return state;
      // Reorder queued links for every changed page in one pass.
      const affected = new Set(Object.keys(changes));
      const queue = [...state.queue];
      for (const pageId of affected) {
        const positions: number[] = [];
        queue.forEach((item, index) => {
          if (item.fromPageId === pageId) positions.push(index);
        });
        if (positions.length < 2) continue;
        const orderedItems = positions
          .map((index) => queue[index])
          .sort((a, b) => numberAtFor(pageId, a.linkId) - numberAtFor(pageId, b.linkId));
        positions.forEach((index, i) => {
          queue[index] = orderedItems[i];
        });
      }
      return { ...state, pages, queue };
    }

    case 'patchPageData': {
      const page = state.pages.find((candidate) => candidate.id === action.pageId);
      if (!page || page.status !== 'ok' || !page.data) return state;
      return {
        ...state,
        pages: state.pages.map((candidate) =>
          candidate.id === page.id
            ? { ...candidate, data: { ...page.data!, ...action.patch } }
            : candidate,
        ),
      };
    }

    case 'clearQueue':
      return { ...state, queue: [] };

    case 'replaceData':
      return {
        pages: action.pages,
        queue: action.queue,
        selectedId:
          state.selectedId && action.pages.some((page) => page.id === state.selectedId)
            ? state.selectedId
            : null,
      };

    case 'pageLoaded': {
      const { draft } = action;
      const draftAliases = new Set(draft.aliases);
      const existing = state.pages.find((page) => page.aliases.some((alias) => draftAliases.has(alias)));

      if (existing) {
        const clearAliases = new Set([...existing.aliases, ...draft.aliases]);
        const mergedAliases = Array.from(clearAliases);
        const aliasesChanged = mergedAliases.length !== existing.aliases.length;
        return {
          ...state,
          pages: aliasesChanged
            ? state.pages.map((page) =>
                page.id === existing.id ? { ...page, aliases: mergedAliases } : page,
              )
            : state.pages,
          selectedId: action.select ? existing.id : state.selectedId,
          queue: state.queue.filter((item) => !clearAliases.has(item.url)),
        };
      }

      // Every child goes one column to the right of its parent, internal or
      // external. A page keeps its column for the life of the map.
      const parent = draft.parentId ? state.pages.find((page) => page.id === draft.parentId) : null;
      const col = draft.parentId && parent ? parent.col + 1 : 0;
      const newPage: MappedPage = { ...draft, order: state.pages.length, col };

      const newAliases = new Set(newPage.aliases);
      const queue = state.queue.filter((item) => !newAliases.has(item.url));
      const queued = new Set(queue.map((item) => item.url));
      const known = new Set<string>();
      for (const page of [...state.pages, newPage]) {
        for (const alias of page.aliases) known.add(alias);
      }

      for (const link of action.internalQueue) {
        const url = canonicalUrlKey(link.url);
        if (known.has(url) || queued.has(url)) continue;
        queued.add(url);
        queue.push({
          url,
          fromPageId: newPage.id,
          linkId: link.linkId,
          ...(link.external ? { external: true } : {}),
        });
      }

      return {
        pages: [...state.pages, newPage],
        queue,
        selectedId: action.select ? newPage.id : state.selectedId,
      };
    }

    default:
      return state;
  }
}

export function findPageByUrl(pages: MappedPage[], url: string): MappedPage | null {
  const key = canonicalUrlKey(url);
  return pages.find((page) => page.aliases.includes(key)) ?? null;
}

/**
 * Rebuild the crawl queue for a restored map from the saved links on its
 * pages. Pages are read in arrival order and their internal links in stored
 * reading order, matching the queue the live crawl would have built. Links
 * that already have a card, or that are already queued, are skipped. The full
 * queue is rebuilt so the page total can be raised or a sitemap can continue
 * after restore.
 */
export function rebuildQueueFromSavedPages(
  pages: MappedPage[],
  includeExternal = false,
  crawlScope?: CrawlScope,
): QueueItem[] {
  if (pages.length === 0) return [];
  const depths = crawlScope ? pageDepthMap(pages) : null;
  const known = new Set<string>();
  for (const page of pages) {
    for (const alias of page.aliases) known.add(canonicalUrlKey(alias));
  }
  const queued = new Set<string>();
  const queue: QueueItem[] = [];
  const orderedPages = [...pages].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  for (const page of orderedPages) {
    if (page.status !== 'ok' || !page.data) continue;
    const depth = depths?.get(page.id) ?? 0;
    const links = [...page.data.links].sort((a, b) => a.number - b.number || a.id - b.id);
    for (const link of links) {
      if (link.external && !includeExternal) continue;
      const url = canonicalUrlKey(link.url);
      if (crawlScope && !crawlLinkAllowed(url, depth, crawlScope)) continue;
      if (!url || known.has(url) || queued.has(url)) continue;
      queued.add(url);
      queue.push({
        url,
        fromPageId: page.id,
        linkId: link.id,
        ...(link.external ? { external: true } : {}),
      });
    }
  }
  return queue;
}

export function nextInternalLink(page: MappedPage, pages: MappedPage[]) {
  if (page.status !== 'ok' || !page.data) return null;
  const ordered = [...page.data.links].sort(
    (a, b) => a.number - b.number || a.id - b.id,
  );
  for (const link of ordered) {
    if (link.external) continue;
    if (!findPageByUrl(pages, link.url)) return link;
  }
  return null;
}

export function nextExternalLink(page: MappedPage, pages: MappedPage[]) {
  if (page.status !== 'ok' || !page.data) return null;
  const ordered = [...page.data.links].sort(
    (a, b) => a.number - b.number || a.id - b.id,
  );
  for (const link of ordered) {
    if (!link.external) continue;
    if (!findPageByUrl(pages, link.url)) return link;
  }
  return null;
}
