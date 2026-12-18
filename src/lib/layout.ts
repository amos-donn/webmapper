import type {
  MappedPage,
  PageData,
  PageLink,
  PagePosition,
} from '../../shared/types';
import { pageHasNoText } from './pageText';
import { siteGroups } from './sites';
import {
  CLUSTER_GAP,
  CARD_HEIGHT,
  CARD_LARGE_HEIGHT,
  CARD_LARGE_WIDTH,
  CARD_WIDTH,
  COMPACT_CARD_HEIGHT,
  MAX_VISIBLE_TAGS,
  RAIL_BOTTOM,
  RAIL_GAP,
  RAIL_TOP,
  RAIL_WIDTH,
  ROW_GAP,
  TAG_GAP,
  TAG_HEIGHT,
  TAG_MAX_WIDTH,
  TAG_WIDTH,
} from '../../shared/types';

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PageBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PageBoxMap = Readonly<Record<number, ReadonlyArray<PageBox>>>;

export interface RailTag {
  link: PageLink;
  index: number;
  centerY: number;
  /** Reading-order number shared with the badge on the page. */
  number: number;
  /** Position of this link inside a shared page row (0 for a single link). */
  tieIndex: number;
  tieCount: number;
}


export interface RailLayout {
  internal: RailTag[];
  external: RailTag[];
  internalTotal: number;
  externalTotal: number;
  internalHidden: number;
  externalHidden: number;
  internalToggleY: number | null;
  externalToggleY: number | null;
  internalRows: number;
  externalRows: number;
}

function countSides(data: PageData): { internal: number; external: number } {
  let internal = 0;
  let external = 0;
  for (const link of data.links) {
    if (link.external) external += 1;
    else internal += 1;
  }
  return { internal, external };
}

function toggleIsShown(side: 'internal' | 'external', internalTotal: number, externalTotal: number, expanded: boolean): boolean {
  if (side === 'internal') return internalTotal > MAX_VISIBLE_TAGS;
  if (externalTotal <= MAX_VISIBLE_TAGS) return false;
  if (expanded && internalTotal > MAX_VISIBLE_TAGS) return false;
  return true;
}

function rowCounts(data: PageData, expanded: boolean) {
  const { internal, external } = countSides(data);
  const internalToggle = toggleIsShown('internal', internal, external, expanded);
  const externalToggle = toggleIsShown('external', internal, external, expanded);
  const internalTags = expanded ? internal : Math.min(internal, MAX_VISIBLE_TAGS);
  const externalTags = expanded ? external : Math.min(external, MAX_VISIBLE_TAGS);
  return {
    internal,
    external,
    internalToggle,
    externalToggle,
    internalRows: internalTags + (internalToggle ? 1 : 0),
    externalRows: externalTags + (externalToggle ? 1 : 0),
  };
}

/** Height of a page card. It grows only when the tag rails need more rows. */
export function cardHeightForData(
  data: PageData,
  expanded: boolean,
  enlarged = false,
): number {
  const rows = rowCounts(data, expanded);
  const maxRows = Math.max(rows.internalRows, rows.externalRows);
  const base = enlarged ? CARD_LARGE_HEIGHT : CARD_HEIGHT;
  if (maxRows === 0) return base;
  return Math.max(
    base,
    RAIL_TOP + maxRows * TAG_HEIGHT + (maxRows - 1) * TAG_GAP + RAIL_BOTTOM,
  );
}

export function cardHeightFor(page: MappedPage, expanded = false, enlarged = false): number {
  if (page.status !== 'ok' || !page.data) return COMPACT_CARD_HEIGHT;
  if (pageHasNoText(page.data)) return COMPACT_CARD_HEIGHT;
  return cardHeightForData(page.data, expanded, enlarged);
}

function primaryBox(boxes: PageBoxMap | undefined, linkId: number): PageBox | null {
  const list = boxes?.[linkId];
  return list && list.length > 0 ? list[0] : null;
}

function visibleTagsForSide(
  list: PageLink[],
  expanded: boolean,
  mappedIds?: ReadonlySet<number>,
): PageLink[] {
  if (expanded || list.length <= MAX_VISIBLE_TAGS) return list;

  // Keep mapped links visible when the rail is collapsed, so a connector never
  // loses its tag. Unmapped links fill the remaining rows in reading order.
  const chosen = new Set<number>();
  if (mappedIds) {
    for (const link of list) {
      if (mappedIds.has(link.id)) chosen.add(link.id);
    }
  }
  const ordered = [...list].sort((a, b) => a.number - b.number || a.id - b.id);
  for (const link of ordered) {
    if (chosen.size >= MAX_VISIBLE_TAGS) break;
    chosen.add(link.id);
  }
  return list.filter((link) => chosen.has(link.id)).slice(0, MAX_VISIBLE_TAGS);
}

