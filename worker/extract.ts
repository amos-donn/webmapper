import { HTMLElement, Node, NodeType, parse } from 'node-html-parser';
import type {
  Block,
  CardItem,
  InlineRun,
  LinkRef,
  LinkRun,
  PageData,
  PageLink,
  TextRun,
} from '../shared/types';
import { MAX_LINKS_PER_PAGE } from '../shared/types';
import { canonicalUrlKey } from '../shared/url';

const MAX_LINKS = MAX_LINKS_PER_PAGE;
const MAX_CONTENT_BLOCKS = 24;

const ELEMENT = NodeType.ELEMENT_NODE;
const TEXT = NodeType.TEXT_NODE;

const SKIP_ANCESTORS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'head',
  'canvas',
  'iframe',
  'object',
]);

const SKIP_TAGS = new Set([
  ...SKIP_ANCESTORS,
  'link',
  'meta',
  'title',
  'base',
  'source',
  'track',
  'map',
  'area',
  'input',
  'select',
  'textarea',
  'option',
  'optgroup',
  'dialog',
  'embed',
  'param',
  'wbr',
  'button',
]);

const INLINE_SEPARATOR_TAGS = new Set([
  'li',
  'ul',
  'ol',
  'dl',
  'dt',
  'dd',
  'td',
  'th',
  'tr',
  'table',
  'p',
  'div',
  'section',
  'article',
  'aside',
  'header',
  'footer',
  'nav',
  'figure',
  'figcaption',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

const INLINE_TAGS = new Set([
  'a',
  'span',
  'strong',
  'b',
  'em',
  'i',
  'code',
  'small',
  'mark',
  'time',
  'sup',
  'sub',
  'u',
  's',
  'del',
  'ins',
  'abbr',
  'cite',
  'q',
  'kbd',
  'samp',
  'var',
  'label',
  'font',
  'big',
  'tt',
  'strike',
]);

const CARD_TAGS = new Set(['div', 'article', 'li', 'section', 'a']);
const CARD_HINT =
  /(?:^|[\s_-])(cards?|grid|features?|products?|plans?|tiers?|posts?|articles?|resources?|tools?|collections?|gallery|tiles?|items?|recipes?|projects?|destinations?|list)(?:$|[\s_-])/i;
const GENERIC_LINK_TEXT =
  /^(here|link|click here|read more|learn more|more|view|details|open|go|see more|read|continue|view all|discover|explore|next|previous|→|›|»|\+)$/i;

interface InlineStyle {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

interface AnchorInfo {
  el: HTMLElement;
  url: URL;
  key: string;
  href: string;
  label: string;
  external: boolean;
}

interface ExtractContext {
  base: URL;
  pageKey: string;
  pageOrigin: string;
  finalUrl: string;
  host: string;
  siteName: string;
  rawByKey: Map<string, AnchorInfo>;
  linkIdByKey: Map<string, number>;
  links: PageLink[];
  used: Set<number>;
  blocks: Block[];
  consumed: Set<HTMLElement>;
  paragraphCount: number;
  imageCount: number;
}

function tagOf(el: HTMLElement): string {
  return (el.rawTagName || '').toLowerCase();
}

function isElement(node: Node): node is HTMLElement {
  return node.nodeType === ELEMENT;
}

function attr(el: HTMLElement, name: string): string {
  return el.getAttribute(name) ?? '';
}

function cleanText(input: string): string {
  return input.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function truncate(input: string, max: number): string {
  if (input.length <= max) return input;
  if (max <= 1) return '…';
  return `${input.slice(0, max - 1).trimEnd()}…`;
}

function safeDecode(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function isHidden(el: HTMLElement): boolean {
  if (el.hasAttribute('hidden')) return true;
  if (el.getAttribute('aria-hidden') === 'true') return true;
  const style = attr(el, 'style').toLowerCase();
  return /display\s*:\s*none|visibility\s*:\s*hidden/.test(style);
}

function isHiddenBranch(el: HTMLElement): boolean {
  let current: HTMLElement | null = el;
  while (current) {
    if (isHidden(current)) return true;
    current = current.parentNode;
  }
  return false;
}

function inSkippedRegion(el: HTMLElement): boolean {
  let current: HTMLElement | null = el;
  while (current) {
    if (SKIP_ANCESTORS.has(tagOf(current)) && current !== el) return true;
    if (SKIP_TAGS.has(tagOf(current)) && current !== el) return true;
    current = current.parentNode;
  }
  return false;
}

function hasAncestorTag(el: HTMLElement, tags: string[]): boolean {
  let current: HTMLElement | null = el.parentNode;
  while (current) {
    if (tags.includes(tagOf(current))) return true;
    current = current.parentNode;
  }
  return false;
}

function hasAncestor(el: Node, ancestor: HTMLElement): boolean {
  let current = el.parentNode;
  while (current) {
    if (current === ancestor) return true;
    current = current.parentNode;
  }
  return false;
}

function resolveTarget(href: string, base: URL): URL | null {
  const raw = href.trim();
  if (!raw || raw.startsWith('#')) return null;
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.hash = '';
  return url;
}

function fallbackLabel(target: URL, internal: boolean): string {
  const path = safeDecode(target.pathname).replace(/\/+$/, '');
  const last = path.split('/').filter(Boolean).pop();
  if (internal) return last || 'Home';
  return last ? `${target.hostname.replace(/^www\./, '')} / ${last}` : target.hostname.replace(/^www\./, '');
}

function imgAltFor(el: HTMLElement): string {
  const img = el.querySelector('img[alt]');
  return img ? cleanText(attr(img, 'alt')) : '';
}

function labelForAnchor(el: HTMLElement, target: URL, internal: boolean): string {
  let label = cleanText(el.text);
  if (!label) label = imgAltFor(el);
  if (!label) label = cleanText(attr(el, 'aria-label'));
  if (!label) label = cleanText(attr(el, 'title'));
  if (!label) label = fallbackLabel(target, internal);
  return truncate(label, 90);
}

function makeNodeLabel(label: string, target: URL, external: boolean): string {
  const base = label.replace(/\s*[→›»]\s*$/, '').trim();
  if (base && !GENERIC_LINK_TEXT.test(base)) return truncate(base, 24);

  const path = safeDecode(target.pathname).replace(/\/+$/, '');
  const last = path.split('/').filter(Boolean).pop();

  if (external) {
    const host = target.hostname.replace(/^www\./, '');
    return truncate(last ? `${host} / ${last}` : host, 26);
  }
  return truncate(last || 'Home', 24);
}

function isButtonLike(el: HTMLElement): boolean {
  const className = attr(el, 'class');
  const role = attr(el, 'role').toLowerCase();
  return (
    role === 'button' ||
    /(?:^|[\s_-])(btn|button|button-primary|button-secondary|button-ghost|cta|cta-button)(?:$|[\s_-])/i.test(className) ||
    /(?:^|[\s_-])(btn|cta)(?:-|_|$)/i.test(className)
  );
}

function metaContent(root: HTMLElement, names: string[]): string {
  for (const meta of root.querySelectorAll('meta')) {
    const key = (attr(meta, 'property') || attr(meta, 'name') || attr(meta, 'itemprop')).toLowerCase();
    if (names.includes(key)) {
      const content = cleanText(attr(meta, 'content'));
      if (content) return content;
    }
  }
  return '';
}

function isVisibleAnchor(el: HTMLElement): boolean {
  if (!el.hasAttribute('href')) return false;
  if (isHiddenBranch(el)) return false;
  if (inSkippedRegion(el)) return false;
  return true;
}

function isSelfPageLink(target: URL, pageKey: string): boolean {
  return target.href === pageKey;
}

function resolveForContext(
  el: HTMLElement,
  ctx: ExtractContext,
): { key: string; info: AnchorInfo; linkId: number } | null {
  const target = resolveTarget(attr(el, 'href'), ctx.base);
  if (!target) return null;
  const key = target.href;
  if (isSelfPageLink(target, ctx.pageKey)) return null;
  const info = ctx.rawByKey.get(key);
  if (!info) return null;
  const linkId = ctx.linkIdByKey.get(key);
  if (linkId == null) return null;
  return { key, info, linkId };
}

function endsWithSpace(out: InlineRun[]): boolean {
  const last = out[out.length - 1];
  return !last || /\s$/.test(last.text);
}

function pushText(out: InlineRun[], text: string, style?: InlineStyle): void {
  if (!text) return;
  const prev = out[out.length - 1];
  const sameStyle =
    prev &&
    prev.kind === 'text' &&
    Boolean(prev.bold) === Boolean(style?.bold) &&
    Boolean(prev.italic) === Boolean(style?.italic) &&
    Boolean(prev.code) === Boolean(style?.code);
  if (sameStyle) {
    (prev as TextRun).text += text;
    return;
  }
  const run: TextRun = { kind: 'text', text };
  if (style?.bold) run.bold = true;
  if (style?.italic) run.italic = true;
  if (style?.code) run.code = true;
  out.push(run);
}

function collectInline(
  node: Node,
  ctx: ExtractContext,
  style: InlineStyle = {},
  out: InlineRun[] = [],
  depth = 0,
): InlineRun[] {
  if (depth > 24 || out.length > 90) return out;

  if (node.nodeType === TEXT) {
    const text = node.text.replace(/\u00a0/g, ' ').replace(/[\t\n\r\f ]+/g, ' ');
    if (text) pushText(out, text, style);
    return out;
  }

  if (!isElement(node)) return out;
  const tag = tagOf(node);
  if (SKIP_TAGS.has(tag) || isHidden(node)) return out;

  if (tag === 'br') {
    pushText(out, ' ', style);
    return out;
  }
  if (tag === 'img') {
    const alt = cleanText(attr(node, 'alt'));
    if (alt) pushText(out, `[${truncate(alt, 56)}]`, { ...style, italic: true });
    return out;
  }
  if (tag === 'a') {
    const resolved = resolveForContext(node, ctx);
    const text = cleanText(node.text);
    if (resolved) {
      const linkText = truncate(text || resolved.info.label || 'link', 130);
      const run: LinkRun = { kind: 'link', text: linkText, linkId: resolved.linkId };
      if (isButtonLike(node)) run.button = true;
      out.push(run);
    } else if (text) {
      pushText(out, truncate(text, 240), style);
    } else {
      const alt = imgAltFor(node);
      if (alt) pushText(out, `[${truncate(alt, 56)}]`, { ...style, italic: true });
    }
    return out;
  }

  const nextStyle: InlineStyle = { ...style };
  if (tag === 'strong' || tag === 'b') nextStyle.bold = true;
  if (tag === 'em' || tag === 'i') nextStyle.italic = true;
  if (tag === 'code' || tag === 'kbd' || tag === 'samp' || tag === 'tt' || tag === 'var') nextStyle.code = true;

  for (const child of node.childNodes) {
    // Flattening list items or table cells into one line (footers, nav lists)
    // must not glue adjacent links together when the HTML has no whitespace.
    const separate = isElement(child) && INLINE_SEPARATOR_TAGS.has(tagOf(child));
    if (separate && out.length > 0 && !endsWithSpace(out)) pushText(out, ' ');
    collectInline(child, ctx, nextStyle, out, depth + 1);
    if (separate && out.length > 0 && !endsWithSpace(out)) pushText(out, ' ');
    if (out.length > 90) break;
  }
  return out;
}

function trimRuns(runs: InlineRun[], maxChars: number): InlineRun[] {
  const out: InlineRun[] = [];
  let total = 0;

  for (const run of runs) {
    if (total >= maxChars) break;

    if (run.kind === 'text') {
      let text = run.text.replace(/\s+/g, ' ');
      if (out.length === 0) text = text.replace(/^\s+/, '');
      if (!text) continue;
      if (total + text.length > maxChars) {
        const remaining = maxChars - total;
        if (remaining > 1) {
          text = `${text.slice(0, remaining - 1).trimEnd()}…`;
          pushText(out, text, run);
        }
        total = maxChars;
        break;
      }
      pushText(out, text, run);
      total += text.length;
    } else {
      let text = run.text.replace(/\s+/g, ' ').trim() || 'link';
      if (total + text.length > maxChars) {
        const remaining = maxChars - total;
        if (remaining < 3) break;
        text = `${text.slice(0, remaining - 1).trimEnd()}…`;
        out.push({ ...run, text });
        total = maxChars;
        break;
      }
      out.push({ ...run, text });
      total += text.length;
    }
  }

  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last.kind !== 'text') break;
    last.text = last.text.replace(/\s+$/, '');
    if (last.text) break;
    out.pop();
  }
  return out;
}

function plainText(runs: InlineRun[]): string {
  return runs.map((run) => run.text).join('');
}

function forEachRunLink(runs: InlineRun[] | undefined, fn: (linkId: number) => void): void {
  if (!runs) return;
  for (const run of runs) {
    if (run.kind === 'link') fn(run.linkId);
  }
}

function markBlockLinks(block: Block, ctx: ExtractContext): void {
  const mark = (linkId: number) => {
    if (linkId >= 0 && linkId < ctx.links.length) ctx.used.add(linkId);
  };
  switch (block.type) {
    case 'nav':
      if (block.brandLink) mark(block.brandLink.linkId);
      for (const link of block.links) mark(link.linkId);
      break;
    case 'heading':
    case 'paragraph':
    case 'quote':
    case 'footer':
    case 'actions':
      forEachRunLink(block.runs, mark);
      break;
    case 'list':
      for (const item of block.items) forEachRunLink(item, mark);
      break;
    case 'cards':
      for (const card of block.items) {
        forEachRunLink(card.title, mark);
        forEachRunLink(card.body, mark);
        if (card.action) mark(card.action.linkId);
      }
      break;
    case 'table':
      for (const row of block.rows) forEachRunLink(row, mark);
      break;
    case 'links':
      for (const link of block.links) mark(link.linkId);
      break;
    default:
      break;
  }
}

function commitBlock(ctx: ExtractContext, block: Block): boolean {
  if (ctx.blocks.length >= MAX_CONTENT_BLOCKS) return false;
  ctx.blocks.push(block);
  markBlockLinks(block, ctx);
  if (block.type === 'paragraph') ctx.paragraphCount += 1;
  return true;
}

function commitRuns(ctx: ExtractContext, runs: InlineRun[], maxChars = 420): boolean {
  const normalized = trimRuns(runs, maxChars);
  if (normalized.length === 0) return false;

  if (normalized.every((run) => run.kind === 'link' && run.button)) {
    return commitBlock(ctx, { type: 'actions', runs: normalized });
  }

  const textLength = plainText(normalized).length;
  return commitBlock(ctx, {
    type: 'paragraph',
    runs: normalized,
    lead: ctx.paragraphCount === 0 && textLength > 0 && textLength <= 380,
  });
}

function directChildren(el: HTMLElement): HTMLElement[] {
  return el.childNodes.filter((child): child is HTMLElement => isElement(child));
}

function firstHeading(el: HTMLElement): HTMLElement | null {
  return (
    el.querySelector('h2') ??
    el.querySelector('h3') ??
    el.querySelector('h4') ??
    el.querySelector('h5') ??
    el.querySelector('h6') ??
    null
  );
}

function collectLinkRefs(
  el: HTMLElement,
  ctx: ExtractContext,
  limit: number,
  exclude?: HTMLElement | null,
): LinkRef[] {
  const refs: LinkRef[] = [];
  const seen = new Set<number>();

  for (const anchor of el.querySelectorAll('a')) {
    if (!isVisibleAnchor(anchor) || anchor === exclude) continue;
    const resolved = resolveForContext(anchor, ctx);
    if (!resolved || seen.has(resolved.linkId)) continue;
    seen.add(resolved.linkId);
    refs.push({ linkId: resolved.linkId, text: truncate(resolved.info.label, 24) });
    if (refs.length >= limit) break;
  }
  return refs;
}

function buildHeader(headerEl: HTMLElement, ctx: ExtractContext): Block | null {
  const logoAnchor =
    [...headerEl.querySelectorAll('a')].find((anchor) => {
      if (!isVisibleAnchor(anchor)) return false;
      const cls = `${attr(anchor, 'class')} ${attr(anchor, 'id')} ${
        anchor.parentNode ? attr(anchor.parentNode, 'class') : ''
      }`;
      const img = anchor.querySelector('img');
      const imgSrc = img ? attr(img, 'src') : '';
      const label = `${attr(anchor, 'aria-label')} ${cleanText(anchor.text)}`;
      return /logo|brand/i.test(cls) || (/logo/i.test(imgSrc) && label.length < 60);
    }) ?? null;

  let brand = '';
  if (logoAnchor) {
    brand = cleanText(logoAnchor.text);
    if (!brand) {
      const img = logoAnchor.querySelector('img[alt]');
      if (img) brand = cleanText(attr(img, 'alt'));
    }
    if (!brand) brand = cleanText(attr(logoAnchor, 'aria-label'));
  }
  if (!brand || /^(home|menu|skip to content|skip to main content)$/i.test(brand)) {
    brand = ctx.siteName || ctx.host;
  }
  brand = truncate(brand, 28);

  let brandLink: LinkRef | undefined;
  const links: LinkRef[] = [];
  const usedInHeader = new Set<number>();

  for (const anchor of headerEl.querySelectorAll('a')) {
    if (!isVisibleAnchor(anchor)) continue;
    const resolved = resolveForContext(anchor, ctx);
    if (!resolved) continue;

    if (logoAnchor && anchor === logoAnchor) {
      if (!usedInHeader.has(resolved.linkId)) {
        brandLink = { linkId: resolved.linkId, text: truncate(resolved.info.label, 28) };
        usedInHeader.add(resolved.linkId);
      }
      continue;
    }

    if (usedInHeader.has(resolved.linkId)) continue;
    if (links.length >= 8) continue;
    usedInHeader.add(resolved.linkId);
    links.push({ linkId: resolved.linkId, text: truncate(resolved.info.label, 22) });
  }

  if (!brand && links.length === 0 && !brandLink) return null;
  return { type: 'nav', brand, brandLink, links };
}

function tryCards(el: HTMLElement, ctx: ExtractContext): boolean {
  const kids = directChildren(el).filter((kid) => !isHiddenBranch(kid) && !SKIP_TAGS.has(tagOf(kid)));
  if (kids.length < 2 || kids.length > 8) return false;
  if (!kids.every((kid) => CARD_TAGS.has(tagOf(kid)))) return false;
  if (kids.some((kid) => !isVisibleAnchor(kid) && tagOf(kid) === 'a')) return false;

  let headingCount = 0;
  let linkCount = 0;
  const lengths: number[] = [];

  for (const kid of kids) {
    const length = cleanText(kid.text).length;
    if (length < 3 || length > 1200) return false;
    lengths.push(length);
    const hasHeading = firstHeading(kid) !== null;
    const hasLink = kid.querySelector('a[href]') !== null;
    if (hasHeading) headingCount += 1;
    if (hasLink) linkCount += 1;
    if (!hasHeading && !hasLink) return false;
  }

  const classHint = CARD_HINT.test(
    `${attr(el, 'class')} ${attr(el, 'id')} ${el.parentNode ? attr(el.parentNode, 'class') : ''}`,
  );
  const averageLength = lengths.reduce((sum, value) => sum + value, 0) / lengths.length;

  if (!(classHint || headingCount >= 2 || (kids.length >= 3 && linkCount === kids.length && averageLength < 240))) {
    return false;
  }

  // A container whose only direct text is long prose between the children is
  // usually a layout wrapper, not a card grid.
  const directText = el.childNodes
    .filter((child) => child.nodeType === TEXT)
    .map((child) => cleanText(child.text))
    .join(' ');
  if (directText.length > 90) return false;

  const items: CardItem[] = [];
  for (const kid of kids) {
    const card = buildCard(kid, ctx);
    if (!card) return false;
    items.push(card);
  }
  if (items.length === 0) return false;

  return commitBlock(ctx, { type: 'cards', items });
}

function buildCard(kid: HTMLElement, ctx: ExtractContext): CardItem | null {
  const tag = tagOf(kid);

  if (tag === 'a') {
    const resolved = resolveForContext(kid, ctx);
    if (!resolved) return null;
    const heading = firstHeading(kid);
    const titleText = cleanText(heading?.text ?? '') || resolved.info.label;
    const title: InlineRun[] = [
      { kind: 'link', text: truncate(titleText, 76), linkId: resolved.linkId },
    ];
    const paragraph = kid.querySelector('p');
    const body = paragraph ? trimRuns(collectInline(paragraph, ctx), 180) : [];
    return {
      title,
      body: body.length > 0 ? body : undefined,
    };
  }

  const heading = firstHeading(kid);
  const paragraph = kid.querySelector('p');
  const titleRuns = heading ? trimRuns(collectInline(heading, ctx), 96) : [];
  const bodyRuns = paragraph ? trimRuns(collectInline(paragraph, ctx), 190) : [];
  const allowAction = Boolean(heading || paragraph);

  let action: LinkRef | undefined;
  if (allowAction) {
    for (const anchor of kid.querySelectorAll('a')) {
      if (!isVisibleAnchor(anchor)) continue;
      if (heading && (anchor === heading || hasAncestor(anchor, heading))) continue;
      if (paragraph && (anchor === paragraph || hasAncestor(anchor, paragraph))) continue;
      const resolved = resolveForContext(anchor, ctx);
      if (!resolved) continue;
      // Some cards wrap the whole card in one anchor. Its document text is the
      // heading plus the paragraph, which makes a poor, overlong action label;
      // use the heading as the short action text instead.
      const wrapsHeading = Boolean(heading && (anchor === heading || hasAncestor(heading, anchor)));
      const actionLabel = wrapsHeading && heading ? cleanText(heading.text) : resolved.info.label;
      action = { linkId: resolved.linkId, text: truncate(actionLabel || resolved.info.label, 28) };
      break;
    }
  }

  let finalTitle = titleRuns;
  if (finalTitle.length === 0 && bodyRuns.length === 0) {
    finalTitle = trimRuns(collectInline(kid, ctx), 150);
    action = undefined;
  }
  if (finalTitle.length === 0 && bodyRuns.length === 0 && !action) return null;

  return {
    title: finalTitle.length > 0 ? finalTitle : undefined,
    body: bodyRuns.length > 0 ? bodyRuns : undefined,
    action,
  };
}

function imageBlockFor(el: HTMLElement, ctx: ExtractContext, captionEl?: HTMLElement | null): Block | null {
  if (ctx.imageCount >= 3) return null;
  const img = tagOf(el) === 'img' ? el : el.querySelector('img');
  if (!img) return null;

  const src = attr(img, 'src') || attr(img, 'data-src') || attr(img, 'data-lazy-src');
  if (!src || src.startsWith('data:')) return null;

  const width = Number(attr(img, 'width')) || 0;
  const height = Number(attr(img, 'height')) || 0;
  if ((width > 0 && width < 80) || (height > 0 && height < 80)) return null;

  const alt = cleanText(attr(img, 'alt'));
  const caption = captionEl ? cleanText(captionEl.text) : '';
  if (!alt && !caption && /(logo|icon|avatar|sprite|emoji|spacer|pixel|flag|badge)/i.test(src)) return null;
  if (!alt && !caption && width > 0 && width < 180) return null;

  ctx.imageCount += 1;
  const shape: 'wide' | 'small' = width >= 560 || (!width && ctx.imageCount === 1) ? 'wide' : 'small';
  return {
    type: 'image',
    alt: truncate(alt || 'Image', 90),
    shape,
    caption: caption ? truncate(caption, 110) : undefined,
  };
}

function handleList(el: HTMLElement, ctx: ExtractContext, ordered: boolean): void {
  const lis = directChildren(el).filter((kid) => tagOf(kid) === 'li');
  const source = lis.length > 0 ? lis : el.querySelectorAll('li');
  const items: InlineRun[][] = [];

  for (const li of source.slice(0, 8)) {
    if (isHiddenBranch(li)) continue;
    const runs = trimRuns(collectInline(li, ctx), 230);
    if (runs.length > 0) items.push(runs);
  }
  if (items.length > 0) commitBlock(ctx, { type: 'list', ordered, items });
}

function tableBlock(el: HTMLElement, ctx: ExtractContext): Block | null {
  const rows = el.querySelectorAll('tr').slice(0, 6);
  const output: InlineRun[][] = [];

  for (const row of rows) {
    const cells = directChildren(row).filter((cell) => ['td', 'th'].includes(tagOf(cell)));
    const cellRuns: InlineRun[] = [];
    for (const cell of cells.slice(0, 4)) {
      const runs = trimRuns(collectInline(cell, ctx), 70);
      if (runs.length === 0) continue;
      if (cellRuns.length > 0) cellRuns.push({ kind: 'text', text: '  ·  ' });
      cellRuns.push(...runs);
    }
    if (cellRuns.length > 0) output.push(cellRuns);
  }
  return output.length > 0 ? { type: 'table', rows: output } : null;
}

function formBlock(el: HTMLElement): Block | null {
  const inputs = el.querySelectorAll('input');
  let placeholder = '';
  let button = '';

  for (const input of inputs) {
    const type = attr(input, 'type').toLowerCase();
    if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'image', 'reset'].includes(type)) {
      if (type === 'submit' && !button) button = cleanText(attr(input, 'value') || 'Submit');
      continue;
    }
    placeholder = cleanText(attr(input, 'placeholder') || attr(input, 'aria-label') || attr(input, 'name') || 'Search');
    if (placeholder) break;
  }
  if (!button) {
    const buttonEl = el.querySelector('button');
    if (buttonEl) button = cleanText(buttonEl.text);
  }
  if (!placeholder) return null;
  return {
    type: 'form',
    placeholder: truncate(placeholder, 44),
    button: truncate(button || 'Go', 18),
  };
}

function walkNodes(parent: HTMLElement, ctx: ExtractContext, depth: number): void {
  if (depth > 22) return;

  let loose: InlineRun[] = [];

  const flush = () => {
    if (loose.length === 0) return;
    const runs = loose;
    loose = [];
    commitRuns(ctx, runs);
  };

  for (const node of parent.childNodes) {
    if (ctx.blocks.length >= MAX_CONTENT_BLOCKS) break;

    if (node.nodeType === TEXT) {
      const raw = node.text.replace(/\u00a0/g, ' ').replace(/[\t\n\r\f ]+/g, ' ');
      if (!raw) continue;
      if (!raw.trim()) {
        if (loose.length > 0) pushText(loose, ' ');
        continue;
      }
      pushText(loose, raw);
      continue;
    }

    if (!isElement(node)) continue;
    if (ctx.consumed.has(node) || isHidden(node)) continue;
    const tag = tagOf(node);
    if (SKIP_TAGS.has(tag)) continue;

    if (INLINE_TAGS.has(tag) || tag === 'br') {
      const inline = collectInline(node, ctx);
      for (const run of inline) {
        if (run.kind === 'text') pushText(loose, run.text, run);
        else loose.push(run);
      }
      continue;
    }

    flush();
    handleBlock(node, ctx, depth);
  }
  flush();
}

function handleBlock(el: HTMLElement, ctx: ExtractContext, depth: number): void {
  const tag = tagOf(el);
  if (ctx.consumed.has(el) || isHidden(el) || SKIP_TAGS.has(tag)) return;

  if (/^h[1-6]$/.test(tag)) {
    const rawLevel = Number(tag[1]);
    const level: 1 | 2 | 3 = rawLevel === 1 ? 1 : rawLevel === 2 ? 2 : 3;
    const runs = trimRuns(collectInline(el, ctx), level === 1 ? 190 : 130);
    if (runs.length > 0) commitBlock(ctx, { type: 'heading', level, runs });
    return;
  }

  switch (tag) {
    case 'p': {
      const runs = trimRuns(collectInline(el, ctx), 480);
      if (runs.length > 0) {
        if (runs.every((run) => run.kind === 'link' && run.button)) {
          commitBlock(ctx, { type: 'actions', runs });
        } else {
          commitBlock(ctx, {
            type: 'paragraph',
            runs,
            lead: ctx.paragraphCount === 0 && plainText(runs).length <= 380,
          });
        }
      }
      return;
    }
    case 'ul':
    case 'ol': {
      if (tryCards(el, ctx)) return;
      handleList(el, ctx, tag === 'ol');
      return;
    }
    case 'nav':
    case 'menu': {
      const refs = collectLinkRefs(el, ctx, 12);
      if (refs.length > 0) commitBlock(ctx, { type: 'links', title: '', links: refs });
      else walkNodes(el, ctx, depth + 1);
      return;
    }
    case 'pre': {
      const text = el.text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
      if (text) commitBlock(ctx, { type: 'code', text: truncate(text, 520) });
      return;
    }
    case 'blockquote': {
      const runs = trimRuns(collectInline(el, ctx), 340);
      if (runs.length > 0) commitBlock(ctx, { type: 'quote', runs });
      return;
    }
    case 'table': {
      const block = tableBlock(el, ctx);
      if (block) commitBlock(ctx, block);
      return;
    }
    case 'form': {
      const block = formBlock(el);
      if (block) commitBlock(ctx, block);
      return;
    }
    case 'figure': {
      const captionEl = el.querySelector('figcaption');
      const block = imageBlockFor(el, ctx, captionEl);
      if (block) commitBlock(ctx, block);
      else walkNodes(el, ctx, depth + 1);
      return;
    }
    case 'img':
    case 'picture': {
      const block = imageBlockFor(el, ctx);
      if (block) commitBlock(ctx, block);
      return;
    }
    case 'hr': {
      if (ctx.blocks.length > 0) commitBlock(ctx, { type: 'divider' });
      return;
    }
    case 'div':
    case 'section':
    case 'article':
    case 'aside':
    case 'main':
    case 'details':
    case 'summary':
    case 'header':
    case 'footer':
    case 'dl':
    case 'dt':
    case 'dd':
    case 'address':
    case 'center':
    case 'fieldset':
    case 'legend': {
      if (tag !== 'main' && tryCards(el, ctx)) return;
      walkNodes(el, ctx, depth + 1);
      return;
    }
    default: {
      // Unknown or custom elements: containers keep walking, inline wrappers
      // become part of the current paragraph.
      const hasBlockChild = directChildren(el).some(
        (child) =>
          !INLINE_TAGS.has(tagOf(child)) && !SKIP_TAGS.has(tagOf(child)) && tagOf(child) !== 'img',
      );
      if (hasBlockChild || tag.includes('-')) {
        walkNodes(el, ctx, depth + 1);
      } else {
        const runs = trimRuns(collectInline(el, ctx), 420);
        if (runs.length > 0) commitRuns(ctx, runs);
      }
      return;
    }
  }
}

function countVisibleAnchors(el: HTMLElement): number {
  let count = 0;
  for (const anchor of el.querySelectorAll('a')) {
    if (isVisibleAnchor(anchor)) count += 1;
  }
  return count;
}

function chooseHeader(root: HTMLElement): HTMLElement | null {
  const candidates = root
    .querySelectorAll('header')
    .filter((el) => !isHiddenBranch(el) && !inSkippedRegion(el) && !hasAncestorTag(el, ['article']));

  // A <header> that holds a hero heading is page content, not a site nav bar.
  // In that case use only its <nav> (if any) as the site nav.
  for (const header of candidates) {
    const hasH1 = header.querySelector('h1') !== null;
    const nav = header.querySelector('nav');
    const navAnchors = nav ? countVisibleAnchors(nav) : 0;
    if (!hasH1 && (navAnchors >= 2 || countVisibleAnchors(header) >= 2)) return header;
  }
  for (const header of candidates) {
    const nav = header.querySelector('nav');
    if (nav && countVisibleAnchors(nav) > 0) return nav;
  }

  // Some pages have no <header>, only a top-level <nav>. Skip navigation that
  // lives inside the main content (docs sidebars, tables of contents).
  const navs = root
    .querySelectorAll('nav')
    .filter(
      (el) =>
        !isHiddenBranch(el) &&
        !inSkippedRegion(el) &&
        !hasAncestorTag(el, ['article', 'main']),
    );
  return navs.find((nav) => countVisibleAnchors(nav) > 0) ?? null;
}

function chooseFooter(root: HTMLElement): HTMLElement | null {
  const candidates = root
    .querySelectorAll('footer')
    .filter((el) => !isHiddenBranch(el) && !inSkippedRegion(el) && !hasAncestorTag(el, ['article']));
  return candidates.length > 0 ? candidates[candidates.length - 1] : null;
}

function chooseMain(root: HTMLElement): HTMLElement {
  const body = root.querySelector('body') ?? root;
  const mains = root
    .querySelectorAll('main')
    .filter((el) => !isHiddenBranch(el) && !inSkippedRegion(el) && !hasAncestorTag(el, ['article']));

  let best: HTMLElement | null =
    mains.length > 0 ? mains.sort((a, b) => cleanText(b.text).length - cleanText(a.text).length)[0] : null;

  if (!best) {
    const roleMains = root.querySelectorAll('[role]').filter((el) => attr(el, 'role').toLowerCase() === 'main');
    best = roleMains.length > 0 ? roleMains[0] : null;
  }
  if (best && cleanText(best.text).length === 0 && best.querySelectorAll('a').length === 0) best = null;

  return best ?? body;
}

export function extractPage(html: string, finalUrl: string, requestedUrl: string): PageData {
  const root = parse(html);
  const pageUrl = new URL(finalUrl);
  const pageOrigin = pageUrl.origin;
  const pageKey = canonicalUrlKey(finalUrl);
  const host = pageUrl.hostname.replace(/^www\./, '');

  let base = new URL(finalUrl);
  const baseEl = root.querySelector('base');
  if (baseEl) {
    try {
      const candidate = new URL(attr(baseEl, 'href'), base);
      if (candidate.protocol === 'http:' || candidate.protocol === 'https:') base = candidate;
    } catch {
      // Keep the page URL as the base.
    }
  }

  const rawTitle = cleanText(root.querySelector('title')?.text ?? '');
  const ogTitle = metaContent(root, ['og:title', 'twitter:title']);
  const firstH1 = cleanText(root.querySelector('h1')?.text ?? '');
  const siteNameFromMeta = metaContent(root, ['og:site_name', 'application-name']);
  const description = truncate(metaContent(root, ['description', 'og:description', 'twitter:description']), 280);

  // Pass 1: find every unique, readable link on the page in document order.
  const anchors = root.querySelectorAll('a');
  const rawByKey = new Map<string, AnchorInfo>();
  const allKeys = new Set<string>();
  let totalInternal = 0;
  let totalExternal = 0;

  for (const anchor of anchors) {
    if (!isVisibleAnchor(anchor)) continue;
    const target = resolveTarget(attr(anchor, 'href'), base);
    if (!target) continue;
    if (isSelfPageLink(target, pageKey)) continue;

    const key = target.href;
    if (allKeys.has(key)) continue;
    allKeys.add(key);

    const external = target.origin !== pageOrigin;
    if (external) totalExternal += 1;
    else totalInternal += 1;

    rawByKey.set(key, {
      el: anchor,
      url: target,
      key,
      href: target.href,
      label: labelForAnchor(anchor, target, !external),
      external,
    });
  }

  // If a page has more links than we draw, keep a mix of both kinds so the
  // external rail is not starved by a long run of internal links.
  let selectedKeys: Set<string> | null = null;
  if (rawByKey.size > MAX_LINKS) {
    const internalKeys: string[] = [];
    const externalKeys: string[] = [];
    for (const [key, info] of rawByKey) {
      if (info.external) externalKeys.push(key);
      else internalKeys.push(key);
    }
    let takeExternal = Math.min(externalKeys.length, 16);
    let takeInternal = Math.min(internalKeys.length, MAX_LINKS - takeExternal);
    const spare = MAX_LINKS - takeInternal - takeExternal;
    if (spare > 0) {
      const moreExternal = Math.min(externalKeys.length - takeExternal, spare);
      takeExternal += moreExternal;
    }
    selectedKeys = new Set([
      ...internalKeys.slice(0, takeInternal),
      ...externalKeys.slice(0, takeExternal),
    ]);
  }

  const links: PageLink[] = [];
  const linkIdByKey = new Map<string, number>();
  for (const [key, info] of rawByKey) {
    if (links.length >= MAX_LINKS) break;
    if (selectedKeys && !selectedKeys.has(key)) continue;
    const id = links.length;
    linkIdByKey.set(key, id);
    links.push({
      id,
      url: info.url.href,
      label: info.label,
      nodeLabel: makeNodeLabel(info.label, info.url, info.external),
      external: info.external,
    });
  }

  const siteName = truncate(siteNameFromMeta || host, 48);
  const ctx: ExtractContext = {
    base,
    pageKey,
    pageOrigin,
    finalUrl: pageKey,
    host,
    siteName,
    rawByKey,
    linkIdByKey,
    links,
    used: new Set<number>(),
    blocks: [],
    consumed: new Set<HTMLElement>(),
    paragraphCount: 0,
    imageCount: 0,
  };

  const headerEl = chooseHeader(root);
  const footerEl = chooseFooter(root);
  if (headerEl && headerEl !== footerEl) ctx.consumed.add(headerEl);
  if (footerEl) ctx.consumed.add(footerEl);

  if (headerEl) {
    const nav = buildHeader(headerEl, ctx);
    if (nav) commitBlock(ctx, nav);
  }

  const mainRoot = chooseMain(root);
  walkNodes(mainRoot, ctx, 0);

  let footerBlock: Block | null = null;
  if (footerEl && footerEl !== headerEl) {
    const runs = trimRuns(collectInline(footerEl, ctx), 520);
    if (runs.length > 0) footerBlock = { type: 'footer', runs };
  }

  // Anything registered but not drawn yet (for example header links past the
  // visible limit, or links inside forms and skipped widgets) gets a compact
  // link grid so every mapped link still has an arrow on the canvas.
  if (footerBlock) markBlockLinks(footerBlock, ctx);

  const unusedLinks: LinkRef[] = [];
  for (const link of links) {
    if (!ctx.used.has(link.id)) {
      unusedLinks.push({ linkId: link.id, text: link.nodeLabel });
    }
  }
  if (unusedLinks.length > 0) {
    const gridBlock: Block = { type: 'links', title: 'More links', links: unusedLinks };
    markBlockLinks(gridBlock, ctx);
    ctx.blocks.push(gridBlock);
  }

  if (footerBlock) {
    ctx.blocks.push(footerBlock);
    markBlockLinks(footerBlock, ctx);
  }

  if (ctx.blocks.length === 0) {
    ctx.blocks.push({ type: 'note', text: 'This page has no readable content.' });
  }

  const hasRenderableContent = ctx.blocks.some(
    (block) => block.type !== 'nav' && block.type !== 'footer' && block.type !== 'links',
  );
  if (!hasRenderableContent) {
    const fallbackText = description || (ctx.blocks.length === 0 ? 'This page has no readable content.' : '');
    if (fallbackText) {
      ctx.blocks.push({ type: 'paragraph', runs: [{ kind: 'text', text: fallbackText }], lead: true });
    } else if (ctx.blocks.length === 0) {
      ctx.blocks.push({ type: 'note', text: 'This page has no readable content.' });
    }
  }

  const title = truncate(ogTitle || rawTitle || firstH1 || siteName || host, 110);
  const counts = {
    internal: totalInternal,
    external: totalExternal,
    total: allKeys.size,
    mapped: links.length,
    hidden: Math.max(0, allKeys.size - links.length),
  };

  return {
    url: pageKey,
    requestedUrl,
    title,
    siteName,
    description,
    host,
    path: `${pageUrl.pathname}${pageUrl.search}`,
    links,
    blocks: ctx.blocks,
    counts,
    fetchedAt: new Date().toISOString(),
  };
}
