import { memo, useMemo, type CSSProperties } from 'react';
import type { Block, CardItem, InlineRun, PageData, PageLink } from '../../shared/types';
import { CARD_INNER_WIDTH, CHROME_HEIGHT } from '../../shared/types';

interface PagePreviewProps {
  data: PageData;
  cardHeight: number;
  expanded: boolean;
  activeLinkIds: ReadonlySet<number>;
}

const PREVIEW_PAD_X = 14;
const PREVIEW_PAD_Y = 12;
const SECTION_GAP = 7;
const INNER_W = CARD_INNER_WIDTH;

interface Seg {
  kind: 'text' | 'link';
  width: number;
  linkId?: number;
}

interface Packed {
  lines: Seg[][];
  linkIds: number[];
}

interface PackOptions {
  maxWidth: number;
  pxPerChar: number;
  linkPad: number;
  linkMin: number;
  linkMax: number;
  maxLines: number;
  gap?: number;
  splitWords?: boolean;
}

interface SectionBase {
  key: string;
  height: number;
  grow: number;
  linkIds: number[];
}

interface NavSection extends SectionBase {
  kind: 'nav';
  brandWidth: number;
  brandLinkId: number | null;
  items: Array<{ linkId: number; width: number }>;
}

interface HeadingSection extends SectionBase {
  kind: 'heading';
  level: 1 | 2 | 3;
  lines: Seg[][];
}

interface ParagraphSection extends SectionBase {
  kind: 'paragraph';
  lines: Seg[][];
}

interface CardsSection extends SectionBase {
  kind: 'cards';
  items: CardView[];
}

interface ImageSection extends SectionBase {
  kind: 'image';
  shape: 'wide' | 'small';
}

interface ListSection extends SectionBase {
  kind: 'list';
  rows: Seg[][];
}

interface ActionsSection extends SectionBase {
  kind: 'actions';
  lines: Seg[][];
}

interface FormSection extends SectionBase {
  kind: 'form';
}

interface QuoteSection extends SectionBase {
  kind: 'quote';
  lines: Seg[][];
}

interface CodeSection extends SectionBase {
  kind: 'code';
  widths: number[];
}

interface TableSection extends SectionBase {
  kind: 'table';
  rows: Seg[][];
}

interface FooterSection extends SectionBase {
  kind: 'footer';
  lines: Seg[][];
}

interface NoteSection extends SectionBase {
  kind: 'note';
  widths: number[];
}

type Section =
  | NavSection
  | HeadingSection
  | ParagraphSection
  | CardsSection
  | ImageSection
  | ListSection
  | ActionsSection
  | FormSection
  | QuoteSection
  | CodeSection
  | TableSection
  | FooterSection
  | NoteSection;

interface CardView {
  title: Seg[];
  body: Seg[][];
  action: { linkId: number; width: number } | null;
}

