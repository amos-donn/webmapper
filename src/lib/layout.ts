import type {
  MappedPage,
  PageData,
  PageLink,
  PagePosition,
} from '../../shared/types';
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  COLUMN_WIDTH,
  MAX_VISIBLE_TAGS,
  RAIL_BOTTOM,
  RAIL_TOP,
  RAIL_WIDTH,
  ROW_GAP,
  TAG_GAP,
  TAG_HEIGHT,
} from '../../shared/types';

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RailTag {
  link: PageLink;
  index: number;
  centerY: number;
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

/** Height of a page card. It is fixed unless the user expands the tag rails. */
export function cardHeightForData(data: PageData, expanded: boolean): number {
  const rows = rowCounts(data, expanded);
  const maxRows = Math.max(rows.internalRows, rows.externalRows);
  if (maxRows === 0) return CARD_HEIGHT;
  return Math.max(
    CARD_HEIGHT,
    RAIL_TOP + maxRows * TAG_HEIGHT + (maxRows - 1) * TAG_GAP + RAIL_BOTTOM,
  );
}

export function cardHeightFor(page: MappedPage, expanded = false): number {
  if (page.status !== 'ok' || !page.data) return CARD_HEIGHT;
  return cardHeightForData(page.data, expanded);
}

function visibleTagsForSide(
  list: PageLink[],
  expanded: boolean,
  mappedIds?: ReadonlySet<number>,
): PageLink[] {
  if (expanded || list.length <= MAX_VISIBLE_TAGS) return list;

  // Keep mapped links visible when the rail is collapsed, so a connector never
  // loses its tag. Unmapped links fill the remaining rows in page order.
  const chosen = new Set<number>();
  if (mappedIds) {
    for (const link of list) {
      if (mappedIds.has(link.id)) chosen.add(link.id);
    }
  }
  for (const link of list) {
    if (chosen.size >= MAX_VISIBLE_TAGS) break;
    chosen.add(link.id);
  }
  return list.filter((link) => chosen.has(link.id)).slice(0, MAX_VISIBLE_TAGS);
}

/**
 * Tag rail geometry for one card. Collapsed rails show at most eight tags per
 * side plus a "+N more" row. Expanded rails show every tag plus "Show fewer".
 */
export function railLayout(
  data: PageData,
  expanded: boolean,
  mappedIds?: ReadonlySet<number>,
): RailLayout {
  const rows = rowCounts(data, expanded);
  const internalLinks = data.links.filter((link) => !link.external);
  const externalLinks = data.links.filter((link) => link.external);
  const internalVisible = visibleTagsForSide(internalLinks, expanded, mappedIds);
  const externalVisible = visibleTagsForSide(externalLinks, expanded, mappedIds);

  const build = (list: PageLink[]): RailTag[] =>
    list.map((link, index) => ({
      link,
      index,
      centerY: RAIL_TOP + index * (TAG_HEIGHT + TAG_GAP) + TAG_HEIGHT / 2,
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

/**
 * Simple tree layout: columns by depth, children always to the right of their
 * parent, and cards in each column stacked with one even vertical gap. Card
 * heights are deterministic, so two cards can never overlap.
 */
export function layoutPages(
  pages: MappedPage[],
  expandedIds?: ReadonlySet<string>,
): Map<string, PagePosition> {
  const positions = new Map<string, PagePosition>();
  const columns = new Map<number, MappedPage[]>();

  const ordered = [...pages].sort((a, b) => a.order - b.order);
  for (const page of ordered) {
    const list = columns.get(page.col);
    if (list) list.push(page);
    else columns.set(page.col, [page]);
  }

  for (const [col, list] of columns) {
    let y = 0;
    for (const page of list) {
      const height = cardHeightFor(page, Boolean(expandedIds?.has(page.id)));
      positions.set(page.id, {
        id: page.id,
        x: col * COLUMN_WIDTH,
        y,
        height,
        col,
      });
      y += height + ROW_GAP;
    }
  }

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
  return {
    x: position.x - RAIL_WIDTH,
    y: position.y,
    width: CARD_WIDTH + RAIL_WIDTH * 2,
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

export function boundsIntersect(a: Bounds, b: Bounds): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}
