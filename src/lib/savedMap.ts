import type {
  ApiErrorCode,
  Block,
  CardDisplay,
  CardItem,
  InlineRun,
  LinkRef,
  MappedPage,
  PageCounts,
  PageData,
  PageError,
  PageLink,
} from '../../shared/types';
import {
  DEFAULT_PAGE_TARGET,
  PAGE_TARGET_STEP,
  UNLIMITED_PAGE_TARGET,
} from '../../shared/types';
import { canonicalUrlKey, hostOf, normalizeInputUrl, siteDomain } from '../../shared/url';
import { normalizeCardDisplay } from './cardDisplay';
import { normalizeCrawlScope, type CrawlScope } from './crawlScope';
import { makeExclusionRule, type ExclusionRule } from './exclusions';
import { renderBlocksToHtml } from './pageContent';
import { pageHasNoText } from './pageText';

/** The single localStorage key that holds the last map. */
const SAVED_MAP_KEY = 'webmapper.lastMap';
/** Named scrapes live in a separate list in this browser. */
const SAVED_SCRAPES_KEY = 'webmapper.savedScrapes';
const SAVED_VERSION = 1;
const MAX_RESTORED_CARDS = 1000;
const MAX_RESTORED_LINKS = 64;
const MAX_STORED_HTML_CHARS = 1_800_000;
const MAX_STORED_HTML_PER_CARD = 1_200_000;
const MAX_STORED_BLOCKS = 120;
const SCRAPE_CODE_PREFIX = 'WM1.';

interface StoredExclusion {
  kind: 'site' | 'pattern';
  value: string;
}

interface StoredScrape {
  id: string;
  name: string;
  savedAt: string;
  sites: number;
  pages: number;
  payload: string;
}

export interface SavedScrapeSummary {
  id: string;
  name: string;
  savedAt: string;
  sites: number;
  pages: number;
}

export interface SaveScrapeResult {
  ok: boolean;
  id?: string;
  overwritten?: boolean;
  error?: string;
}

interface StoredLink {
  id: number;
  number: number;
  url: string;
  label: string;
  external: boolean;
}

interface StoredCard {
  id: string;
  url: string;
  requestedUrl?: string;
  aliases?: string[];
  title: string;
  siteName?: string;
  description?: string;
  parentId: string | null;
  parentLinkId: number | null;
  viaExternal: boolean;
  col: number;
  order: number;
  status: 'ok' | 'error';
  empty?: boolean;
  error?: PageError;
  counts?: PageCounts;
  links: StoredLink[];
  blocks?: Block[];
  renderHtml?: string;
  needsScripts?: boolean;
  frameBlocked?: boolean;
  fetchedAt?: string;
  callsUsed?: number;
}

interface StoredMap {
  version: number;
  savedAt: string;
  rootUrl: string;
  rootUrls?: string[];
  pageTarget?: number | null;
  exclusions?: StoredExclusion[];
  cardDisplay?: CardDisplay;
  crawlScope?: CrawlScope;
  cards: StoredCard[];
}

export interface RestoredMap {
  pages: MappedPage[];
  rootUrl: string;
  rootUrls?: string[];
  pageTarget: number;
  exclusions: ExclusionRule[];
  cardDisplay: CardDisplay;
  crawlScope: CrawlScope;
}

interface MapSaveMeta {
  exclusions?: ExclusionRule[];
  cardDisplay?: CardDisplay;
  crawlScope?: CrawlScope;
}

interface MapSaveOptions {
  /** Total characters of cleaned page HTML kept in this snapshot. */
  htmlBudget?: number;
}

function emptyCounts(): PageCounts {
  return { internal: 0, external: 0, total: 0, mapped: 0, hidden: 0 };
}

function countsFor(data: PageData | undefined): PageCounts | undefined {
  if (!data) return undefined;
  const counts = data.counts;
  return {
    internal: counts.internal,
    external: counts.external,
    total: counts.total,
    mapped: counts.mapped,
    hidden: counts.hidden,
  };
}