interface OrderedLink {
  link: PageLink;
  tieIndex: number;
  tieCount: number;
}

interface PositionedEntry {
  link: PageLink;
  order: number;
  box: PageBox | null;
}

function comparePositionedEntries(a: PositionedEntry, b: PositionedEntry): number {
  if (a.box && b.box) {
    const dy = a.box.y - b.box.y;
    if (Math.abs(dy) > 0.75) return dy;
    const dx = a.box.x - b.box.x;
    if (Math.abs(dx) > 0.01) return dx;
    return a.order - b.order;
  }
  if (a.box) return -1;
  if (b.box) return 1;
  return a.order - b.order;
}

/**
 * Reading-order number for every link: top to bottom, then left to right,
 * internal and external links together. This map is dispatched once into the
 * stored link numbers; badges, rails, arrows and the inspector only read that
 * stored number afterwards.
 */
export function computeLinkNumbers(data: PageData, boxes?: PageBoxMap): Map<number, number> {
  const entries: PositionedEntry[] = data.links.map((link, order) => ({
    link,
    order,
    box: primaryBox(boxes, link.id),
  }));
  entries.sort(comparePositionedEntries);
  const numbers = new Map<number, number>();
  entries.forEach((entry, index) => numbers.set(entry.link.id, index + 1));
  return numbers;
}

let measureContext: CanvasRenderingContext2D | null | undefined;
const tagWidthCache = new Map<string, number>();
const TAG_FONT = '540 11px "Inter Variable", Inter, ui-sans-serif, system-ui, sans-serif';
// padding 12 + border 2 + number 14 + gaps 10 + state icon 10
const TAG_FIXED_WIDTH = 48;
const TAG_TEXT_SLACK = 2;

function textWidth(label: string): number {
  const cached = tagWidthCache.get(label);
  if (cached != null) return cached;
  if (measureContext === undefined) {
    measureContext =
      typeof document !== 'undefined'
        ? document.createElement('canvas').getContext('2d')
        : null;
  }
  let width: number;
  if (measureContext) {
    measureContext.font = TAG_FONT;
    width = measureContext.measureText(label).width;
  } else {
    width = label.length * 6;
  }
  tagWidthCache.set(label, width);
  return width;
}

/** Tag width for a page: wide enough for the longest full link name, capped at 300 px. */
export function tagWidthForData(data: PageData): number {
  let longest = 0;
  for (const link of data.links) {
    longest = Math.max(longest, textWidth(link.label));
  }
  const needed = Math.ceil(longest) + TAG_FIXED_WIDTH + TAG_TEXT_SLACK;
  return Math.min(TAG_MAX_WIDTH, Math.max(TAG_WIDTH, needed));
}

export function railWidthForData(data: PageData): number {
  return tagWidthForData(data) + RAIL_GAP;
}
/**
 * Sort links top-to-bottom by the measured page position of their primary
 * box. Links on the same row keep a stable left-to-right order and receive a
 * small marker offset inside the row height so their arrival lines never sit
 * on top of each other.
 */
function sortLinksByPagePosition(
  list: PageLink[],
  boxes: PageBoxMap | undefined,
): OrderedLink[] {
  const entries: PositionedEntry[] = list.map((link, order) => ({
    link,
    order,
    box: primaryBox(boxes, link.id),
  }));
  entries.sort(comparePositionedEntries);

  const ties = new Map<number, { index: number; count: number }>();
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index];
    if (!entry.box) {
      ties.set(entry.link.id, { index: 0, count: 1 });
      index += 1;
      continue;
    }
    let end = index + 1;
    while (
      end < entries.length &&
      entries[end].box &&
      Math.abs((entries[end].box as PageBox).y - entry.box.y) <= 0.75
    ) {
      end += 1;
    }
    const count = end - index;
    for (let k = 0; k < count; k += 1) {
      ties.set(entries[index + k].link.id, { index: k, count });
    }
    index = end;
  }

  return entries.map((entry) => {
    const tie = ties.get(entry.link.id) ?? { index: 0, count: 1 };
    return { link: entry.link, tieIndex: tie.index, tieCount: tie.count };
  });
}