interface WirePlan {
  sections: Section[];
  strip: PageLink[];
  stripRows: number[][];
  stripHeight: number;
  innerHeight: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function packRuns(runs: InlineRun[] | undefined, opts: PackOptions): Packed {
  const lines: Seg[][] = [];
  const linkIds = new Set<number>();
  let current: Seg[] = [];
  let width = 0;
  const gap = opts.gap ?? 3;
  const splitWords = opts.splitWords ?? true;
  let stopped = false;

  const place = (seg: Seg): boolean => {
    const w = Math.min(seg.width, opts.maxWidth);
    const needed = (current.length > 0 ? gap : 0) + w;
    if (current.length > 0 && width + needed > opts.maxWidth) {
      if (lines.length + 1 >= opts.maxLines) {
        stopped = true;
        return false;
      }
      lines.push(current);
      current = [];
      width = 0;
    }
    if (lines.length >= opts.maxLines) {
      stopped = true;
      return false;
    }
    const add = (current.length > 0 ? gap : 0) + w;
    current.push({ ...seg, width: w });
    width += add;
    if (seg.kind === 'link' && seg.linkId != null) linkIds.add(seg.linkId);
    return true;
  };

  for (const run of runs ?? []) {
    if (stopped) break;
    if (run.kind === 'text') {
      const text = run.text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (splitWords) {
        for (const word of text.split(' ')) {
          if (!place({ kind: 'text', width: Math.max(4, word.length * opts.pxPerChar) })) break;
        }
      } else {
        const w = clamp(text.length * opts.pxPerChar + opts.linkPad, 22, opts.linkMax);
        place({ kind: 'text', width: w });
      }
    } else {
      const label = run.text.replace(/\s+/g, ' ').trim();
      const w = clamp(label.length * opts.pxPerChar + opts.linkPad, opts.linkMin, opts.linkMax);
      if (!place({ kind: 'link', width: w, linkId: run.linkId })) break;
    }
  }

  if (current.length > 0) lines.push(current);
  return { lines, linkIds: Array.from(linkIds) };
}

function packStripLinks(links: PageLink[]): { rows: number[][]; height: number } {
  const rows: number[][] = [];
  const gap = 4;
  let row: number[] = [];
  let width = 0;

  for (const link of links) {
    const w = clamp(8 + link.nodeLabel.length * 2.2, 12, 46);
    const add = (row.length > 0 ? gap : 0) + w;
    if (row.length > 0 && width + add > INNER_W) {
      rows.push(row);
      row = [];
      width = 0;
    }
    row.push(w);
    width += (row.length > 1 ? gap : 0) + w;
  }
  if (row.length > 0) rows.push(row);
  return { rows, height: rows.length > 0 ? rows.length * 6 + (rows.length - 1) * 4 : 0 };
}

function linesHeight(lineCount: number, barHeight: number, lineGap: number): number {
  return lineCount > 0 ? lineCount * barHeight + (lineCount - 1) * lineGap : 0;
}

function makeCards(items: CardItem[], data: PageData): CardsSection | null {
  const cards = items.slice(0, 4);
  if (cards.length === 0) return null;
  const columns = cards.length === 1 ? 1 : 2;
  const cardWidth = columns === 1 ? INNER_W : Math.floor((INNER_W - 6) / 2);
  const innerW = cardWidth - 14;
  const used = new Set<number>();
  const views: CardView[] = [];

  for (const card of cards) {
    const title = packRuns(card.title, {
      maxWidth: innerW,
      pxPerChar: 2.3,
      linkPad: 8,
      linkMin: 14,
      linkMax: 72,
      maxLines: 1,
      gap: 2,
    });
    const body = packRuns(card.body, {
      maxWidth: innerW,
      pxPerChar: 2.0,
      linkPad: 8,
      linkMin: 14,
      linkMax: 58,
      maxLines: 2,
      gap: 2,
    });
    let action: CardView['action'] = null;
    if (card.action) {
      const link = data.links[card.action.linkId];
      if (link) {
        const label = card.action.text.replace(/\s+/g, ' ').trim() || link.nodeLabel;
        action = {
          linkId: card.action.linkId,
          width: clamp(label.length * 2.2 + 10, 20, 54),
        };
      }
    }
    for (const id of title.linkIds) used.add(id);
    for (const id of body.linkIds) used.add(id);
    if (action) used.add(action.linkId);
    views.push({ title: title.lines[0] ?? [], body: body.lines, action });
  }

  const rows = Math.ceil(views.length / columns);
  return {
    kind: 'cards',
    key: 'cards',
    height: rows * 40 + (rows - 1) * 5,
    grow: 1.6,
    linkIds: Array.from(used),
    items: views,
  };
}

function buildCandidates(data: PageData): Section[] {
  const out: Section[] = [];
  const counts: Record<string, number> = {};
  const allow = (type: string, limit: number): boolean => {
    const next = (counts[type] ?? 0) + 1;
    if (next > limit) return false;
    counts[type] = next;
    return true;
  };

  const handleBlock = (block: Block, index: number) => {
    const key = `b-${index}`;
    switch (block.type) {
      case 'nav': {
        if (!allow('nav', 1)) return;
        const brandLinkId = block.brandLink?.linkId ?? null;
        const items = block.links.slice(0, 5).map((ref) => ({
          linkId: ref.linkId,
          width: clamp(ref.text.replace(/\s+/g, ' ').trim().length * 2.2 + 8, 16, 42),
        }));
        const linkIds = new Set<number>();
        if (brandLinkId != null) linkIds.add(brandLinkId);
        for (const item of items) linkIds.add(item.linkId);
        out.push({
          kind: 'nav',
          key,
          height: 16,
          grow: 0,
          linkIds: Array.from(linkIds),
          brandWidth: clamp(block.brand.trim().length * 3.1, 32, 78),
          brandLinkId,
          items,
        });
        return;
      }
      case 'heading': {
        if (!allow('heading', 3)) return;
        const level = block.level;
        const packed = packRuns(block.runs, {
          maxWidth: level === 1 ? 300 : level === 2 ? 250 : 200,
          pxPerChar: level === 1 ? 4.0 : level === 2 ? 3.4 : 3.0,
          linkPad: 10,
          linkMin: 22,
          linkMax: 108,
          maxLines: level === 1 ? 2 : 1,
          gap: 3,
        });
        if (packed.lines.length === 0) return;
        const barHeight = level === 1 ? 8 : level === 2 ? 6 : 5;
        const lineGap = level === 1 ? 5 : 4;
        out.push({
          kind: 'heading',
          key,
          level,
          height: linesHeight(packed.lines.length, barHeight, lineGap),
          grow: 0,
          linkIds: packed.linkIds,
          lines: packed.lines,
        });
        return;
      }
      case 'paragraph': {
        if (!allow('paragraph', 3)) return;
        const lead = Boolean(block.lead);
        const packed = packRuns(block.runs, {
          maxWidth: INNER_W,
          pxPerChar: 4.3,
          linkPad: 12,
          linkMin: 20,
          linkMax: 96,
          maxLines: lead ? 3 : 2,
          gap: 3,
        });
        if (packed.lines.length === 0) return;
        out.push({
          kind: 'paragraph',
          key,
          height: linesHeight(packed.lines.length, 4, 4),
          grow: lead ? 0.6 : 0.4,
          linkIds: packed.linkIds,
          lines: packed.lines,
        });
        return;
      }
      case 'cards': {
        if (!allow('cards', 1)) return;
        const section = makeCards(block.items, data);
        if (section) out.push({ ...section, key });
        return;
      }
      case 'image': {
        if (!allow('image', 1)) return;
        out.push({
          kind: 'image',
          key,
          shape: block.shape,
          height: block.shape === 'wide' ? 42 : 32,
          grow: 0.5,
          linkIds: [],
        });
        return;
      }
      case 'list': {
        if (!allow('list', 2)) return;
        const rows: Seg[][] = [];
        const used = new Set<number>();
        for (const item of block.items.slice(0, 4)) {
          const packed = packRuns(item, {
            maxWidth: INNER_W - 10,
            pxPerChar: 3.8,
            linkPad: 10,
            linkMin: 20,
            linkMax: 92,
            maxLines: 1,
            gap: 3,
          });
          if (packed.lines.length === 0) continue;
          for (const id of packed.linkIds) used.add(id);
          rows.push(packed.lines[0]);
        }
        if (rows.length === 0) return;
        out.push({
          kind: 'list',
          key,
          height: linesHeight(rows.length, 4, 4),
          grow: 0.5,
          linkIds: Array.from(used),
          rows,
        });
        return;
      }
      case 'actions': {
        if (!allow('actions', 1)) return;
        const packed = packRuns(block.runs, {
          maxWidth: INNER_W,
          pxPerChar: 2.8,
          linkPad: 14,
          linkMin: 26,
          linkMax: 96,
          maxLines: 2,
          gap: 5,
          splitWords: false,
        });
        if (packed.lines.length === 0) return;
        out.push({
          kind: 'actions',
          key,
          height: linesHeight(packed.lines.length, 12, 5),
          grow: 0.35,
          linkIds: packed.linkIds,
          lines: packed.lines,
        });
        return;
      }
      case 'form': {
        if (!allow('form', 1)) return;
        out.push({ kind: 'form', key, height: 22, grow: 0, linkIds: [] });
        return;
      }
      case 'quote': {
        if (!allow('quote', 1)) return;
        const packed = packRuns(block.runs, {
          maxWidth: INNER_W - 12,
          pxPerChar: 3.8,
          linkPad: 10,
          linkMin: 18,
          linkMax: 90,
          maxLines: 2,
          gap: 3,
        });
        if (packed.lines.length === 0) return;
        out.push({
          kind: 'quote',
          key,
          height: linesHeight(packed.lines.length, 4, 4),
          grow: 0.35,
          linkIds: packed.linkIds,
          lines: packed.lines,
        });
        return;
      }
      case 'code': {
        if (!allow('code', 1)) return;
        const rows = block.text.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 2);
        const widths = (rows.length > 0 ? rows : ['', '']).map((line, i) =>
          clamp((line.length || (i === 0 ? 26 : 16)) * 2.6, 24, i === 0 ? 210 : 140),
        );
        out.push({ kind: 'code', key, height: 28, grow: 0, linkIds: [], widths });
        return;
      }
      case 'table': {
        if (!allow('table', 1)) return;
        const rows: Seg[][] = [];
        const used = new Set<number>();
        for (const row of block.rows.slice(0, 3)) {
          const packed = packRuns(row, {
            maxWidth: INNER_W,
            pxPerChar: 2.7,
            linkPad: 8,
            linkMin: 16,
            linkMax: 64,
            maxLines: 1,
            gap: 4,
          });
          if (packed.lines.length === 0) continue;
          for (const id of packed.linkIds) used.add(id);
          rows.push(packed.lines[0]);
        }
        if (rows.length === 0) return;
        out.push({
          kind: 'table',
          key,
          height: linesHeight(rows.length, 4, 5),
          grow: 0.4,
          linkIds: Array.from(used),
          rows,
        });
        return;
      }
      case 'footer': {
        if (!allow('footer', 1)) return;
        const packed = packRuns(block.runs, {
          maxWidth: INNER_W,
          pxPerChar: 2.7,
          linkPad: 10,
          linkMin: 18,
          linkMax: 72,
          maxLines: 3,
          gap: 3,
        });
        if (packed.lines.length === 0) return;
        out.push({
          kind: 'footer',
          key,
          height: linesHeight(packed.lines.length, 4, 4),
          grow: 0.6,
          linkIds: packed.linkIds,
          lines: packed.lines,
        });
        return;
      }
      case 'note': {
        if (!allow('note', 1)) return;
        const clean = block.text.replace(/\s+/g, ' ').trim();
        const widths =
          clean.length > 42
            ? [Math.round(INNER_W * 0.72), Math.round(INNER_W * 0.44)]
            : [clamp(clean.length * 3.2, 40, INNER_W * 0.7)];
        out.push({
          kind: 'note',
          key,
          height: widths.length > 1 ? 14 : 10,
          grow: 0,
          linkIds: [],
          widths,
        });
        return;
      }
      case 'divider':
      case 'links':
      default:
        return;
    }
  };