function serializeMap(
  pages: MappedPage[],
  pageTarget = DEFAULT_PAGE_TARGET,
  meta?: MapSaveMeta,
  options?: MapSaveOptions,
): string {
  const saveable = pages.filter(
    (page): page is MappedPage & { status: 'ok' | 'error' } => page.status !== 'loading',
  );
  const root = saveable.find((page) => page.parentId === null) ?? saveable[0];
  const rootUrls = saveable
    .filter((page) => page.parentId === null)
    .map((page) => page.url);
  const savedPages = saveable.slice(0, MAX_RESTORED_CARDS);

  // Keep real cleaned page HTML for the cards that fit the snapshot budget,
  // root first and then in map order. Every card also keeps its extracted
  // blocks, so a card beyond the HTML budget still renders real page content.
  let remainingHtml = Math.max(0, Math.floor(options?.htmlBudget ?? MAX_STORED_HTML_CHARS));
  const htmlPageIds = new Set<string>();
  const htmlOrder = [...savedPages].sort(
    (a, b) =>
      (a.parentId === null ? 0 : 1) - (b.parentId === null ? 0 : 1) ||
      a.order - b.order ||
      a.id.localeCompare(b.id),
  );
  for (const page of htmlOrder) {
    if (page.status !== 'ok' || !page.data?.renderHtml) continue;
    const html = page.data.renderHtml;
    if (html.length > MAX_STORED_HTML_PER_CARD || html.length > remainingHtml) continue;
    htmlPageIds.add(page.id);
    remainingHtml -= html.length;
  }

  const cards: StoredCard[] = savedPages.map((page) => {
    const data = page.data;
    const links: StoredLink[] = data
      ? [...data.links]
          .sort((a, b) => a.number - b.number || a.id - b.id)
          .slice(0, MAX_RESTORED_LINKS)
          .map((link) => ({
            id: link.id,
            number: link.number,
            url: link.url,
            label: link.label,
            external: link.external,
          }))
      : [];
    const extraAliases = page.aliases.filter(
      (alias) => alias !== page.url && alias !== page.requestedUrl,
    );
    const card: StoredCard = {
      id: page.id,
      url: page.url,
      ...(page.requestedUrl && page.requestedUrl !== page.url
        ? { requestedUrl: page.requestedUrl }
        : {}),
      ...(extraAliases.length > 0 ? { aliases: extraAliases } : {}),
      title: data?.title ?? '',
      parentId: page.parentId,
      parentLinkId: page.parentLinkId,
      viaExternal: page.viaExternal,
      col: page.col,
      order: page.order,
      status: page.status,
      links,
    };
    if (page.status === 'ok' && data) {
      card.empty = pageHasNoText(data);
      card.counts = countsFor(data);
      if (data.siteName) card.siteName = data.siteName.slice(0, 200);
      if (data.description) card.description = data.description.slice(0, 500);
      if (data.blocks.length > 0) card.blocks = data.blocks.slice(0, MAX_STORED_BLOCKS);
      if (data.needsScripts) card.needsScripts = true;
      if (typeof data.frameBlocked === 'boolean') card.frameBlocked = data.frameBlocked;
      if (htmlPageIds.has(page.id)) card.renderHtml = data.renderHtml;
    }
    if (page.error) {
      card.error = {
        code: page.error.code,
        message: page.error.message,
        ...(page.error.status != null ? { status: page.error.status } : {}),
      };
    }
    if (page.fetchedAt) card.fetchedAt = page.fetchedAt;
    if (typeof page.callsUsed === 'number' && Number.isFinite(page.callsUsed) && page.callsUsed >= 0) {
      card.callsUsed = Math.floor(page.callsUsed);
    }
    return card;
  });

  const crawlScope = normalizeCrawlScope(meta?.crawlScope);
  const stored: StoredMap = {
    version: SAVED_VERSION,
    savedAt: new Date().toISOString(),
    rootUrl: root?.url ?? '',
    ...(rootUrls.length > 1 ? { rootUrls } : {}),
    pageTarget: Number.isFinite(pageTarget) ? pageTarget : null,
    ...(meta?.exclusions?.length
      ? {
          exclusions: meta.exclusions.map((rule) => ({
            kind: rule.kind,
            value: rule.value,
          })),
        }
      : {}),
    ...(meta?.cardDisplay ? { cardDisplay: meta.cardDisplay } : {}),
    ...(crawlScope.pathPrefix || crawlScope.maxDepth !== null ? { crawlScope } : {}),
    cards,
  };
  return JSON.stringify(stored);
}

