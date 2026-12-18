import type { MappedPage, PageLink } from '../../shared/types';
import { chromeUrlParts } from '../../shared/url';

export interface SearchPageItem {
  kind: 'page';
  key: string;
  page: MappedPage;
  cardNumber: string;
  url: string;
  shownUrl: string;
  title: string;
  searchText: string;
}

export interface SearchLinkItem {
  kind: 'link';
  key: string;
  page: MappedPage;
  link: PageLink;
  cardNumber: string;
  cardLabel: string;
  label: string;
  url: string;
  searchText: string;
}

export type SearchItem = SearchPageItem | SearchLinkItem;

export interface SearchIndex {
  pages: SearchPageItem[];
  links: SearchLinkItem[];
  totalLinks: number;
}

export interface SearchResults {
  query: string;
  pages: SearchPageItem[];
  links: SearchLinkItem[];
  mapPageCount: number;
  mapLinkCount: number;
  searchableLinkCount: number;
}

export interface TextPart {
  text: string;
  match: boolean;
}

export function shownUrlOf(page: MappedPage): string {
  const parts = chromeUrlParts(page.url);
  return `${parts.host}${parts.path || '/'}`;
}

export function cardNumberText(page: MappedPage): string {
  return String(page.order + 1).padStart(2, '0');
}

export function buildSearchIndex(pages: MappedPage[]): SearchIndex {
  const pageItems: SearchPageItem[] = [];
  const linkItems: SearchLinkItem[] = [];
  let totalLinks = 0;

  for (const page of pages) {
    const cardNumber = cardNumberText(page);
    const shownUrl = shownUrlOf(page);
    const title =
      page.data?.title?.trim() || (page.status === 'error' ? 'Not mapped' : 'Untitled page');
    pageItems.push({
      kind: 'page',
      key: `page-${page.id}`,
      page,
      cardNumber,
      url: page.url,
      shownUrl,
      title,
      searchText: `${page.url}\n${shownUrl}`.toLowerCase(),
    });
    totalLinks += page.data?.counts.total ?? 0;

    if (!page.data) continue;
    const sortedLinks = [...page.data.links].sort(
      (a, b) => a.number - b.number || a.id - b.id,
    );
    for (const link of sortedLinks) {
      linkItems.push({
        kind: 'link',
        key: `link-${page.id}-${link.id}`,
        page,
        link,
        cardNumber,
        cardLabel: `Card ${cardNumber}`,
        label: link.label,
        url: link.url,
        searchText: `${link.label}\n${link.url}`.toLowerCase(),
      });
    }
  }

  return { pages: pageItems, links: linkItems, totalLinks };
}

export function runSearch(index: SearchIndex, rawQuery: string): SearchResults {
  const query = rawQuery.trim().toLowerCase();
  const pages = query
    ? index.pages.filter((item) => item.searchText.includes(query))
    : index.pages;
  const links = query
    ? index.links.filter((item) => item.searchText.includes(query))
    : index.links;
  return {
    query: rawQuery.trim(),
    pages,
    links,
    mapPageCount: index.pages.length,
    mapLinkCount: index.totalLinks,
    searchableLinkCount: index.links.length,
  };
}

export function flattenSearchRows(results: SearchResults, limit = 6): SearchItem[] {
  return [...results.pages.slice(0, limit), ...results.links.slice(0, limit)];
}

export function matchParts(text: string, rawQuery: string): TextPart[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [{ text, match: false }];
  const lower = text.toLowerCase();
  const parts: TextPart[] = [];
  let start = 0;
  let index = lower.indexOf(query);
  while (index !== -1) {
    if (index > start) parts.push({ text: text.slice(start, index), match: false });
    parts.push({ text: text.slice(index, index + query.length), match: true });
    start = index + query.length;
    index = lower.indexOf(query, start);
  }
  if (start < text.length) parts.push({ text: text.slice(start), match: false });
  return parts.length > 0 ? parts : [{ text, match: false }];
}

export function summaryLine(pageCount: number, linkCount: number): string {
  const pages = new Intl.NumberFormat('en-US').format(pageCount);
  const links = new Intl.NumberFormat('en-US').format(linkCount);
  return `${pages} ${pageCount === 1 ? 'page' : 'pages'} · ${links} ${
    linkCount === 1 ? 'link' : 'links'
  }`;
}

export function emptyStateLine(query: string): string {
  return `No page or link matches “${query.trim()}”.`;
}