  data.blocks.forEach(handleBlock);
  return out;
}

function buildPlan(data: PageData, innerHeight: number): WirePlan {
  const candidates = buildCandidates(data);
  const chosen: Section[] = [];
  let usedHeight = 0;

  for (const candidate of candidates) {
    if (chosen.length >= 8) break;
    const add = candidate.height + (chosen.length > 0 ? SECTION_GAP : 0);
    if (usedHeight + add <= innerHeight - 4) {
      chosen.push(candidate);
      usedHeight += add;
    }
  }

  const finalize = (sections: Section[]) => {
    const used = new Set<number>();
    for (const section of sections) {
      for (const id of section.linkIds) used.add(id);
    }
    const strip = data.links.filter((link) => !used.has(link.id));
    const packed = packStripLinks(strip);
    const heights = sections.reduce((sum, section) => sum + section.height, 0);
    const gaps =
      Math.max(0, sections.length - 1) + (packed.rows.length > 0 && sections.length > 0 ? 1 : 0);
    return {
      strip,
      stripRows: packed.rows,
      stripHeight: packed.height,
      total: heights + gaps * SECTION_GAP + packed.height,
    };
  };

  while (chosen.length > 0) {
    const check = finalize(chosen);
    if (check.total <= innerHeight) break;
    chosen.pop();
  }

  const result = finalize(chosen);
  return {
    sections: chosen,
    strip: result.strip,
    stripRows: result.stripRows,
    stripHeight: result.stripHeight,
    innerHeight,
  };
}

