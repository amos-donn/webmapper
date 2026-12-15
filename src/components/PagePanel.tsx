import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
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
  CHROME_HEIGHT,
  PAGE_WIDTH,
  RAIL_WIDTH,
  TAG_GAP,
  TAG_HEIGHT,
  TAG_WIDTH,
} from '../../shared/types';
import { chromeUrlParts } from '../../shared/url';
import { railTags } from '../lib/layout';
import type { TargetLookup } from '../lib/mapState';
import { Icon, Spinner, type IconName } from './Icons';
import { PagePreview } from './PagePreview';

interface PagePanelProps {
  page: MappedPage;
  position: PagePosition;
  selected: boolean;
  targets: TargetLookup;
  onSelect: (id: string) => void;
  onOpenLink: (page: MappedPage, link: PageLink) => void;
  onPanelHeight: (id: string, height: number) => void;
}

interface SourcePoint {
  linkId: number;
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
        <Icon name={meta.icon} size={22} />
      </div>
      <div className="error-kicker">Page not mapped</div>
      <h3 className="error-title">{meta.title}</h3>
      <p className="error-message">{page.error?.message ?? 'Webmapper could not read this page.'}</p>
      <div className="error-url">{page.url}</div>
      <p className="error-foot">{meta.foot}</p>
    </div>
  );
}