export function saveMapToStorage(
  pages: MappedPage[],
  pageTarget = DEFAULT_PAGE_TARGET,
  meta?: MapSaveMeta,
): void {
  if (!pages.some((page) => page.status !== 'loading')) return;
  try {
    window.localStorage.setItem(SAVED_MAP_KEY, serializeMap(pages, pageTarget, meta));
    return;
  } catch {
    // The full snapshot can be too large for localStorage. Retry with the
    // compact block preview only so the map still restores real content.
  }
  try {
    window.localStorage.setItem(
      SAVED_MAP_KEY,
      serializeMap(pages, pageTarget, meta, { htmlBudget: 0 }),
    );
  } catch {
    // Storage can be full or unavailable. The live map still works.
  }
}

export function clearSavedMap(): void {
  try {
    window.localStorage.removeItem(SAVED_MAP_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function readCount(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function readCounts(raw: unknown, links: PageLink[]): PageCounts {
  const derived = emptyCounts();
  for (const link of links) {
    if (link.external) derived.external += 1;
    else derived.internal += 1;
  }
  derived.total = derived.internal + derived.external;
  derived.mapped = links.length;
  derived.hidden = 0;
  if (!raw || typeof raw !== 'object') return derived;
  const obj = raw as Record<string, unknown>;
  const internal = readCount(obj.internal, derived.internal);
  const external = readCount(obj.external, derived.external);
  const total = Math.max(internal + external, readCount(obj.total, internal + external));
  return {
    internal,
    external,
    total,
    mapped: Math.min(links.length, readCount(obj.mapped, links.length)),
    hidden: readCount(obj.hidden, Math.max(0, total - links.length)),
  };
}

function parseLink(raw: unknown): PageLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'number' || !Number.isFinite(obj.id)) return null;
  if (typeof obj.number !== 'number' || !Number.isFinite(obj.number)) return null;
  if (typeof obj.url !== 'string' || !obj.url.trim()) return null;
  if (typeof obj.label !== 'string') return null;
  if (typeof obj.external !== 'boolean') return null;
  const url = canonicalUrlKey(obj.url);
  return {
    id: Math.trunc(obj.id),
    number: Math.trunc(obj.number),
    url,
    label: obj.label,
    nodeLabel: obj.label,
    external: obj.external,
  };
}

function parseError(raw: unknown): PageError | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.code !== 'string' || typeof obj.message !== 'string') return null;
  return {
    code: obj.code as ApiErrorCode,
    message: obj.message,
    ...(typeof obj.status === 'number' && Number.isFinite(obj.status)
      ? { status: obj.status }
      : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readText(value: unknown, max = 4000): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function parseLinkRef(raw: unknown): LinkRef | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (typeof obj.linkId !== 'number' || !Number.isFinite(obj.linkId)) return null;
  const text = readText(obj.text, 240);
  if (!text) return null;
  return {
    linkId: Math.trunc(obj.linkId),
    text,
    ...(obj.button === true ? { button: true } : {}),
  };
}

function parseLinkRefs(raw: unknown, limit = 32): LinkRef[] {
  if (!Array.isArray(raw)) return [];
  const refs: LinkRef[] = [];
  for (const item of raw.slice(0, limit)) {
    const ref = parseLinkRef(item);
    if (ref) refs.push(ref);
  }
  return refs;
}

function parseRuns(raw: unknown, limit = 80): InlineRun[] {
  if (!Array.isArray(raw)) return [];
  const runs: InlineRun[] = [];
  for (const item of raw.slice(0, limit)) {
    const obj = asRecord(item);
    if (!obj) continue;
    const text = readText(obj.text, 2000);
    if (!text) continue;
    if (obj.kind === 'link') {
      if (typeof obj.linkId !== 'number' || !Number.isFinite(obj.linkId)) continue;
      runs.push({
        kind: 'link',
        text,
        linkId: Math.trunc(obj.linkId),
        ...(obj.button === true ? { button: true } : {}),
      });
    } else if (obj.kind === 'text') {
      runs.push({
        kind: 'text',
        text,
        ...(obj.bold === true ? { bold: true } : {}),
        ...(obj.italic === true ? { italic: true } : {}),
        ...(obj.code === true ? { code: true } : {}),
      });
    }
  }
  return runs;
}

function parseCardItem(raw: unknown): CardItem | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const title = parseRuns(obj.title, 24);
  const body = parseRuns(obj.body, 40);
  const action = parseLinkRef(obj.action) ?? undefined;
  if (title.length === 0 && body.length === 0 && !action) return null;
  return {
    ...(title.length > 0 ? { title } : {}),
    ...(body.length > 0 ? { body } : {}),
    ...(action ? { action } : {}),
  };
}

function parseBlocks(raw: unknown): Block[] {
  if (!Array.isArray(raw)) return [];
  const blocks: Block[] = [];
  for (const item of raw.slice(0, MAX_STORED_BLOCKS)) {
    const obj = asRecord(item);
    if (!obj || typeof obj.type !== 'string') continue;
    switch (obj.type) {
      case 'nav': {
        const brand = readText(obj.brand, 200);
        const brandLink = parseLinkRef(obj.brandLink) ?? undefined;
        const links = parseLinkRefs(obj.links);
        blocks.push({
          type: 'nav',
          brand,
          ...(brandLink ? { brandLink } : {}),
          links,
        });
        break;
      }
      case 'heading': {
        const level = obj.level === 1 || obj.level === 2 ? obj.level : 3;
        const runs = parseRuns(obj.runs);
        if (runs.length > 0) blocks.push({ type: 'heading', level, runs });
        break;
      }
      case 'paragraph': {
        const runs = parseRuns(obj.runs);
        if (runs.length > 0) {
          blocks.push({ type: 'paragraph', runs, ...(obj.lead === true ? { lead: true } : {}) });
        }
        break;
      }
      case 'list': {
        if (!Array.isArray(obj.items)) break;
        const items = obj.items
          .slice(0, 60)
          .map((entry) => parseRuns(entry, 40))
          .filter((entry) => entry.length > 0);
        if (items.length > 0) {
          blocks.push({ type: 'list', items, ...(obj.ordered === true ? { ordered: true } : {}) });
        }
        break;
      }
      case 'cards': {
        if (!Array.isArray(obj.items)) break;
        const items = obj.items
          .slice(0, 12)
          .map(parseCardItem)
          .filter((entry): entry is CardItem => Boolean(entry));
        if (items.length > 0) blocks.push({ type: 'cards', items });
        break;
      }
      case 'image': {
        const alt = readText(obj.alt, 300);
        const caption = readText(obj.caption, 300);
        if (!alt && !caption) break;
        blocks.push({
          type: 'image',
          alt,
          shape: obj.shape === 'small' ? 'small' : 'wide',
          ...(caption ? { caption } : {}),
        });
        break;
      }
      case 'code': {
        const text = readText(obj.text, 6000);
        if (text.trim()) blocks.push({ type: 'code', text });
        break;
      }
      case 'quote':
      case 'actions':
      case 'footer': {
        const runs = parseRuns(obj.runs);
        if (runs.length > 0) blocks.push({ type: obj.type, runs });
        break;
      }
      case 'form': {
        const placeholder = readText(obj.placeholder, 160);
        const button = readText(obj.button, 80);
        if (placeholder || button) blocks.push({ type: 'form', placeholder, button });
        break;
      }
      case 'table': {
        if (!Array.isArray(obj.rows)) break;
        const rows = obj.rows
          .slice(0, 24)
          .map((row) => parseRuns(row, 24))
          .filter((row) => row.length > 0);
        if (rows.length > 0) blocks.push({ type: 'table', rows });
        break;
      }
      case 'links': {
        const title = readText(obj.title, 200);
        const links = parseLinkRefs(obj.links, 64);
        blocks.push({ type: 'links', title, links });
        break;
      }
      case 'divider':
        blocks.push({ type: 'divider' });
        break;
      case 'note': {
        const text = readText(obj.text, 500);
        if (text) blocks.push({ type: 'note', text });
        break;
      }
      default:
        break;
    }
  }
  return blocks;
}

function parseCard(raw: unknown): MappedPage | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (typeof obj.id !== 'string' || !obj.id.trim()) return null;
  if (typeof obj.url !== 'string') return null;
  const normalized = normalizeInputUrl(obj.url);
  if (!normalized) return null;
  const url = canonicalUrlKey(normalized);
  if (typeof obj.title !== 'string') return null;
  const title = obj.title.slice(0, 500);
  if (obj.parentId !== null && typeof obj.parentId !== 'string') return null;
  if (
    obj.parentLinkId !== null &&
    (typeof obj.parentLinkId !== 'number' || !Number.isFinite(obj.parentLinkId))
  ) {
    return null;
  }
  if (typeof obj.col !== 'number' || !Number.isFinite(obj.col) || obj.col < 0) return null;
  if (typeof obj.order !== 'number' || !Number.isFinite(obj.order) || obj.order < 0) return null;
  if (obj.status !== 'ok' && obj.status !== 'error') return null;
  if (!Array.isArray(obj.links)) return null;
  if (obj.links.length > MAX_RESTORED_LINKS) return null;
  const links: PageLink[] = [];
  for (const linkRaw of obj.links) {
    const link = parseLink(linkRaw);
    if (!link) return null;
    links.push(link);
  }
  if (typeof obj.viaExternal !== 'boolean') return null;
  if (obj.fetchedAt != null && typeof obj.fetchedAt !== 'string') return null;

  const id = obj.id.slice(0, 200);
  const parentId = obj.parentId as string | null;
  const parentLinkId = obj.parentLinkId as number | null;
  const fetchedAt =
    typeof obj.fetchedAt === 'string' && !Number.isNaN(new Date(obj.fetchedAt).getTime())
      ? obj.fetchedAt
      : new Date().toISOString();
  const col = Math.trunc(obj.col);
  const order = Math.trunc(obj.order);
  const viaExternal = obj.viaExternal;
  const status = obj.status;
  const requestedKey =
    typeof obj.requestedUrl === 'string' && obj.requestedUrl.trim()
      ? canonicalUrlKey(normalizeInputUrl(obj.requestedUrl) ?? obj.requestedUrl)
      : url;
  const aliasKeys: string[] = [url, requestedKey];
  if (Array.isArray(obj.aliases)) {
    for (const rawAlias of obj.aliases) {
      if (typeof rawAlias !== 'string' || !rawAlias.trim()) continue;
      const normalized = normalizeInputUrl(rawAlias);
      if (normalized) aliasKeys.push(canonicalUrlKey(normalized));
    }
  }
  const aliases = Array.from(new Set(aliasKeys.filter(Boolean)));

  if (status === 'ok') {
    const counts = readCounts(obj.counts, links);
    const empty = obj.empty === true;
    const siteName = readText(obj.siteName, 200);
    const description = readText(obj.description, 500);
    const storedBlocks = parseBlocks(obj.blocks);
    const storedHtml =
      typeof obj.renderHtml === 'string' &&
      obj.renderHtml.trim().length > 0 &&
      obj.renderHtml.length <= MAX_STORED_HTML_CHARS
        ? obj.renderHtml
        : '';
    const host = hostOf(url);
    let path = '/';
    try {
      const parsed = new URL(url);
      path = `${parsed.pathname || '/'}${parsed.search}`;
    } catch {
      path = '/';
    }
    const data: PageData = {
      url,
      requestedUrl: url,
      title,
      siteName,
      description,
      host,
      path,
      links,
      blocks: storedBlocks,
      counts,
      fetchedAt,
      renderHtml: storedHtml,
      ...(obj.needsScripts === true ? { needsScripts: true } : {}),
      ...(typeof obj.frameBlocked === 'boolean' ? { frameBlocked: obj.frameBlocked } : {}),
    };
    if (!data.renderHtml && !empty && data.blocks.length > 0) {
      data.renderHtml = renderBlocksToHtml(data);
    }
    return {
      id,
      requestedUrl: requestedKey,
      url,
      aliases,
      parentId,
      parentLinkId,
      viaExternal,
      col,
      order,
      status: 'ok',
      data,
      fetchedAt,
      restored: true,
      ...(typeof obj.callsUsed === 'number' && Number.isFinite(obj.callsUsed) && obj.callsUsed >= 0
        ? { callsUsed: Math.floor(obj.callsUsed) }
        : {}),
    };
  }

  const error = parseError(obj.error) ?? {
    code: 'http_error' as ApiErrorCode,
    message: 'Webmapper could not read this page.',
  };
  return {
    id,
    requestedUrl: requestedKey,
    url,
    aliases,
    parentId,
    parentLinkId,
    viaExternal,
    col,
    order,
    status: 'error',
    error,
    fetchedAt,
    restored: true,
    ...(typeof obj.callsUsed === 'number' && Number.isFinite(obj.callsUsed) && obj.callsUsed >= 0
      ? { callsUsed: Math.floor(obj.callsUsed) }
      : {}),
  };
}

