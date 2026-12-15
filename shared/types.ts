export const MAX_PAGES = 60;
export const MAX_LINKS_PER_PAGE = 64;

// World-space geometry. Every page is a fixed-size card; link tags sit in
// compact rails on both sides, which is why a full card footprint is wider.
// A full footprint (636 px) fits a 360 px phone at the 55% minimum scale.
export const CARD_WIDTH = 348;
export const CARD_HEIGHT = 280;
export const CARD_INNER_WIDTH = 318;
export const CHROME_HEIGHT = 36;
export const MAX_VISIBLE_TAGS = 8;
export const TAG_WIDTH = 134;
export const TAG_HEIGHT = 22;
export const TAG_GAP = 3;
export const RAIL_GAP = 10;
export const RAIL_WIDTH = TAG_WIDTH + RAIL_GAP;
export const RAIL_TOP = 50;
export const RAIL_BOTTOM = 8;
export const COLUMN_GAP = 112;
export const COLUMN_WIDTH = CARD_WIDTH + RAIL_WIDTH * 2 + COLUMN_GAP;
export const ROW_GAP = 64;

export interface LinkRef {
  linkId: number;
  text: string;
  button?: boolean;
}

export interface TextRun {
  kind: 'text';
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

export interface LinkRun {
  kind: 'link';
  text: string;
  linkId: number;
  button?: boolean;
}

export type InlineRun = TextRun | LinkRun;

export interface CardItem {
  title?: InlineRun[];
  body?: InlineRun[];
  action?: LinkRef;
}

export type Block =
  | {
      type: 'nav';
      brand: string;
      brandLink?: LinkRef;
      links: LinkRef[];
    }
  | { type: 'heading'; level: 1 | 2 | 3; runs: InlineRun[] }
  | { type: 'paragraph'; runs: InlineRun[]; lead?: boolean }
  | { type: 'list'; ordered?: boolean; items: InlineRun[][] }
  | { type: 'cards'; items: CardItem[] }
  | { type: 'image'; alt: string; shape: 'wide' | 'small'; caption?: string }
  | { type: 'code'; text: string }
  | { type: 'quote'; runs: InlineRun[] }
  | { type: 'actions'; runs: InlineRun[] }
  | { type: 'form'; placeholder: string; button: string }
  | { type: 'table'; rows: InlineRun[][] }
  | { type: 'links'; title: string; links: LinkRef[] }
  | { type: 'footer'; runs: InlineRun[] }
  | { type: 'divider' }
  | { type: 'note'; text: string };

export interface PageLink {
  id: number;
  url: string;
  label: string;
  nodeLabel: string;
  external: boolean;
}

export interface PageCounts {
  internal: number;
  external: number;
  total: number;
  mapped: number;
  hidden: number;
}

export interface PageData {
  url: string;
  requestedUrl: string;
  title: string;
  siteName: string;
  description: string;
  host: string;
  path: string;
  links: PageLink[];
  blocks: Block[];
  counts: PageCounts;
  fetchedAt: string;
}

export type ApiErrorCode =
  | 'invalid_url'
  | 'robots'
  | 'blocked'
  | 'not_found'
  | 'http_error'
  | 'not_html'
  | 'too_large'
  | 'timeout'
  | 'network'
  | 'parse';

export interface PageSuccess {
  ok: true;
  page: PageData;
}

export interface PageFailure {
  ok: false;
  code: ApiErrorCode;
  message: string;
  url: string;
  finalUrl?: string;
  status?: number;
}

export type PageResponse = PageSuccess | PageFailure;

export interface PageError {
  code: ApiErrorCode;
  message: string;
  status?: number;
}

export interface MappedPage {
  id: string;
  requestedUrl: string;
  url: string;
  aliases: string[];
  parentId: string | null;
  parentLinkId: number | null;
  viaExternal: boolean;
  col: number;
  order: number;
  status: 'ok' | 'error';
  data?: PageData;
  error?: PageError;
  fetchedAt: string;
}

export interface QueueItem {
  url: string;
  fromPageId: string;
  linkId: number;
}

export type CrawlSpeed = 'slow' | 'normal' | 'fast';

export const SPEED_MS: Record<CrawlSpeed, number> = {
  slow: 5000,
  normal: 3000,
  fast: 1500,
};

export interface LinkTargetState {
  status: 'pending' | 'queued' | 'fetching' | 'mapped' | 'error';
  pageId?: string;
}

export interface PagePosition {
  id: string;
  x: number;
  y: number;
  height: number;
  col: number;
}
