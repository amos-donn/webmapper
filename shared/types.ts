export const MAX_PAGES = 30;
export const DEFAULT_PAGE_TARGET = MAX_PAGES;
export const PAGE_TARGET_STEP = 30;
export const MAX_PAGE_TARGET = 300;
export const UNLIMITED_PAGE_TARGET = Number.POSITIVE_INFINITY;
export const SITEMAP_PAGE_LIMIT = 100;
export const SITEMAP_CONCURRENCY = 6;
export const SITEMAP_WAVE_DELAY_MS = 150;
/** Pages fetched together per Crawl wave for each speed setting. */
export const CRAWL_WAVE_SIZE: Record<CrawlSpeed, number> = {
  slow: 2,
  normal: 4,
  fast: 6,
};
export const MAX_LINKS_PER_PAGE = 64;
export const CLUSTER_GAP = 320;

export interface CardDisplay {
  title: boolean;
  url: boolean;
  links: boolean;
}

export const DEFAULT_CARD_DISPLAY: CardDisplay = {
  title: false,
  url: true,
  links: true,
};

// World-space geometry. Every page is a card that shows a scaled rendering of
// the fetched page; link tags sit in compact rails on both sides.
export const CARD_WIDTH = 560;
export const CARD_LARGE_WIDTH = 820;
export const CARD_HEIGHT = 456;
export const CARD_LARGE_HEIGHT = 600;
export const CARD_INNER_WIDTH = 390;
export const CHROME_HEIGHT = 36;
export const COMPACT_BODY_HEIGHT = 180;
export const COMPACT_CARD_HEIGHT = CHROME_HEIGHT + COMPACT_BODY_HEIGHT;
export const RENDER_VIEWPORT_WIDTH = 1280;
export const MAX_VISIBLE_TAGS = 8;
/** Live rendered cards kept mounted at once; other cards stay unrendered. */
export const MAX_RENDERED_CARDS = 8;
/** Revealed cards kept mounted at once in cloud mode. */
export const MAX_CLOUD_REVEALED = 4;
export const TAG_WIDTH = 134;
export const TAG_MAX_WIDTH = 300;
export const TAG_HEIGHT = 22;
export const TAG_GAP = 3;
export const RAIL_GAP = 34;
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
  /** One reading-order number shared by badge, rail tag, inspector and arrow. */
  number: number;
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
  renderHtml: string;
  /** True when the HTML shell is empty but loads scripts to fill itself in. */
  needsScripts?: boolean;
  /** True when the site response forbids showing the live page in a frame. */
  frameBlocked?: boolean;
  /** Script-enabled HTML snapshot for a sandboxed srcdoc frame (no same-origin). */
  scriptHtml?: string;
}

export type ApiErrorCode =
  | 'invalid_url'
  | 'robots'
  | 'redirects'
  | 'blocked'
  | 'rate_limited'
  | 'site_error'
  | 'not_found'
  | 'http_error'
  | 'not_html'
  | 'too_large'
  | 'timeout'
  | 'network'
  | 'worker'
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

export type SnapshotErrorCode = ApiErrorCode | 'unpackable';

export type PackMode = 'standard' | 'advanced';

export interface SnapshotStats {
  stylesheets: number;
  styleBlocks: number;
  scripts: number;
  inlineScripts: number;
  moduleScripts: number;
  images: number;
  fonts: number;
  icons: number;
  media: number;
  runtimeData: number;
  workers?: number;
  wasm?: number;
  skipped: number;
  bytes: number;
}

export interface PendingAsset {
  token: string;
  url: string;
  kind: string;
}

export type PackStage = 'page' | 'styles' | 'scripts' | 'data' | 'assets' | 'starting';

export interface PackProgress {
  stage: PackStage;
  done?: number;
  total?: number;
}

export type SnapshotStreamEvent =
  | ({ type: 'progress' } & PackProgress)
  | {
      type: 'pending';
      ok: false;
      code: 'assets_pending';
      session?: unknown;
      sessionToken?: string;
      pendingCount?: number;
      message?: string;
      progress?: PackProgress[];
    }
  | { type: 'result'; response: SnapshotResponse };

export interface PageSnapshot {
  url: string;
  requestedUrl: string;
  title: string;
  html: string;
  stats: SnapshotStats;
  notes: string[];
  runtimeUrls: string[];
  pendingAssets?: PendingAsset[];
  packMode?: PackMode;
  packedAt: string;
}

export interface SnapshotSuccess {
  ok: true;
  snapshot: PageSnapshot;
  progress?: PackProgress[];
}

export interface SnapshotFailure {
  ok: false;
  code: SnapshotErrorCode;
  message: string;
  url: string;
  finalUrl?: string;
}

export type SnapshotResponse = SnapshotSuccess | SnapshotFailure;

export interface FetchOutcome {
  status: 'ok' | 'error';
  kind: 'root' | 'expand' | 'crawl' | 'link';
  url: string;
  pageId?: string;
  title?: string;
  reason?: string;
  message?: string;
  linksFound?: number;
  at: number;
}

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
  /** Loading cards show a placeholder while the first page is fetched. */
  status: 'ok' | 'error' | 'loading';
  data?: PageData;
  error?: PageError;
  fetchedAt: string;
  /** Set when the card came back from the saved map, not from a new fetch. */
  restored?: boolean;
}

export interface QueueItem {
  url: string;
  fromPageId: string;
  linkId: number;
  /** True when this queued link leaves the parent's site. */
  external?: boolean;
}

export interface QueueLinkSeed {
  url: string;
  linkId: number;
  external?: boolean;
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
  width: number;
  height: number;
  railWidth: number;
  /** Depth from the root page: 0 for the root, 1 for its children, and so on. */
  col: number;
  /** Visual row on the canvas, including wrapped rows within a depth band. */
  row: number;
  /** Left-to-right index inside its visual row. */
  column: number;
  /** Rail width reserved in the column plan when rails are shown, else 0. */
  railExtent: number;
}