function parseStoredExclusions(raw: unknown): ExclusionRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: ExclusionRule[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 80)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const kind = obj.kind === 'site' || obj.kind === 'pattern' ? obj.kind : null;
    const value = typeof obj.value === 'string' ? obj.value.trim() : '';
    if (!kind || !value) continue;
    const key = `${kind}:${value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(makeExclusionRule(kind, value.slice(0, 240)));
  }
  return rules;
}

function restoreStoredMap(raw: unknown): RestoredMap | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== SAVED_VERSION) return null;
  if (!Array.isArray(obj.cards) || obj.cards.length === 0) return null;
  const slice = obj.cards.slice(0, MAX_RESTORED_CARDS);
  const pages: MappedPage[] = [];
  const ids = new Set<string>();
  for (const cardRaw of slice) {
    const page = parseCard(cardRaw);
    if (!page) return null;
    if (ids.has(page.id)) return null;
    ids.add(page.id);
    pages.push(page);
  }
  for (const page of pages) {
    if (page.parentId != null && (!ids.has(page.parentId) || page.parentId === page.id)) {
      return null;
    }
    if (page.parentId == null && page.parentLinkId != null) {
      page.parentLinkId = null;
    }
  }
  pages.sort((a, b) => a.order - b.order);
  const root = pages.find((page) => page.parentId === null) ?? pages[0];
  const rootUrl =
    typeof obj.rootUrl === 'string' && obj.rootUrl
      ? canonicalUrlKey(obj.rootUrl)
      : root.url;
  const rootUrls: string[] = [];
  if (Array.isArray(obj.rootUrls)) {
    for (const rawRoot of obj.rootUrls.slice(0, 100)) {
      if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
      const normalizedRoot = normalizeInputUrl(rawRoot);
      if (!normalizedRoot) continue;
      const key = canonicalUrlKey(normalizedRoot);
      if (!rootUrls.includes(key)) rootUrls.push(key);
    }
  }
  const savedTarget = readCount(obj.pageTarget, 0);
  const siteCounts = new Map<string, number>();
  for (const page of pages) {
    const site = siteDomain(page.url);
    siteCounts.set(site, (siteCounts.get(site) ?? 0) + 1);
  }
  const largestSite = Math.max(0, ...siteCounts.values());
  const fallbackTarget = Math.max(
    DEFAULT_PAGE_TARGET,
    Math.ceil(largestSite / PAGE_TARGET_STEP) * PAGE_TARGET_STEP,
  );
  const pageTarget =
    obj.pageTarget === null
      ? UNLIMITED_PAGE_TARGET
      : Math.max(largestSite, savedTarget > 0 ? savedTarget : fallbackTarget);
  const exclusions = parseStoredExclusions(obj.exclusions);
  const cardDisplay = normalizeCardDisplay(obj.cardDisplay);
  const crawlScope = normalizeCrawlScope(obj.crawlScope);
  return {
    pages,
    rootUrl,
    ...(rootUrls.length > 1 ? { rootUrls } : {}),
    pageTarget,
    exclusions,
    cardDisplay,
    crawlScope,
  };
}

function parseSavedMapPayload(raw: string): RestoredMap | null {
  try {
    return restoreStoredMap(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function readSavedMap(): RestoredMap | null {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(SAVED_MAP_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const restored = restoreStoredMap(parsed);
    if (!restored) {
      try {
        window.localStorage.removeItem(SAVED_MAP_KEY);
      } catch {
        // Ignore storage failures.
      }
    }
    return restored;
  } catch {
    try {
      window.localStorage.removeItem(SAVED_MAP_KEY);
    } catch {
      // Ignore storage failures.
    }
    return null;
  }
}

/** Saved page data for Offline mode. Returns null when the page is not in browser storage. */
export function findSavedPageData(url: string): PageData | null {
  const restored = readSavedMap();
  if (!restored) return null;
  const normalized = normalizeInputUrl(url) ?? url;
  const key = canonicalUrlKey(normalized);
  const page = restored.pages.find(
    (candidate) =>
      candidate.status === 'ok' &&
      Boolean(candidate.data) &&
      (candidate.aliases.includes(key) || canonicalUrlKey(candidate.url) === key),
  );
  return page?.data ?? null;
}

function parseStoredScrapes(raw: string): StoredScrape[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const list: StoredScrape[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.id !== 'string' || typeof obj.name !== 'string') continue;
      if (typeof obj.payload !== 'string' || !obj.payload) continue;
      list.push({
        id: obj.id.slice(0, 80),
        name: obj.name.slice(0, 120),
        savedAt:
          typeof obj.savedAt === 'string' && !Number.isNaN(new Date(obj.savedAt).getTime())
            ? obj.savedAt
            : new Date().toISOString(),
        sites: readCount(obj.sites, 0),
        pages: readCount(obj.pages, 0),
        payload: obj.payload,
      });
    }
    return list;
  } catch {
    return [];
  }
}

function readStoredScrapes(): StoredScrape[] {
  try {
    const raw = window.localStorage.getItem(SAVED_SCRAPES_KEY);
    if (!raw) return [];
    return parseStoredScrapes(raw);
  } catch {
    return [];
  }
}

function writeStoredScrapes(list: StoredScrape[]): boolean {
  try {
    window.localStorage.setItem(SAVED_SCRAPES_KEY, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

function newScrapeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `scrape-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// App and MapBar ask for the saved list on renders. The stored payloads can be
// large, so parse them only when the stored text actually changes.
let scrapeSummaryRaw: string | null | undefined;
let scrapeSummaryCache: SavedScrapeSummary[] = [];

