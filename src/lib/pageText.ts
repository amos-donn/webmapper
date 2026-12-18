import type { Block, InlineRun, PageData } from '../../shared/types';

/** Quiet note shown when the extracted page has almost no readable text. */
export const EMPTY_PAGE_NOTE = 'no text on this page';
/** A page with less extracted text than this is treated as empty. */
export const EMPTY_TEXT_MIN = 40;
const NO_CONTENT_PLACEHOLDER = 'This page has no readable content.';

function runsText(runs: InlineRun[] | undefined): string {
  if (!runs || runs.length === 0) return '';
  return runs.map((run) => run.text ?? '').join(' ');
}

function blockText(block: Block): string {
  switch (block.type) {
    case 'heading':
    case 'paragraph':
    case 'quote':
    case 'actions':
      return runsText(block.runs);
    case 'list':
      return block.items.map((item) => runsText(item)).join(' ');
    case 'cards':
      return block.items
        .map((item) => {
          const parts = [runsText(item.title), runsText(item.body)];
          if (item.action?.text) parts.push(item.action.text);
          return parts.join(' ');
        })
        .join(' ');
    case 'image':
      return [block.alt, block.caption].filter(Boolean).join(' ');
    case 'code':
      return block.text;
    case 'form':
      return [block.placeholder, block.button].filter(Boolean).join(' ');
    case 'table':
      return block.rows.map((row) => runsText(row)).join(' ');
    case 'note':
      return block.text === NO_CONTENT_PLACEHOLDER ? '' : block.text;
    case 'divider':
      return '';
    default:
      return '';
  }
}

const textCache = new WeakMap<PageData, string>();

/** Readable page text from the extracted blocks, without nav, footer or link lists. */
export function extractedPageText(data: PageData | undefined): string {
  if (!data) return '';
  const cached = textCache.get(data);
  if (cached !== undefined) return cached;
  const parts: string[] = [];
  for (const block of data.blocks ?? []) {
    if (block.type === 'nav' || block.type === 'footer' || block.type === 'links') continue;
    const text = blockText(block).replace(/\s+/g, ' ').trim();
    if (text) parts.push(text);
  }
  const text = parts.join(' ').replace(/\s+/g, ' ').trim();
  textCache.set(data, text);
  return text;
}

/** True when a fetched page has less than about 40 characters of readable text. */
export function pageHasNoText(data: PageData | undefined): boolean {
  if (!data) return false;
  return extractedPageText(data).length < EMPTY_TEXT_MIN;
}