/**
 * Tag rail geometry for one card. Collapsed rails show at most eight tags per
 * side plus a "+N more" row. Expanded rails show every tag plus "Show fewer".
 */
export function railLayout(
  data: PageData,
  expanded: boolean,
  mappedIds?: ReadonlySet<number>,
  boxes?: PageBoxMap,
): RailLayout {
  const rows = rowCounts(data, expanded);
  const internalLinks = data.links.filter((link) => !link.external);
  const externalLinks = data.links.filter((link) => link.external);
  const internalVisible = visibleTagsForSide(internalLinks, expanded, mappedIds);
  const externalVisible = visibleTagsForSide(externalLinks, expanded, mappedIds);

  const build = (list: PageLink[]): RailTag[] =>
    sortLinksByPagePosition(list, boxes).map(({ link, tieIndex, tieCount }, index) => ({
      link,
      index,
      centerY: RAIL_TOP + index * (TAG_HEIGHT + TAG_GAP) + TAG_HEIGHT / 2,
      number: link.number,
      tieIndex,
      tieCount,
    }));

  const toggleY = (tagCount: number): number =>
    RAIL_TOP + tagCount * (TAG_HEIGHT + TAG_GAP) + TAG_HEIGHT / 2;

  const internal = build(internalVisible);
  const external = build(externalVisible);

  return {
    internal,
    external,
    internalTotal: rows.internal,
    externalTotal: rows.external,
    internalHidden: rows.internal - internal.length,
    externalHidden: rows.external - external.length,
    internalToggleY: rows.internalToggle ? toggleY(internal.length) : null,
    externalToggleY: rows.externalToggle ? toggleY(external.length) : null,
    internalRows: rows.internalRows,
    externalRows: rows.externalRows,
  };
}

/** Cards per depth row for a window width (Pass 11 breakpoints). */
export function cardsPerRowForWidth(width: number): number {
  if (width >= 1200) return 4;
  if (width >= 900) return 3;
  if (width >= 625) return 2;
  return 1;
}

/** Width of the canvas: the window minus the 312 px inspector on desktop. */
function canvasWidthForWindow(width: number): number {
  return width > 700 ? width - 312 : width;
}

/**
 * Depth rows that wrap. A depth band holds at most 4 cards per row on wide
 * windows, 3 at 900-1199, 2 at 625-899 and 1 below 625. Cards past that wrap
 * into the next row of the same depth. The gap between adjacent cards is the
 * sum of their shown rail extents plus a 48 px gutter, so rail tags never
 * enter another card's page area.
 */


/**
 * Cheap structural key for layoutPages. Link number updates and other data
 * changes that do not alter the card grid keep the same key, so positions are
 * not recomputed for every measured page.
 */
export function layoutSignature(
  pages: MappedPage[],
  expandedIds?: ReadonlySet<string>,
  enlargedIds?: ReadonlySet<string>,
  viewportWidth = 1440,
): string {
  const parts: string[] = [String(viewportWidth)];
  if (expandedIds && expandedIds.size > 0) parts.push(`e:${[...expandedIds].sort().join(',')}`);
  if (enlargedIds && enlargedIds.size > 0) parts.push(`l:${[...enlargedIds].sort().join(',')}`);
  for (const page of pages) {
    let shape: string = page.status;
    if (page.status === 'ok' && page.data) {
      const data = page.data;
      let longest = 0;
      for (const link of data.links) longest = Math.max(longest, link.label.length);
      shape = `${data.counts.internal}/${data.counts.external}/${data.counts.total}/${longest}/${pageHasNoText(data) ? 1 : 0}`;
    }
    parts.push(
      `${page.id}\u0001${page.order}\u0001${page.url}\u0001${page.parentId ?? ''}\u0001${page.status}\u0001${shape}`,
    );
  }
  return parts.join('\u0002');
}