function PagePanelComponent({
  page,
  position,
  selected,
  targets,
  onSelect,
  onOpenLink,
  onPanelHeight,
}: PagePanelProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const [panelHeight, setPanelHeight] = useState(position.height);
  const [sources, setSources] = useState<SourcePoint[]>([]);
  const data = page.data;

  // Measure the untransformed panel height. getBoundingClientRect would include
  // the canvas zoom, so offsetHeight is used instead.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;

    const report = () => {
      const height = Math.round(frame.offsetHeight);
      if (height <= 0) return;
      setPanelHeight(height);
      onPanelHeight(page.id, height);
    };

    report();
    const observer = new ResizeObserver(report);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [page.id, onPanelHeight]);

  const measureSources = useCallback(() => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    const sheetRect = sheet.getBoundingClientRect();
    const scale = sheetRect.width / PAGE_WIDTH;
    if (!(scale > 0)) return;

    const next: SourcePoint[] = [];
    const seenLinks = new Set<number>();
    const linkElements = sheet.querySelectorAll<HTMLElement>('[data-link-id]');
    for (const el of linkElements) {
      const linkId = Number(el.dataset.linkId);
      if (!Number.isInteger(linkId) || seenLinks.has(linkId)) continue;
      const rects = Array.from(el.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
      if (rects.length === 0) continue;
      seenLinks.add(linkId);
      const rect = rects[0];
      next.push({
        linkId,
        x: RAIL_WIDTH + (rect.left + rect.width / 2 - sheetRect.left) / scale,
        y: CHROME_HEIGHT + (rect.top + rect.height / 2 - sheetRect.top) / scale,
      });
    }
    setSources(next);
  }, []);

  useLayoutEffect(() => {
    if (!data) {
      setSources([]);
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
  }, [data, panelHeight, measureSources]);

  const chrome = chromeUrlParts(page.url);
  const tags = data ? railTags(data, panelHeight) : { internal: [], external: [] };

  const tagTargets = new Map<number, { centerY: number; side: 'left' | 'right'; tipX: number }>();
  for (const tag of tags.external) {
    tagTargets.set(tag.link.id, { centerY: tag.centerY, side: 'left', tipX: TAG_WIDTH });
  }
  for (const tag of tags.internal) {
    tagTargets.set(tag.link.id, {
      centerY: tag.centerY,
      side: 'right',
      tipX: RAIL_WIDTH + PAGE_WIDTH + TAG_GAP,
    });
  }

  const arrows = data
    ? sources.flatMap((source, sourceIndex) => {
        const link = data.links[source.linkId];
        const target = tagTargets.get(source.linkId);
        if (!link || !target) return [];
        const dir = target.side === 'right' ? 1 : -1;
        const tipX = target.tipX;
        const lineEndX = tipX - dir * 6;
        const ty = target.centerY;
        const dx = Math.abs(lineEndX - source.x);
        const pull = Math.max(24, Math.min(108, dx * 0.3));
        const c1x = source.x + dir * Math.min(pull, Math.max(18, dx * 0.24));
        const c2x = lineEndX - dir * Math.min(pull, Math.max(18, dx * 0.24));
        const path = `M ${source.x.toFixed(1)} ${source.y.toFixed(1)} C ${c1x.toFixed(1)} ${source.y.toFixed(1)}, ${c2x.toFixed(1)} ${ty.toFixed(1)}, ${lineEndX.toFixed(1)} ${ty.toFixed(1)}`;
        const head = `M ${tipX.toFixed(1)} ${ty.toFixed(1)} L ${(tipX - dir * 7).toFixed(1)} ${(ty - 3.5).toFixed(1)} L ${(tipX - dir * 7).toFixed(1)} ${(ty + 3.5).toFixed(1)} Z`;
        return [
          {
            key: `${source.linkId}-${sourceIndex}`,
            path,
            head,
            external: link.external,
          },
        ];
      })
    : [];

  const renderTag = (link: PageLink, centerY: number, side: 'left' | 'right') => {
    const state = stateForLink(link, targets);
    const style: CSSProperties = {
      top: centerY - TAG_HEIGHT / 2,
      ...(side === 'left' ? { left: -RAIL_WIDTH } : { left: PAGE_WIDTH + TAG_GAP }),
      width: TAG_WIDTH,
      height: TAG_HEIGHT,
    };
    const stateIcon =
      state.status === 'fetching' ? (
        <Spinner size={11} />
      ) : state.status === 'mapped' ? (
        <Icon name="check" size={11} />
      ) : state.status === 'error' ? (
        <Icon name="alert" size={11} />
      ) : state.status === 'queued' ? (
        <Icon name="clock" size={11} />
      ) : (
        <Icon name="plus" size={11} />
      );

    return (
      <button
        key={link.id}
        type="button"
        className={`link-tag is-${link.external ? 'external' : 'internal'} is-${state.status}${selected ? ' on-selected' : ''}`}
        style={style}
        title={`${link.external ? 'External' : 'Internal'} link — ${link.url}`}
        aria-label={`${link.nodeLabel}. ${link.external ? 'External' : 'Internal'} link. ${statusWord(state)}. ${link.url}`}
        onClick={(event) => {
          event.stopPropagation();
          onOpenLink(page, link);
        }}
      >
        <span className="tag-mark" aria-hidden="true">
          <Icon name={link.external ? 'external' : 'internal'} size={11} />
        </span>
        <span className="tag-label">{link.nodeLabel}</span>
        <span className="tag-state" aria-hidden="true">
          {stateIcon}
        </span>
      </button>
    );
  };

  const overlayWidth = PAGE_WIDTH + RAIL_WIDTH * 2;
  const frameStyle = data ? { minHeight: Math.max(280, CHROME_HEIGHT + 56 + Math.max(tags.internal.length, tags.external.length) * 28) } : undefined;

  return (
    <div
      className={`page-panel${selected ? ' is-selected' : ''}${page.status === 'error' ? ' is-error' : ''}`}
      style={{ left: position.x, top: position.y, width: PAGE_WIDTH }}
      data-page-id={page.id}
    >
      <div className="page-frame" ref={frameRef} style={frameStyle}>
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
            {page.status === 'error' ? <Icon name="alert" size={13} /> : chrome.host.slice(0, 1).toUpperCase()}
          </span>
          <span className="chrome-url">
            <span className="chrome-host">{chrome.host}</span>
            <span className="chrome-path">{chrome.path || '/'}</span>
          </span>
          <span className="chrome-index" aria-hidden="true">
            {String(page.order + 1).padStart(2, '0')}
          </span>
        </button>

        {page.status === 'ok' && data ? (
          <div
            className="sheet"
            ref={sheetRef}
            onClick={(event) => {
              const target = event.target as HTMLElement | null;
              if (target && target.closest('a, button')) return;
              onSelect(page.id);
            }}
          >
            <PagePreview page={page} onOpenLink={onOpenLink} />
          </div>
        ) : (
          <ErrorCard page={page} />
        )}
      </div>

      {data ? (
        <svg
          className="link-arrows"
          style={{ left: -RAIL_WIDTH, top: 0 }}
          width={overlayWidth}
          height={panelHeight}
          viewBox={`0 0 ${overlayWidth} ${panelHeight}`}
          aria-hidden="true"
          focusable="false"
        >
          {arrows.map((arrow) => (
            <g key={arrow.key} className={`link-arrow ${arrow.external ? 'is-external' : 'is-internal'}`}>
              <path d={arrow.path} />
              <path d={arrow.head} className="link-arrow-head" />
            </g>
          ))}
        </svg>
      ) : null}

      {data
        ? tags.external.map((tag) => renderTag(tag.link, tag.centerY, 'left'))
        : null}
      {data
        ? tags.internal.map((tag) => renderTag(tag.link, tag.centerY, 'right'))
        : null}
    </div>
  );
}

export const PagePanel = memo(PagePanelComponent);
