import type {
  Block,
  MappedPage,
  PageData,
  PageLink,
  PagePosition,
} from '../../shared/types';
import {
  CHROME_HEIGHT,
  COLUMN_WIDTH,
  PAGE_WIDTH,
  RAIL_WIDTH,
  ROW_GAP,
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

function blockEstimate(block: Block): number {
  switch (block.type) {
    case 'nav':
      return 58;
    case 'heading':
      return block.level === 1 ? 72 : block.level === 2 ? 46 : 34;
    case 'paragraph':
      return block.lead ? 88 : 66;
    case 'list':
      return 42 + block.items.length * 30;
    case 'cards':
      return 26 + Math.ceil(block.items.length / 2) * 148;
    case 'image':
      return block.shape === 'wide' ? 236 : 148;
    case 'code':
      return Math.min(170, 50 + block.text.split('\n').length * 18);
    case 'quote':
      return 72;
    case 'actions':
      return 56;
    case 'form':
      return 56;
    case 'table':
      return 28 + block.rows.length * 32;
    case 'links':
      return 24 + Math.ceil(block.links.length / 3) * 29 + (block.title ? 20 : 0);
    case 'footer':
      return 82;
    case 'divider':
      return 24;
    case 'note':
      return 42;
    default:
      return 48;
  }
}

export function minPanelHeight(data: PageData): number {
  let internal = 0;
  let external = 0;
  for (const link of data.links) {
    if (link.external) external += 1;
    else internal += 1;
  }
  return Math.max(280, CHROME_HEIGHT + 56 + Math.max(internal, external) * 28);
}

export function estimatePageHeight(page: MappedPage): number {
  if (page.status !== 'ok' || !page.data) return 300;
  let body = 64;
  for (const block of page.data.blocks) body += blockEstimate(block);
  return Math.max(minPanelHeight(page.data), CHROME_HEIGHT + body);
}

export function layoutPages(
  pages: MappedPage[],
  heights: Record<string, number>,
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
      const measured = heights[page.id];
      const height = Math.max(
        200,
        Math.round(typeof measured === 'number' && measured > 0 ? measured : estimatePageHeight(page)),
      );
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

export function railTags(data: PageData, height: number): { internal: RailTag[]; external: RailTag[] } {
  const internalLinks = data.links.filter((link) => !link.external);
  const externalLinks = data.links.filter((link) => link.external);
  const top = CHROME_HEIGHT + 26;
  const bottom = Math.max(top + 1, height - 26);

  const build = (list: PageLink[]): RailTag[] =>
    list.map((link, index) => ({
      link,
      index,
      centerY: top + ((index + 0.5) / list.length) * (bottom - top),
    }));

  return { internal: build(internalLinks), external: build(externalLinks) };
}

export function pageBounds(position: PagePosition): Bounds {
  return {
    x: position.x - RAIL_WIDTH,
    y: position.y,
    width: PAGE_WIDTH + RAIL_WIDTH * 2,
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