function WireMark({
  data,
  linkId,
  width,
  quiet,
  className,
}: {
  data: PageData;
  linkId: number | null | undefined;
  width: number;
  quiet: boolean;
  className?: string;
}) {
  const link = linkId != null ? data.links[linkId] : undefined;
  if (!link) {
    return <span className={`wire-text${className ? ` ${className}` : ''}`} style={{ width }} />;
  }
  return (
    <span
      className={`wire-link is-${link.external ? 'external' : 'internal'}${quiet ? ' is-quiet' : ''}${
        className ? ` ${className}` : ''
      }`}
      data-link-id={link.id}
      title={link.url}
      style={{ width }}
    />
  );
}

function WireLine({
  segs,
  data,
  isQuiet,
  className,
}: {
  segs: Seg[];
  data: PageData;
  isQuiet: (linkId: number) => boolean;
  className?: string;
}) {
  return (
    <div className={`wire-line${className ? ` ${className}` : ''}`}>
      {segs.map((seg, index) =>
        seg.kind === 'link' ? (
          <WireMark
            key={index}
            data={data}
            linkId={seg.linkId}
            width={seg.width}
            quiet={seg.linkId != null ? isQuiet(seg.linkId) : false}
          />
        ) : (
          <span key={index} className="wire-text" style={{ width: seg.width }} />
        ),
      )}
    </div>
  );
}