export function listSavedScrapes(): SavedScrapeSummary[] {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(SAVED_SCRAPES_KEY);
  } catch {
    return [];
  }
  if (raw === scrapeSummaryRaw) return scrapeSummaryCache;
  scrapeSummaryRaw = raw;
  scrapeSummaryCache = raw
    ? parseStoredScrapes(raw)
        .map((item) => ({
          id: item.id,
          name: item.name,
          savedAt: item.savedAt,
          sites: item.sites,
          pages: item.pages,
        }))
        .sort((a, b) => b.savedAt.localeCompare(a.savedAt) || a.name.localeCompare(b.name))
    : [];
  return scrapeSummaryCache;
}

export function saveNamedScrape(
  rawName: string,
  pages: MappedPage[],
  pageTarget: number,
  meta?: MapSaveMeta,
): SaveScrapeResult {
  const name = rawName.trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!name) return { ok: false, error: 'Give this scrape a name first.' };
  if (pages.length === 0) return { ok: false, error: 'Map a page before saving a scrape.' };
  const list = readStoredScrapes();
  const existing = list.find((item) => item.name.toLowerCase() === name.toLowerCase());
  const makeRecord = (payload: string): StoredScrape => ({
    id: existing?.id ?? newScrapeId(),
    name,
    savedAt: new Date().toISOString(),
    sites: new Set(pages.map((page) => siteDomain(page.url))).size,
    pages: pages.length,
    payload,
  });
  let record = makeRecord(
    serializeMap(pages, pageTarget, meta, { htmlBudget: 900_000 }),
  );
  let next = [record, ...list.filter((item) => item.id !== record.id)].slice(0, 40);
  if (!writeStoredScrapes(next)) {
    record = makeRecord(serializeMap(pages, pageTarget, meta, { htmlBudget: 0 }));
    next = [record, ...list.filter((item) => item.id !== record.id)].slice(0, 40);
    if (!writeStoredScrapes(next)) {
      return {
        ok: false,
        error: 'Browser storage is full. Delete an older scrape or save a smaller map.',
      };
    }
  }
  return { ok: true, id: record.id, overwritten: Boolean(existing) };
}

