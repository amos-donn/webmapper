import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type {
  ApiErrorCode,
  LinkTargetState,
  MappedPage,
  PageLink,
  PagePosition,
} from '../../shared/types';
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  RAIL_GAP,
  RAIL_WIDTH,
  TAG_HEIGHT,
  TAG_WIDTH,
} from '../../shared/types';
import { chromeUrlParts } from '../../shared/url';
import { cardHeightForData, mappedLinkIds, railLayout } from '../lib/layout';
import type { TargetLookup } from '../lib/mapState';
import { Icon, Spinner, type IconName } from './Icons';
import { PagePreview } from './PagePreview';

interface PagePanelProps {
  page: MappedPage;
  position: PagePosition;
  selected: boolean;
  expanded: boolean;
  targets: TargetLookup;
  onSelect: (id: string) => void;
  onOpenLink: (page: MappedPage, link: PageLink) => void;
  onToggleExpand: (id: string) => void;
}

interface SourcePoint {
  x: number;
  y: number;
}

function stateForLink(link: PageLink, targets: TargetLookup): LinkTargetState {
  const mapped = targets.mapped.get(link.url);
  if (mapped) {
    return { status: mapped.status === 'ok' ? 'mapped' : 'error', pageId: mapped.pageId };
  }
  if (targets.fetchingUrl === link.url) return { status: 'fetching' };
  if (targets.queued.has(link.url)) return { status: 'queued' };
  return { status: 'pending' };
}

function statusWord(state: LinkTargetState): string {
  switch (state.status) {
    case 'fetching':
      return 'Being fetched';
    case 'mapped':
      return 'Mapped. Select to open on the canvas';
    case 'error':
      return 'Could not be mapped. Select to open the error card';
    case 'queued':
      return 'Waiting in the crawl queue. Select to fetch it now';
    default:
      return 'Not mapped yet. Select to expand';
  }
}

const ERROR_META: Record<ApiErrorCode, { title: string; icon: IconName; foot: string }> = {
  invalid_url: {
    title: 'Address not supported',
    icon: 'ban',
    foot: 'Use a public web address that starts with http:// or https://.',
  },
  robots: {
    title: 'Respecting robots.txt',
    icon: 'lock',
    foot: 'Webmapper respects robots.txt and does not look for a way around it.',
  },
  blocked: {
    title: 'Refused by the site',
    icon: 'ban',
    foot: 'No workaround was attempted. Try a different link or site.',
  },
  not_found: {
    title: 'Page not found',
    icon: 'file',
    foot: 'The link may be out of date.',
  },
  http_error: {
    title: 'Site returned an error',
    icon: 'alert',
    foot: 'Try again later or pick another link.',
  },
  not_html: {
    title: 'Not an HTML page',
    icon: 'file',
    foot: 'Only pages that return HTML can be drawn.',
  },
  too_large: {
    title: 'Page too large',
    icon: 'file',
    foot: 'Webmapper skipped this page to stay quick.',
  },
  timeout: {
    title: 'Site did not respond in time',
    icon: 'clock',
    foot: 'Try again later or pick another link.',
  },
  network: {
    title: 'Site could not be reached',
    icon: 'alert',
    foot: 'Check the address or try again later.',
  },
  parse: {
    title: 'HTML could not be read',
    icon: 'alert',
    foot: 'The page may be broken or use an unusual format.',
  },
};

function ErrorCard({ page }: { page: MappedPage }) {
  const code = page.error?.code ?? 'http_error';
  const meta = ERROR_META[code];
  return (
    <div className="error-card">
      <div className="error-icon" aria-hidden="true">
        <Icon name={meta.icon} size={17} />
      </div>
      <div className="error-kicker">Page not mapped</div>
      <h3 className="error-title">{meta.title}</h3>
      <p className="error-message">{page.error?.message ?? 'Webmapper could not read this page.'}</p>
      <div className="error-url" title={page.url}>
        {page.url}
      </div>
      <p className="error-foot">{meta.foot}</p>
    </div>
  );
}

