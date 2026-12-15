import type { MappedPage, QueueItem } from '../../shared/types';
import { canonicalUrlKey } from '../../shared/url';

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
      internalQueue: Array<{ url: string; linkId: number }>;
      select: boolean;
    }
  | { type: 'select'; id: string | null }
  | { type: 'clearQueue' };

export const EMPTY_MAP: MapState = { pages: [], queue: [], selectedId: null };

export interface TargetLookup {
  mapped: Map<string, { pageId: string; status: 'ok' | 'error' }>;
  queued: Set<string>;
  fetchingUrl: string | null;
}

export function mapReducer(state: MapState, action: MapAction): MapState {
  switch (action.type) {
    case 'reset':
      return EMPTY_MAP;

    case 'select':
      return { ...state, selectedId: action.id };

    case 'clearQueue':
      return { ...state, queue: [] };

    case 'pageLoaded': {
      const { draft } = action;
      const draftAliases = new Set(draft.aliases);
      const existing = state.pages.find((page) => page.aliases.some((alias) => draftAliases.has(alias)));

      if (existing) {
        return {
          ...state,
          selectedId: action.select ? existing.id : state.selectedId,
          queue: state.queue.filter((item) => !existing.aliases.includes(item.url)),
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
        queue.push({ url, fromPageId: newPage.id, linkId: link.linkId });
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

export function nextInternalLink(page: MappedPage, pages: MappedPage[]) {
  if (page.status !== 'ok' || !page.data) return null;
  for (const link of page.data.links) {
    if (link.external) continue;
    if (!findPageByUrl(pages, link.url)) return link;
  }
  return null;
}