export function readNamedScrape(id: string): RestoredMap | null {
  const item = readStoredScrapes().find((candidate) => candidate.id === id);
  if (!item) return null;
  return parseSavedMapPayload(item.payload);
}

export function savedScrapeCode(id: string): string | null {
  const item = readStoredScrapes().find((candidate) => candidate.id === id);
  if (!item) return null;
  return encodeScrapeCode(item.payload);
}

export function deleteNamedScrape(id: string): boolean {
  const list = readStoredScrapes();
  if (!list.some((item) => item.id === id)) return false;
  return writeStoredScrapes(list.filter((item) => item.id !== id));
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(text: string): Uint8Array {
  let base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) base64 += '=';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeScrapeCode(payload: string): string {
  return `${SCRAPE_CODE_PREFIX}${bytesToBase64Url(new TextEncoder().encode(payload))}`;
}

export function decodeScrapeCode(raw: string): RestoredMap | null {
  let text = raw.trim();
  if (!text) return null;
  if (text.startsWith(SCRAPE_CODE_PREFIX)) text = text.slice(SCRAPE_CODE_PREFIX.length);
  try {
    const bytes = base64UrlToBytes(text);
    const payload = new TextDecoder().decode(bytes);
    return parseSavedMapPayload(payload);
  } catch {
    return null;
  }
}