function PagePanelComponent({
  page,
  position,
  selected,
  expanded,
  targets,
  onSelect,
  onOpenLink,
  onToggleExpand,
}: PagePanelProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const [sources, setSources] = useState<Record<number, SourcePoint>>({});
  const [hotLinkId, setHotLinkId] = useState<number | null>(null);
  const data = page.status === 'ok' ? page.data : undefined;
  const cardHeight = data ? cardHeightForData(data, expanded) : CARD_HEIGHT;

  const mappedIds = useMemo(() => {
    if (!data) return new Set<number>();
    return mappedLinkIds(data, targets.mapped);
  }, [data, targets.mapped]);

  const rail = useMemo(
    () =>
      data
        ? railLayout(data, expanded, mappedIds)
        : {
            internal: [],
            external: [],
            internalTotal: 0,
            externalTotal: 0,
            internalHidden: 0,
            externalHidden: 0,
            internalToggleY: null,
            externalToggleY: null,
            internalRows: 0,
            externalRows: 0,
          },
    [data, expanded, mappedIds],
  );

  const activeLinkIds = useMemo(() => {
    const ids = new Set<number>();
    for (const tag of rail.internal) ids.add(tag.link.id);
    for (const tag of rail.external) ids.add(tag.link.id);
    return ids;
  }, [rail]);

  const measureSources = useCallback(() => {
    const frame = frameRef.current;
    const sheet = sheetRef.current;
    if (!frame || !sheet) return;
    const frameRect = frame.getBoundingClientRect();
    const sheetRect = sheet.getBoundingClientRect();
    const scale = frameRect.width / CARD_WIDTH;
    if (!(scale > 0)) return;

    const next: Record<number, SourcePoint> = {};
    const seen = new Set<number>();
    for (const el of sheet.querySelectorAll<HTMLElement>('[data-link-id]')) {
      const linkId = Number(el.dataset.linkId);
      if (!Number.isInteger(linkId) || seen.has(linkId)) continue;
      const rect = el.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) continue;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (
        cx < sheetRect.left - 1 ||
        cx > sheetRect.right + 1 ||
        cy < sheetRect.top - 1 ||
        cy > sheetRect.bottom + 1
      ) {
        continue;
      }
      seen.add(linkId);
      next[linkId] = {
        x: (cx - frameRect.left) / scale,
        y: (cy - frameRect.top) / scale,
      };
    }
    setSources(next);
  }, []);

  useLayoutEffect(() => {
    if (!data) {
      setSources({});
      return;
    }
    measureSources();
    let cancelled = false;
    if (document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) measureSources();
      });
    }
    return () => {
      cancelled = true;
    };
  }, [data, cardHeight, expanded, measureSources]);

  const chrome = chromeUrlParts(page.url);
  const overlayWidth = CARD_WIDTH + RAIL_WIDTH * 2;

  const arrows = data
    ? [...rail.external, ...rail.internal].flatMap((tag) => {
        const source = sources[tag.link.id];
        if (!source) return [];
        const dir = tag.link.external ? -1 : 1;
        const tipX = tag.link.external
          ? RAIL_WIDTH - RAIL_GAP
          : RAIL_WIDTH + CARD_WIDTH + RAIL_GAP;
        const lineEndX = tipX - dir * 6;
        const sx = source.x + RAIL_WIDTH;
        const sy = source.y;
        const ty = tag.centerY;
        const dx = Math.abs(lineEndX - sx);
        const pull = Math.max(3, Math.min(64, dx * 0.34));
        const c1x = sx + dir * pull;
        const c2x = lineEndX - dir * pull;
        const path = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${c1x.toFixed(1)} ${sy.toFixed(1)}, ${c2x.toFixed(1)} ${ty.toFixed(1)}, ${lineEndX.toFixed(1)} ${ty.toFixed(1)}`;
        const head = `M ${tipX.toFixed(1)} ${ty.toFixed(1)} L ${(tipX - dir * 6.5).toFixed(1)} ${(ty - 3.2).toFixed(1)} L ${(tipX - dir * 6.5).toFixed(1)} ${(ty + 3.2).toFixed(1)} Z`;
        return [
          {
            key: `${tag.link.id}`,
            path,
            head,
            sx,
            sy,
            external: tag.link.external,
            linkId: tag.link.id,
          },
        ];
      })
    : [];

  const hasHot = hotLinkId != null && arrows.some((arrow) => arrow.linkId === hotLinkId);

  const railStyle = (centerY: number, side: 'left' | 'right'): CSSProperties => ({
    top: centerY - TAG_HEIGHT / 2,
    left: side === 'left' ? -RAIL_WIDTH : CARD_WIDTH + RAIL_GAP,
    width: TAG_WIDTH,
    height: TAG_HEIGHT,
  });

  const renderTag = (link: PageLink, centerY: number, side: 'left' | 'right') => {
    const state = stateForLink(link, targets);
    const stateIcon =
      state.status === 'fetching' ? (
        <Spinner size={10} />
      ) : state.status === 'mapped' ? (
        <Icon name="check" size={10} />
      ) : state.status === 'error' ? (
        <Icon name="alert" size={10} />
      ) : state.status === 'queued' ? (
        <Icon name="clock" size={10} />
      ) : (
        <Icon name="plus" size={10} />
      );

    return (
      <button
        key={link.id}
        type="button"
        className={`link-tag is-${link.external ? 'external' : 'internal'} is-${state.status}${
          hasHot && hotLinkId === link.id ? ' is-hot' : ''
        }`}
        style={railStyle(centerY, side)}
        title={`${link.external ? 'External' : 'Internal'} link — ${link.url}`}
        aria-label={`${link.nodeLabel}. ${link.external ? 'External' : 'Internal'} link. ${statusWord(state)}. ${link.url}`}
        onMouseEnter={() => setHotLinkId(link.id)}
        onMouseLeave={() => setHotLinkId((current) => (current === link.id ? null : current))}
        onFocus={() => setHotLinkId(link.id)}
        onBlur={() => setHotLinkId((current) => (current === link.id ? null : current))}
        onClick={(event) => {
          event.stopPropagation();
          onOpenLink(page, link);
        }}
      >
        <span className="tag-mark" aria-hidden="true">
          <Icon name={link.external ? 'external' : 'internal'} size={10} />
        </span>
        <span className="tag-label">{link.nodeLabel}</span>
        <span className="tag-state" aria-hidden="true">
          {stateIcon}
        </span>
      </button>
    );
  };

  const renderToggle = (side: 'left' | 'right', centerY: number, hidden: number) => {
    const label = expanded ? 'Show fewer' : `+${hidden} more`;
    return (
      <button
        key={`toggle-${side}`}
        type="button"
        className="tag-toggle"
        style={railStyle(centerY, side)}
        aria-expanded={expanded}
        aria-label={
          expanded
            ? `Show fewer ${side} link tags`
            : `Show ${hidden} more ${side} link tags`
        }
        onClick={(event) => {
          event.stopPropagation();
          setHotLinkId(null);
          onToggleExpand(page.id);
        }}
      >
        {label}
      </button>
    );
  };

  return (
    <div
      className={`page-panel${selected ? ' is-selected' : ''}${page.status === 'error' ? ' is-error' : ''}`}
      style={{ left: position.x, top: position.y, width: CARD_WIDTH, height: cardHeight }}
      data-page-id={page.id}
    >
      <div className="page-frame" ref={frameRef} style={{ height: cardHeight }}>
        <button
          type="button"
          className="panel-chrome"
          onClick={(event) => {
            event.stopPropagation();
            onSelect(page.id);
          }}
          aria-pressed={selected}
          title="Select this page"
        >
          <span className="chrome-glyph" aria-hidden="true">
            {page.status === 'error' ? <Icon name="alert" size={12} /> : chrome.host.slice(0, 1).toUpperCase()}
          </span>
          <span className="chrome-url">
            <span className="chrome-host">{chrome.host}</span>
            <span className="chrome-path">{chrome.path || '/'}</span>
          </span>
          <span className="chrome-index" aria-hidden="true">
            {String(page.order + 1).padStart(2, '0')}
          </span>
        </button>

        {data ? (
          <div
            className="sheet compact-sheet"
            ref={sheetRef}
            onClick={() => onSelect(page.id)}
          >
            <PagePreview
              data={data}
              cardHeight={cardHeight}
              expanded={expanded}
              activeLinkIds={activeLinkIds}
            />
          </div>
        ) : (
          <ErrorCard page={page} />
        )}
      </div>

      {data ? (
        <svg
          className={`link-arrows${hasHot ? ' has-hot' : ''}`}
          style={{ left: -RAIL_WIDTH, top: 0 }}
          width={overlayWidth}
          height={cardHeight}
          viewBox={`0 0 ${overlayWidth} ${cardHeight}`}
          aria-hidden="true"
          focusable="false"
        >
          {arrows.map((arrow) => (
            <g
              key={arrow.key}
              className={`link-arrow ${arrow.external ? 'is-external' : 'is-internal'}${
                hasHot && hotLinkId === arrow.linkId ? ' is-hot' : ''
              }`}
            >
              <path d={arrow.path} />
              <path d={arrow.head} className="link-arrow-head" />
              <circle cx={arrow.sx} cy={arrow.sy} r="2.4" className="arrow-origin" />
            </g>
          ))}
        </svg>
      ) : null}

      {data
        ? rail.external.map((tag) => renderTag(tag.link, tag.centerY, 'left'))
        : null}
      {data
        ? rail.internal.map((tag) => renderTag(tag.link, tag.centerY, 'right'))
        : null}
      {data && rail.externalToggleY != null
        ? renderToggle('left', rail.externalToggleY, rail.externalHidden)
        : null}
      {data && rail.internalToggleY != null
        ? renderToggle('right', rail.internalToggleY, rail.internalHidden)
        : null}
    </div>
  );
}

export const PagePanel = memo(PagePanelComponent);