function WireSection({
  section,
  data,
  isQuiet,
}: {
  section: Section;
  data: PageData;
  isQuiet: (linkId: number) => boolean;
}) {
  const style: CSSProperties = { height: section.height, flexGrow: section.grow };

  switch (section.kind) {
    case 'nav':
      return (
        <div className="wire-section wire-nav" style={style}>
          {section.brandLinkId != null ? (
            <WireMark
              data={data}
              linkId={section.brandLinkId}
              width={section.brandWidth}
              quiet={isQuiet(section.brandLinkId)}
              className="wire-nav-brand"
            />
          ) : (
            <span className="wire-text wire-nav-brand" style={{ width: section.brandWidth }} />
          )}
          <span className="wire-nav-gap" />
          {section.items.map((item) => (
            <WireMark
              key={item.linkId}
              data={data}
              linkId={item.linkId}
              width={item.width}
              quiet={isQuiet(item.linkId)}
              className="wire-nav-item"
            />
          ))}
        </div>
      );

    case 'heading':
      return (
        <div className={`wire-section wire-heading is-h${section.level}`} style={style}>
          {section.lines.map((segs, index) => (
            <WireLine key={index} segs={segs} data={data} isQuiet={isQuiet} />
          ))}
        </div>
      );

    case 'paragraph':
      return (
        <div className="wire-section wire-para" style={style}>
          {section.lines.map((segs, index) => (
            <WireLine key={index} segs={segs} data={data} isQuiet={isQuiet} />
          ))}
        </div>
      );

    case 'footer':
      return (
        <div className="wire-section wire-footer" style={style}>
          {section.lines.map((segs, index) => (
            <WireLine key={index} segs={segs} data={data} isQuiet={isQuiet} />
          ))}
        </div>
      );

    case 'cards':
      return (
        <div
          className={`wire-section wire-cards${section.items.length === 1 ? ' is-single' : ''}`}
          style={style}
        >
          {section.items.map((card, index) => (
            <div className="wire-card" key={index}>
              {card.title.length > 0 ? (
                <div className="wire-line wire-card-title">
                  {card.title.map((seg, segIndex) =>
                    seg.kind === 'link' ? (
                      <WireMark
                        key={segIndex}
                        data={data}
                        linkId={seg.linkId}
                        width={seg.width}
                        quiet={seg.linkId != null ? isQuiet(seg.linkId) : false}
                      />
                    ) : (
                      <span key={segIndex} className="wire-text" style={{ width: seg.width }} />
                    ),
                  )}
                </div>
              ) : null}
              {card.body.length > 0 ? (
                <div className="wire-card-body">
                  {card.body.map((segs, lineIndex) => (
                    <WireLine key={lineIndex} segs={segs} data={data} isQuiet={isQuiet} />
                  ))}
                </div>
              ) : null}
              {card.action ? (
                <div className="wire-card-action">
                  <WireMark
                    data={data}
                    linkId={card.action.linkId}
                    width={card.action.width}
                    quiet={isQuiet(card.action.linkId)}
                  />
                </div>
              ) : null}
            </div>
          ))}
        </div>
      );

    case 'image':
      return (
        <div
          className={`wire-section wire-image${section.shape === 'small' ? ' is-small' : ''}`}
          style={style}
          aria-hidden="true"
        >
          <svg width="62" height="22" viewBox="0 0 62 22" fill="none" aria-hidden="true">
            <circle cx="45" cy="6" r="3.2" fill="#cfcabe" />
            <path d="M2 22L20 7L32 18L41 10L60 22H2Z" fill="#dfdbd1" />
          </svg>
        </div>
      );

    case 'list':
      return (
        <div className="wire-section wire-list" style={style}>
          {section.rows.map((segs, index) => (
            <div className="wire-list-row" key={index}>
              <span className="wire-bullet" aria-hidden="true" />
              <WireLine segs={segs} data={data} isQuiet={isQuiet} />
            </div>
          ))}
        </div>
      );

    case 'actions':
      return (
        <div className="wire-section wire-actions" style={style}>
          {section.lines.map((segs, index) => (
            <WireLine key={index} segs={segs} data={data} isQuiet={isQuiet} />
          ))}
        </div>
      );

    case 'form':
      return (
        <div className="wire-section wire-form" style={style} aria-hidden="true">
          <span className="wire-form-input">
            <span className="wire-text" />
          </span>
          <span className="wire-form-btn" />
        </div>
      );

    case 'quote':
      return (
        <div className="wire-section wire-quote" style={style}>
          {section.lines.map((segs, index) => (
            <WireLine key={index} segs={segs} data={data} isQuiet={isQuiet} />
          ))}
        </div>
      );

    case 'code':
      return (
        <div className="wire-section wire-code" style={style} aria-hidden="true">
          {section.widths.map((width, index) => (
            <span key={index} className="wire-code-bar" style={{ width }} />
          ))}
        </div>
      );

    case 'table':
      return (
        <div className="wire-section wire-table" style={style}>
          {section.rows.map((segs, index) => (
            <WireLine key={index} segs={segs} data={data} isQuiet={isQuiet} />
          ))}
        </div>
      );

    case 'note':
      return (
        <div className="wire-section wire-note" style={style} aria-hidden="true">
          {section.widths.map((width, index) => (
            <span key={index} className="wire-text" style={{ width }} />
          ))}
        </div>
      );

    default:
      return null;
  }
}