export function layoutPages(
  pages: MappedPage[],
  expandedIds?: ReadonlySet<string>,
  enlargedIds?: ReadonlySet<string>,
  viewportWidth = 1440,
): Map<string, PagePosition> {
  const positions = new Map<string, PagePosition>();
  const maxPerRow = cardsPerRowForWidth(viewportWidth);
  const canvasWidth = canvasWidthForWindow(viewportWidth);
  const RAIL_GUTTER = 48;
  const groups = siteGroups(pages);
  let clusterRight = 0;
  let globalRowIndex = 0;

  groups.forEach((group, groupIndex) => {
    const ordered = [...group.pages].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    const byId = new Map(ordered.map((page) => [page.id, page]));
    const depthCache = new Map<string, number>();
    const depthOf = (page: MappedPage, trail: Set<string>): number => {
      const cached = depthCache.get(page.id);
      if (cached != null) return cached;
      if (!page.parentId || trail.has(page.id)) {
        depthCache.set(page.id, 0);
        return 0;
      }
      const parent = byId.get(page.parentId);
      let depth = 0;
      if (parent) {
        trail.add(page.id);
        depth = depthOf(parent, trail) + 1;
        trail.delete(page.id);
      } else {
        depth = 0;
      }
      depthCache.set(page.id, depth);
      return depth;
    };

    const bands = new Map<number, MappedPage[]>();
    for (const page of ordered) {
      const depth = depthOf(page, new Set());
      const list = bands.get(depth);
      if (list) list.push(page);
      else bands.set(depth, [page]);
    }

    const localPositions = new Map<string, PagePosition>();
    let rowIndex = globalRowIndex;
    let rowY = 0;
    for (const depth of [...bands.keys()].sort((a, b) => a - b)) {
      const band = bands.get(depth);
      if (!band) continue;
      for (let start = 0; start < band.length; start += maxPerRow) {
        const chunk = band.slice(start, start + maxPerRow);
        const infos = chunk.map((page) => {
          const enlarged = Boolean(enlargedIds?.has(page.id));
          const width = enlarged ? CARD_LARGE_WIDTH : CARD_WIDTH;
          const height = cardHeightFor(page, Boolean(expandedIds?.has(page.id)), enlarged);
          const railWidth =
            page.status === 'ok' && page.data ? railWidthForData(page.data) : RAIL_WIDTH;
          const railsShown =
            page.status === 'ok' &&
            Boolean(page.data) &&
            canvasWidth >= width + railWidth * 2 + 20;
          return {
            page,
            enlarged,
            width,
            height,
            railWidth,
            railExtent: railsShown ? railWidth : 0,
          };
        });
        let x = 0;
        let prevRight = 0;
        let rowHeight = 0;
        infos.forEach((info, column) => {
          if (column > 0) x = prevRight + RAIL_GUTTER + info.railExtent;
          localPositions.set(info.page.id, {
            id: info.page.id,
            x,
            y: rowY,
            width: info.width,
            height: info.height,
            railWidth: info.railWidth,
            railExtent: info.railExtent,
            col: depth,
            row: rowIndex,
            column,
          });
          prevRight = x + info.width + info.railExtent;
          rowHeight = Math.max(rowHeight, info.height);
        });
        rowIndex += 1;
        rowY += (rowHeight || CARD_HEIGHT) + ROW_GAP;
      }
    }
    globalRowIndex = rowIndex;

    const localBounds = boundsOfPositions(localPositions.values());
    const offsetX =
      groupIndex === 0 || !localBounds
        ? groupIndex === 0
          ? 0
          : clusterRight + CLUSTER_GAP
        : clusterRight + CLUSTER_GAP - localBounds.x;
    for (const [id, pos] of localPositions) {
      positions.set(id, offsetX === 0 ? pos : { ...pos, x: pos.x + offsetX });
    }
    if (localBounds) {
      clusterRight = offsetX + localBounds.x + localBounds.width;
    }
  });

  return positions;
}

export function mappedLinkIds(data: PageData, mapped: ReadonlyMap<string, unknown>): Set<number> {
  const ids = new Set<number>();
  for (const link of data.links) {
    if (mapped.has(link.url)) ids.add(link.id);
  }
  return ids;
}

export function pageBounds(position: PagePosition): Bounds {
  const railWidth = position.railWidth || RAIL_WIDTH;
  return {
    x: position.x - railWidth,
    y: position.y,
    width: position.width + railWidth * 2,
    height: position.height,
  };
}

export function boundsOfPositions(positions: Iterable<PagePosition>): Bounds | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const position of positions) {
    const b = pageBounds(position);
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.width);
    maxY = Math.max(maxY, b.y + b.height);
  }

  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function unionBounds(a: Bounds, b: Bounds): Bounds {
  const minX = Math.min(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxX = Math.max(a.x + a.width, b.x + b.width);
  const maxY = Math.max(a.y + a.height, b.y + b.height);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