export const PagePreview = memo(function PagePreview({
  data,
  cardHeight,
  expanded,
  activeLinkIds,
}: PagePreviewProps) {
  const innerHeight = Math.max(120, cardHeight - CHROME_HEIGHT - PREVIEW_PAD_Y * 2);
  const plan = useMemo(() => buildPlan(data, innerHeight), [data, innerHeight]);
  const isQuiet = (linkId: number) => !expanded && !activeLinkIds.has(linkId);

  return (
    <div
      className="compact-preview"
      style={{ padding: `${PREVIEW_PAD_Y}px ${PREVIEW_PAD_X}px` }}
    >
      <div className="wire" style={{ height: innerHeight }}>
        {plan.sections.map((section) => (
          <WireSection key={section.key} section={section} data={data} isQuiet={isQuiet} />
        ))}
        {plan.strip.length > 0 ? (
          <div
            className="wire-strip"
            style={{ height: plan.stripHeight, flexGrow: 0.35 }}
          >
            {plan.stripRows.flatMap((row, rowIndex) =>
              row.map((width, index) => {
                const offset = plan.stripRows
                  .slice(0, rowIndex)
                  .reduce((sum, previous) => sum + previous.length, 0);
                const link = plan.strip[offset + index];
                if (!link) return null;
                return (
                  <WireMark
                    key={link.id}
                    data={data}
                    linkId={link.id}
                    width={width}
                    quiet={isQuiet(link.id)}
                  />
                );
              }),
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
});
