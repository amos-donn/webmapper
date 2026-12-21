import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type {
  ApiErrorCode,
  CardDisplay,
  LinkTargetState,
  MappedPage,
  PageLink,
  PagePosition,
} from '../../shared/types';
import {
  CARD_HEIGHT,
  CARD_LARGE_WIDTH,
  CARD_WIDTH,
  CHROME_HEIGHT,
  COMPACT_CARD_HEIGHT,
  RAIL_GAP,
  RAIL_WIDTH,
  RENDER_VIEWPORT_WIDTH,
  TAG_HEIGHT,
  TAG_MAX_WIDTH,
  TAG_WIDTH,
} from '../../shared/types';
import { chromeUrlParts, formatNumber } from '../../shared/url';
import {
  cardHeightForData,
  mappedLinkIds,
  railLayout,
  railWidthForData,
  type RailTag,
} from '../lib/layout';
import {
  EMPTY_MEASURE,
  measurePageLinks,
  type MeasureResult,
  type RawLinkBoxes,
  type RawTextRect,
} from '../lib/measurePage';
import { fmt } from '../lib/format';
import { assignLaneLevels, roundedPolyline } from '../lib/path';
import type { TargetLookup } from '../lib/mapState';
import type { RenderFallback } from '../lib/settings';
import { EMPTY_PAGE_NOTE, pageHasNoText } from '../lib/pageText';
import { parseScriptFrameMessage, type ScriptFrameContent } from '../lib/scriptFrame';
import { Icon, Spinner, type IconName } from './Icons';

type DetailLevel = 'full' | 'low' | 'culled';

// Re-entering cards get their link boxes back without rebuilding the offscreen
// measurement frame. Keep the newest entries and drop the oldest.
interface CachedMeasure {
  html: string;
  result: MeasureResult;
}
const measureCache = new Map<string, CachedMeasure>();
const MEASURE_CACHE_LIMIT = 24;
function rememberMeasure(key: string, html: string, result: MeasureResult): void {
  if (measureCache.size >= MEASURE_CACHE_LIMIT && !measureCache.has(key)) {
    const oldest = measureCache.keys().next().value;
    if (oldest !== undefined) measureCache.delete(oldest);
  }
  measureCache.set(key, { html, result });
}

interface PagePanelProps {
  page: MappedPage;
  position: PagePosition;
  selected: boolean;
  expanded: boolean;
  enlarged: boolean;
  fullscreen?: boolean;
  showAllArrows: boolean;
  showRails: boolean;
  cameraScale: number;
  detailLevel: DetailLevel;
  lowZoomShowHost: boolean;
  familyState: 'family' | 'dim' | null;
  cardDisplay: CardDisplay;
  renderFallback: RenderFallback;
  scriptsOff: boolean;
  cloudMode: boolean;
  cloudRevealed: boolean;
  renderActive: boolean;
  retrying: boolean;
  targets: TargetLookup;
  boxes: RawLinkBoxes;
  onBoxes: (pageId: string, boxes: RawLinkBoxes) => void;
  onReveal: (id: string) => void;
  onScriptContent: (pageId: string, content: ScriptFrameContent) => void;
  onSelect: (id: string) => void;
  onOpenLink: (page: MappedPage, link: PageLink) => void;
  onToggleExpand: (id: string) => void;
  onToggleEnlarge: (id: string) => void;
  onOpenInspectorList: (id: string) => void;
  onFocusCard: (id: string) => void;
  onRetryPage: (id: string) => void;
}

interface BoxView {
  key: string;
  linkId: number;
  external: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  blockId: number | null;
}

interface ArrowView {
  key: string;
  linkId: number;
  number: number;
  external: boolean;
  path: string;
  head: string;
}

interface BadgeView {
  linkId: number;
  number: number;
  external: boolean;
  anchorX: number;
  anchorY: number;
  cx: number;
  cy: number;
  box: BoxView;
  moved: boolean;
  size: number;
  fontSize: number;
  ring: number;
  left: number;
  top: number;
  lineY: number;
}

interface BoxRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface TextObstacle extends BoxRect {
  ownerLinkId: number | null;
  blockId: number | null;
}

const TURN_RADIUS = 4.5;
const LANE_MARGIN = 4;
const LANE_STEP_MAX = 4;
const TIE_SPACING = 3.2;
const TIE_OFFSET_MAX = 5.5;
const BADGE_SIZE = 14;
const BADGE_RING = 2;
const BADGE_LEFT_GAP = 4;
const BADGE_MIN_SCREEN = 14;
const BADGE_MIN_SCREEN_GAP = 4;
const BADGE_MAX_OFFSET = 4;
const BADGE_NARROW_PAD = 8;
const BADGE_TOP_RIGHT_GAP = 2;
const BADGE_MAX_PER_CARD = 40;
const BADGE_HIDE_SCALE = 0.55;
const ARROW_HEAD_LENGTH = 7;
const ARROW_HEAD_HALF = 3.4;

function overlap(a: BoxRect, b: BoxRect): boolean {
  return (
    a.x1 < b.x2 - 0.05 &&
    a.x2 > b.x1 + 0.05 &&
    a.y1 < b.y2 - 0.05 &&
    a.y2 > b.y1 + 0.05
  );
}

function stateForLink(link: PageLink, targets: TargetLookup): LinkTargetState {
  const mapped = targets.mapped.get(link.url);
  if (mapped) {
    return { status: mapped.status === 'ok' ? 'mapped' : 'error', pageId: mapped.pageId };
  }
  if (targets.fetchingUrls.has(link.url)) return { status: 'fetching' };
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
  redirects: {
    title: 'Too many redirects',
    icon: 'alert',
    foot: 'The address redirected too many times. Try a direct link instead.',
  },
  blocked: {
    title: 'Refused by the site',
    icon: 'ban',
    foot: 'No workaround was attempted. Try a different link or site.',
  },
  rate_limited: {
    title: 'Site is rate limiting readers (HTTP 429)',
    icon: 'alert',
    foot: 'Webmapper stopped instead of retrying. Try again later or open the live page.',
  },
  site_error: {
    title: 'Site returned an error page',
    icon: 'alert',
    foot: 'Webmapper stopped instead of showing the site error page.',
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
  worker: {
    title: "Webmapper's Worker had a problem",
    icon: 'alert',
    foot: 'This is not the site. Try again in a moment or open the page in your browser.',
  },
  offline: {
    title: 'Not saved offline',
    icon: 'ban',
    foot: 'Offline is on. This page is not saved in this browser.',
  },
  parse: {
    title: 'HTML could not be read',
    icon: 'alert',
    foot: 'The page may be broken or use an unusual format.',
  },
};

function CompactPageBody({
  page,
  empty,
  scriptFailed,
  retrying,
  onRetry,
}: {
  page: MappedPage;
  empty: boolean;
  scriptFailed?: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  if (page.status === 'loading') {
    return (
      <div
        className="compact-body loading-body"
        data-compact-body="loading"
        data-loading-body="true"
        role="status"
        aria-live="polite"
      >
        <div className="loading-body-row">
          <Spinner size={17} />
          <div>
            <h3 className="compact-title loading-title">Reading {chromeUrlParts(page.url).host}</h3>
            <p className="compact-line" data-compact-reason="true">
              Fetching the HTML and finding its links.
            </p>
          </div>
        </div>
      </div>
    );
  }
  const code = page.error?.code ?? 'http_error';
  const heading = scriptFailed
    ? 'Needs scripts'
    : empty
      ? 'This page has no readable text'
      : ERROR_META[code].title;
  const line = scriptFailed
    ? 'Needs scripts, cannot render here. Open the page in a new tab to read it.'
    : empty
      ? 'The map reads the page HTML only.'
      : `The map could not reach this page. ${page.error?.message ?? 'Webmapper could not read this page.'}`;
  return (
    <div
      className="compact-body"
      data-compact-body={scriptFailed ? 'script' : empty ? 'empty' : 'error'}
    >
      <h3 className="compact-title">{heading}</h3>
      <p className="compact-line" data-compact-reason="true">
        {line}
      </p>
      {page.status === 'error' ? (
        <div className="compact-actions">
          <a
            className="compact-open"
            href={page.url}
            target="_blank"
            rel="noopener noreferrer"
            data-compact-open="true"
            onClick={(event) => event.stopPropagation()}
          >
            Open page ↗
          </a>
          <button
            type="button"
            className="compact-open compact-retry"
            data-retry-page="true"
            disabled={retrying}
            onClick={(event) => {
              event.stopPropagation();
              onRetry();
            }}
          >
            {retrying ? <Spinner size={11} /> : null}
            <span>{retrying ? 'Trying again…' : 'Try again'}</span>
          </button>
        </div>
      ) : (
        <a
          className="compact-open"
          href={page.url}
          target="_blank"
          rel="noopener noreferrer"
          data-compact-open="true"
        >
          Open page ↗
        </a>
      )}
    </div>
  );
}

function RenderFailedBody({
  page,
  renderFallback,
  retrying,
  onRetry,
}: {
  page: MappedPage;
  renderFallback: RenderFallback;
  retrying: boolean;
  onRetry: () => void;
}) {
  const title = page.data?.title || chromeUrlParts(page.url).host;
  return (
    <div
      className="compact-body render-fallback-body"
      data-compact-body="render"
      data-render-fallback="true"
    >
      <h3 className="compact-title">{title}</h3>
      <p className="compact-line compact-render-url">{page.url}</p>
      <div className="render-fallback-actions">
        <a
          className="compact-open"
          href={page.url}
          target="_blank"
          rel="noopener noreferrer"
          data-compact-open="true"
          onClick={(event) => event.stopPropagation()}
        >
          Open page ↗
        </a>
        {renderFallback === 'retry' ? (
          <button
            type="button"
            className="compact-open compact-retry"
            data-retry-page="true"
            disabled={retrying}
            onClick={(event) => {
              event.stopPropagation();
              onRetry();
            }}
          >
            {retrying ? <Spinner size={11} /> : null}
            <span>{retrying ? 'Trying again…' : 'Try again'}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

function RestoredMissingBody({ page }: { page: MappedPage }) {
  const title = page.data?.title || chromeUrlParts(page.url).host;
  return (
    <div
      className="compact-body restored-missing-body"
      data-compact-body="restored"
      data-restored-missing="true"
    >
      <h3 className="compact-title">{title}</h3>
      <p className="compact-line" data-compact-reason="true">
        This older saved card has no page content. Open the page to read it.
      </p>
      <a
        className="compact-open"
        href={page.url}
        target="_blank"
        rel="noopener noreferrer"
        data-compact-open="true"
      >
        Open page ↗
      </a>
    </div>
  );
}

function LowZoomPage({
  page,
  position,
  selected,
  showHost,
  onSelect,
}: {
  page: MappedPage;
  position: PagePosition;
  selected: boolean;
  showHost: boolean;
  onSelect: (id: string) => void;
}) {
  const chrome = chromeUrlParts(page.url);
  const label = `${String(page.order + 1).padStart(2, '0')} ${chrome.host}${chrome.path || ''}`;
  return (
    <div
      className={`page-panel is-low-zoom${selected ? ' is-selected' : ''}${
        page.status === 'error' ? ' is-error' : ''
      }`}
      style={{
        left: position.x,
        top: position.y,
        width: position.width || CARD_WIDTH,
        height: position.height || CARD_HEIGHT,
      }}
      data-page-id={page.id}
      data-depth={position.col}
      data-layout-row={position.row}
      data-layout-column={position.column}
      data-rail-extent={position.railExtent}
      data-low-zoom="true"
      data-card-number={page.order + 1}
      onClick={(event) => {
        event.stopPropagation();
        onSelect(page.id);
      }}
    >
      <span className="lowzoom-frame" aria-hidden="true" />
      <span className="lowzoom-label" title={`${page.order + 1} · ${chrome.host}${chrome.path || '/'}`}>
        <span className="lowzoom-num">{String(page.order + 1).padStart(2, '0')}</span>
        {showHost ? <span className="lowzoom-host">{chrome.host}</span> : null}
      </span>
      <span className="sr-only">{label}</span>
    </div>
  );
}

function CulledPage({
  page,
  position,
  selected,
}: {
  page: MappedPage;
  position: PagePosition;
  selected: boolean;
}) {
  return (
    <div
      className={`page-panel is-culled${selected ? ' is-selected' : ''}${
        page.status === 'error' ? ' is-error' : ''
      }`}
      style={{
        left: position.x,
        top: position.y,
        width: position.width || CARD_WIDTH,
        height: position.height || CARD_HEIGHT,
      }}
      data-page-id={page.id}
      data-depth={position.col}
      data-layout-row={position.row}
      data-layout-column={position.column}
      data-rail-extent={position.railExtent}
      data-culled="true"
    >
      <span className="culled-frame" aria-hidden="true" />
    </div>
  );
}

function PagePanelComponent({
  page,
  position,
  selected,
  expanded,
  enlarged,
  fullscreen = false,
  showAllArrows,
  showRails,
  cameraScale,
  familyState,
  cardDisplay,
  renderFallback,
  scriptsOff,
  cloudMode,
  cloudRevealed,
  renderActive,
  retrying,
  targets,
  boxes,
  onBoxes,
  onReveal,
  onScriptContent,
  onSelect,
  onOpenLink,
  onToggleExpand,
  onToggleEnlarge,
  onOpenInspectorList,
  onFocusCard,
  onRetryPage,
}: PagePanelProps) {
  const [hotLinkId, setHotLinkId] = useState<number | null>(null);
  const [textRects, setTextRects] = useState<RawTextRect[]>([]);
  const [renderFailed, setRenderFailed] = useState(false);
  const [scriptStatus, setScriptStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const scriptIframeRef = useRef<HTMLIFrameElement>(null);
  const loadingPage = page.status === 'loading';
  const data = page.status === 'ok' ? page.data : undefined;
  const hasLinks = Boolean(data && data.links.length > 0);
  // Older snapshots stored only links. They truly have no page content to
  // render, so they use a quiet compact card instead of a link-list sheet.
  const restoredMissing = Boolean(
    page.restored && data && !data.renderHtml && data.blocks.length === 0,
  );
  const emptyPage = Boolean(data && !restoredMissing && pageHasNoText(data));
  // Scripts off shows the reader view from the cleaned HTML and its own styles.
  const scriptPage = Boolean(data && data.needsScripts && !scriptsOff);
  // Prefer the live page in its own sandboxed origin when the site allows
  // framing. Only fall back to the opaque-origin snapshot when framing is
  // blocked and the page's scripts are self-contained (inline).
  const scriptRoute: 'srcdoc' | 'src' | null =
    data && data.frameBlocked === false
      ? 'src'
      : data?.scriptHtml
        ? 'srcdoc'
        : null;
  const scriptActive = Boolean(data && scriptPage && renderActive);
  const scriptFallback = Boolean(
    scriptActive && (scriptStatus === 'failed' || !scriptRoute),
  );
  // Scripts off keeps the cleaned HTML reader visible even when the page has little text.
  const plainEmptyCompact =
    !data || (emptyPage && !hasLinks && !scriptPage && !(scriptsOff && Boolean(data?.renderHtml)));
  const compactPage = loadingPage || plainEmptyCompact || scriptFallback;
  const compactLayout = compactPage || restoredMissing;
  const railWidth = data ? railWidthForData(data) : position.railWidth || RAIL_WIDTH;
  const tagWidth = Math.min(TAG_MAX_WIDTH, Math.max(TAG_WIDTH, railWidth - RAIL_GAP));
  const cardWidth = fullscreen
    ? position.width
    : enlarged && !compactLayout
      ? CARD_LARGE_WIDTH
      : CARD_WIDTH;
  const cardHeight = fullscreen
    ? position.height
    : compactLayout
      ? COMPACT_CARD_HEIGHT
      : data
        ? cardHeightForData(data, expanded, enlarged)
        : COMPACT_CARD_HEIGHT;
  const contentHeight = Math.max(80, cardHeight - CHROME_HEIGHT);
  const displayRails = showRails && !compactLayout && renderActive;
  const emptyEligible = Boolean(data && emptyPage && !scriptPage && cameraScale >= 0.8);
  const [emptyNoteFits, setEmptyNoteFits] = useState(true);
  const headerRef = useRef<HTMLDivElement>(null);
  const chromeSelectRef = useRef<HTMLButtonElement>(null);
  const emptyProbeRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    if (!emptyEligible) return;
    const header = headerRef.current;
    const select = chromeSelectRef.current;
    const probe = emptyProbeRef.current;
    if (!header || !select || !probe) {
      setEmptyNoteFits(false);
      return;
    }
    const measure = () => {
      const headerStyle = getComputedStyle(header);
      const inner =
        header.clientWidth -
        (parseFloat(headerStyle.paddingLeft) || 0) -
        (parseFloat(headerStyle.paddingRight) || 0);
      const gap = parseFloat(headerStyle.columnGap) || 0;
      const others = Array.from(header.children).filter(
        (child) => child !== select && child !== probe,
      ) as HTMLElement[];
      const othersWidth = others.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0);
      const selectAvailable = inner - othersWidth - gap * others.length;
      const glyph = select.querySelector('.chrome-glyph');
      const glyphWidth = glyph ? glyph.getBoundingClientRect().width : 0;
      const selectGap = parseFloat(getComputedStyle(select).columnGap) || 7;
      const noteWidth = probe.getBoundingClientRect().width + 8;
      const selectNeeded = glyphWidth + selectGap + 84 + selectGap + noteWidth;
      setEmptyNoteFits(selectAvailable >= selectNeeded);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [emptyEligible, data, page.status, page.order, page.url, cameraScale]);
  const scale = cardWidth / RENDER_VIEWPORT_WIDTH;
  const viewportHeight = Math.max(120, Math.ceil(contentHeight / scale));

  const mappedIds = useMemo(() => {
    if (!data) return new Set<number>();
    return mappedLinkIds(data, targets.mapped);
  }, [data, targets.mapped]);

  const rail = useMemo(
    () =>
      data
        ? railLayout(data, expanded, mappedIds, boxes)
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
    [data, expanded, mappedIds, boxes],
  );

  const renderHtml = data?.renderHtml ?? '';

  useEffect(() => {
    setRenderFailed(false);
    if (!renderActive || scriptPage || !renderHtml) {
      setTextRects([]);
      onBoxes(page.id, {});
      return;
    }
    const cacheKey = `${page.id}:${viewportHeight}`;
    const cached = measureCache.get(cacheKey);
    if (cached && cached.html === renderHtml) {
      measureCache.delete(cacheKey);
      measureCache.set(cacheKey, cached);
      onBoxes(page.id, cached.result.boxes);
      setTextRects(cached.result.textRects);
      setRenderFailed(!cached.result.hasContent);
      return;
    }
    let active = true;
    setTextRects([]);
    onBoxes(page.id, {});
    const handle = measurePageLinks(renderHtml, RENDER_VIEWPORT_WIDTH, viewportHeight);
    void handle.promise.then((next) => {
      if (!active) return;
      if (next !== EMPTY_MEASURE) rememberMeasure(cacheKey, renderHtml, next);
      onBoxes(page.id, next.boxes);
      setTextRects(next.textRects);
      setRenderFailed(!next.hasContent);
    });
    return () => {
      active = false;
      handle.cancel();
    };
  }, [renderHtml, viewportHeight, page.id, onBoxes, renderActive, scriptPage]);

  // Script-built pages run only inside a sandboxed frame (never in the app
  // document). The snapshot route reports readiness and links one way; the
  // direct route reports only load or timeout.
  useEffect(() => {
    if (!scriptActive) {
      setScriptStatus('loading');
      return;
    }
    if (!scriptRoute) {
      setScriptStatus('failed');
      return;
    }
    setScriptStatus('loading');
  }, [scriptActive, scriptRoute, page.id]);

  useEffect(() => {
    if (!scriptActive || scriptStatus !== 'loading' || !scriptRoute) return;
    const timer = window.setTimeout(() => {
      setScriptStatus((current) => (current === 'loading' ? 'failed' : current));
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [scriptActive, scriptStatus, scriptRoute, page.id]);

  useEffect(() => {
    if (!scriptActive || scriptRoute !== 'srcdoc') return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== scriptIframeRef.current?.contentWindow) return;
      const message = parseScriptFrameMessage(event.data);
      if (!message) return;
      if (message.phase === 'ready') {
        setScriptStatus('ready');
        onScriptContent(page.id, {
          title: message.title,
          text: message.text,
          links: message.links,
        });
      } else {
        setScriptStatus((current) => (current === 'ready' ? current : 'failed'));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [scriptActive, scriptRoute, page.id, onScriptContent]);

  const fallbackPage =
    Boolean(renderHtml) && !compactLayout && !scriptPage && renderFailed && renderActive;
  const cloudPlaceholder = Boolean(
    data && !compactLayout && !fallbackPage && cloudMode && !cloudRevealed,
  );
  // A live page in its own cross-origin frame keeps its real origin so its
  // module scripts and styles load. It is still cross-origin from Webmapper
  // and cannot touch the app. Never combine allow-same-origin with srcdoc.
  let directFrameSandbox = 'allow-scripts';
  if (data) {
    try {
      if (new URL(data.url).origin !== window.location.origin) {
        directFrameSandbox = 'allow-scripts allow-same-origin';
      }
    } catch {
      directFrameSandbox = 'allow-scripts';
    }
  }

  const linkById = useMemo(() => {
    const map = new Map<number, PageLink>();
    if (data) for (const link of data.links) map.set(link.id, link);
    return map;
  }, [data]);

  const boxViews = useMemo<BoxView[]>(() => {
    if (!data) return [];
    const views: BoxView[] = [];
    let counter = 0;
    for (const [idText, list] of Object.entries(boxes)) {
      const linkId = Number(idText);
      const link = linkById.get(linkId);
      if (!link) continue;
      for (const box of list) {
        const x1 = Math.max(0, box.x * scale);
        const y1 = Math.max(0, box.y * scale);
        const x2 = Math.min(cardWidth, (box.x + box.width) * scale);
        const y2 = Math.min(contentHeight, (box.y + box.height) * scale);
        if (x2 - x1 < 1.5 || y2 - y1 < 1.5) continue;
        counter += 1;
        views.push({
          key: `${linkId}-${counter}`,
          linkId,
          external: link.external,
          x: x1,
          y: y1,
          width: x2 - x1,
          height: y2 - y1,
          blockId: box.blockId ?? null,
        });
      }
    }
    return views;
  }, [boxes, data, linkById, scale, cardWidth, contentHeight]);

  const targetBoxByLink = useMemo(() => {
    const map = new Map<number, BoxView>();
    for (const box of boxViews) {
      if (!map.has(box.linkId)) map.set(box.linkId, box);
    }
    return map;
  }, [boxViews]);

  const overlayWidth = cardWidth + railWidth * 2;

  const textObstacles = useMemo<TextObstacle[]>(() => {
    if (!data) return [];
    const rects: TextObstacle[] = [];
    for (const rect of textRects) {
      const x1 = Math.max(0, rect.x * scale);
      const y1 = Math.max(0, rect.y * scale);
      const x2 = Math.min(cardWidth, (rect.x + rect.width) * scale);
      const y2 = Math.min(contentHeight, (rect.y + rect.height) * scale);
      if (x2 - x1 < 0.5 || y2 - y1 < 0.5) continue;
      rects.push({
        x1,
        y1,
        x2,
        y2,
        ownerLinkId: rect.ownerLinkId ?? null,
        blockId: rect.blockId ?? null,
      });
    }
    return rects;
  }, [data, textRects, scale, cardWidth, contentHeight]);

  const badgeViews = useMemo<BadgeView[]>(() => {
    // A rail that is not shown hides its badges completely. The same applies
    // once the map is zoomed out past the readable badge floor.
    if (!data || !displayRails || cameraScale < BADGE_HIDE_SCALE) return [];

    const size = Math.max(BADGE_SIZE, BADGE_MIN_SCREEN / cameraScale);
    const fontSize = (size / BADGE_SIZE) * 10;
    const ring = Math.max(BADGE_RING, (BADGE_RING * size) / BADGE_SIZE);
    const screenGap = BADGE_MIN_SCREEN_GAP / cameraScale;
    const narrowLimit = (size * cameraScale + BADGE_NARROW_PAD) / cameraScale;
    const minLeft = ring + 0.05;
    const maxLeft = Math.max(minLeft, cardWidth - size - ring - 0.05);
    const minTop = ring + 0.05;
    const maxTop = Math.max(minTop, contentHeight - size - ring - 0.05);

    const placed: BadgeView[] = [];
    const placedRects: BoxRect[] = [];

    // Index text obstacles in a coarse grid. Pages with many links and many
    // text lines otherwise scan every text rectangle for every badge spot.
    const CELL = 48;
    const gridW = Math.max(1, Math.ceil(cardWidth / CELL));
    const gridH = Math.max(1, Math.ceil(contentHeight / CELL));
    const grid: number[][] = Array.from({ length: gridW * gridH }, () => []);
    for (let i = 0; i < textObstacles.length; i += 1) {
      const text = textObstacles[i];
      const x1 = Math.max(0, Math.min(gridW - 1, Math.floor(text.x1 / CELL)));
      const x2 = Math.max(0, Math.min(gridW - 1, Math.floor(text.x2 / CELL)));
      const y1 = Math.max(0, Math.min(gridH - 1, Math.floor(text.y1 / CELL)));
      const y2 = Math.max(0, Math.min(gridH - 1, Math.floor(text.y2 / CELL)));
      for (let gy = y1; gy <= y2; gy += 1) {
        for (let gx = x1; gx <= x2; gx += 1) {
          grid[gy * gridW + gx].push(i);
        }
      }
    }
    const seenStamp = new Int32Array(textObstacles.length);
    let stamp = 0;

    const fitsAt = (
      x: number,
      y: number,
      ownLinkId: number,
      ownBlockId: number | null,
    ): boolean => {
      if (x < minLeft - 0.05 || x > maxLeft + 0.05 || y < minTop - 0.05 || y > maxTop + 0.05) {
        return false;
      }
      const rect: BoxRect = { x1: x, y1: y, x2: x + size, y2: y + size };
      const outer: BoxRect = {
        x1: x - ring,
        y1: y - ring,
        x2: x + size + ring,
        y2: y + size + ring,
      };
      // A badge may overlap its own link text and non-link text in its own
      // paragraph. It may never cover another link's text or another paragraph.
      if (textObstacles.length > 0) {
        const x1 = Math.max(0, Math.min(gridW - 1, Math.floor(outer.x1 / CELL)));
        const x2 = Math.max(0, Math.min(gridW - 1, Math.floor(outer.x2 / CELL)));
        const y1 = Math.max(0, Math.min(gridH - 1, Math.floor(outer.y1 / CELL)));
        const y2 = Math.max(0, Math.min(gridH - 1, Math.floor(outer.y2 / CELL)));
        stamp += 1;
        for (let gy = y1; gy <= y2; gy += 1) {
          for (let gx = x1; gx <= x2; gx += 1) {
            const bucket = grid[gy * gridW + gx];
            for (let k = 0; k < bucket.length; k += 1) {
              const index = bucket[k];
              if (seenStamp[index] === stamp) continue;
              seenStamp[index] = stamp;
              const text = textObstacles[index];
              if (text.ownerLinkId === ownLinkId) continue;
              if (
                text.ownerLinkId == null &&
                ownBlockId != null &&
                text.blockId === ownBlockId
              ) {
                continue;
              }
              if (overlap(outer, text)) return false;
            }
          }
        }
      }
      // Hard gap: two badges stay at least 4 px apart on screen.
      for (const other of placedRects) {
        if (
          rect.x1 < other.x2 + screenGap - 0.05 &&
          rect.x2 > other.x1 - screenGap + 0.05 &&
          rect.y1 < other.y2 + screenGap - 0.05 &&
          rect.y2 > other.y1 - screenGap + 0.05
        ) {
          return false;
        }
      }
      return true;
    };

    const withBoxes = [...data.links]
      .map((link) => ({ link, box: targetBoxByLink.get(link.id) }))
      .filter((entry): entry is { link: PageLink; box: BoxView } => Boolean(entry.box));
    const orderedLinks = [...withBoxes].sort(
      (a, b) => a.link.number - b.link.number || a.link.id - b.link.id,
    );

    for (const { link, box } of orderedLinks) {
      if (placed.length >= BADGE_MAX_PER_CARD) break;
      const narrow = box.width < narrowLimit;
      const lineLocalY = box.y + box.height / 2;
      const rawTop = lineLocalY - size / 2;
      const centeredTop = Math.min(maxTop, Math.max(minTop, rawTop));
      const centeredFits =
        Math.abs(centeredTop + size / 2 - lineLocalY) <= BADGE_MAX_OFFSET;
      const topTop = Math.min(maxTop, Math.max(minTop, box.y));
      const bottomTop = Math.min(maxTop, Math.max(minTop, box.y + box.height - size));
      const topFits = Math.abs(topTop + size / 2 - lineLocalY) <= BADGE_MAX_OFFSET;
      const bottomFits =
        Math.abs(bottomTop + size / 2 - lineLocalY) <= BADGE_MAX_OFFSET;
      const candidates: Array<{ x: number; y: number }> = [];
      if (narrow) {
        // Narrow link text keeps the clear top-right margin when it exists.
        candidates.push({ x: box.x + box.width + ring + BADGE_TOP_RIGHT_GAP, y: box.y });
        if (centeredFits) {
          candidates.push({ x: box.x, y: centeredTop });
          candidates.push({ x: box.x + box.width - size, y: centeredTop });
        }
      } else if (centeredFits) {
        // Prefer the clear margin just left of the link on its line.
        candidates.push({ x: box.x - BADGE_LEFT_GAP - size, y: centeredTop });
        candidates.push({ x: box.x, y: centeredTop });
        candidates.push({ x: box.x + box.width - size, y: centeredTop });
      }
      if (topFits) {
        candidates.push({ x: box.x, y: topTop });
      }
      if (bottomFits) {
        candidates.push({ x: box.x, y: bottomTop });
      }
      if (topFits) {
        candidates.push({ x: box.x + box.width - size, y: topTop });
      }
      if (bottomFits) {
        candidates.push({ x: box.x + box.width - size, y: bottomTop });
      }
      let chosen: { x: number; y: number } | null = null;
      for (const candidate of candidates) {
        if (fitsAt(candidate.x, candidate.y, link.id, box.blockId)) {
          chosen = candidate;
          break;
        }
      }
      if (!chosen) continue;

      placedRects.push({
        x1: chosen.x,
        y1: chosen.y,
        x2: chosen.x + size,
        y2: chosen.y + size,
      });
      const rawBoxX = Math.max(0, Math.min(cardWidth, box.x));
      const lineY = CHROME_HEIGHT + lineLocalY;
      const centerX = chosen.x + size / 2;
      const centerY = CHROME_HEIGHT + chosen.y + size / 2;
      placed.push({
        linkId: link.id,
        number: link.number,
        external: link.external,
        anchorX: railWidth + rawBoxX,
        anchorY: lineY,
        cx: railWidth + centerX,
        cy: centerY,
        box,
        moved: false,
        size,
        fontSize,
        ring,
        left: chosen.x,
        top: CHROME_HEIGHT + chosen.y,
        lineY,
      });
    }

    return placed.sort((a, b) => a.number - b.number || a.linkId - b.linkId);
  }, [
    data,
    boxViews,
    targetBoxByLink,
    textObstacles,
    displayRails,
    cameraScale,
    railWidth,
    cardWidth,
    contentHeight,
  ]);

  const badgeByLink = useMemo(() => {
    const map = new Map<number, BadgeView>();
    for (const badge of badgeViews) map.set(badge.linkId, badge);
    return map;
  }, [badgeViews]);

  const arrows = useMemo<ArrowView[]>(() => {
    if (!data) return [];
    const buildSide = (tags: RailTag[], side: 'left' | 'right'): ArrowView[] => {
      const entries: Array<{
        tag: RailTag;
        t: number;
        l: number;
        tx: number;
        sx: number;
      }> = [];
      for (const tag of tags) {
        const badge = badgeByLink.get(tag.link.id);
        const targetBox = badge?.box ?? targetBoxByLink.get(tag.link.id);
        if (!targetBox) continue;
        const external = side === 'left';
        const dir = external ? 1 : -1;
        const sx = external
          ? railWidth - RAIL_GAP
          : railWidth + cardWidth + RAIL_GAP;
        const cy = badge
          ? badge.cy
          : CHROME_HEIGHT + targetBox.y + targetBox.height / 2;
        const tx = badge
          ? badge.cx - dir * (badge.size / 2 + badge.ring)
          : railWidth + (external ? targetBox.x : targetBox.x + targetBox.width);
        const tieRaw = (tag.tieIndex - (tag.tieCount - 1) / 2) * TIE_SPACING;
        const tieOffset = Math.max(-TIE_OFFSET_MAX, Math.min(TIE_OFFSET_MAX, tieRaw));
        const ty = cy + tieOffset;
        entries.push({ tag, t: tag.centerY, l: ty, tx, sx });
      }

      const { levels, trackCount } = assignLaneLevels(
        entries.map((entry) => ({ t: entry.t, l: entry.l })),
      );
      const usable = Math.max(8, RAIL_GAP - LANE_MARGIN * 2);
      const step = trackCount > 1 ? Math.min(LANE_STEP_MAX, usable / (trackCount - 1)) : 0;
      const laneTotal = step * Math.max(0, trackCount - 1);

      return entries.map((entry, index) => {
        const external = side === 'left';
        const dir = external ? 1 : -1;
        const level = levels[index] ?? 0;
        const distanceFromTag = RAIL_GAP / 2 - laneTotal / 2 + level * step;
        const laneX = entry.sx + dir * distanceFromTag;
        const path = roundedPolyline(
          [
            [entry.sx, entry.t],
            [laneX, entry.t],
            [laneX, entry.l],
            [entry.tx, entry.l],
          ],
          TURN_RADIUS,
        );
        const headBase = entry.tx - dir * ARROW_HEAD_LENGTH;
        const head = `M ${fmt(entry.tx)} ${fmt(entry.l)} L ${fmt(headBase)} ${fmt(entry.l - ARROW_HEAD_HALF)} L ${fmt(headBase)} ${fmt(entry.l + ARROW_HEAD_HALF)} Z`;
        return {
          key: `${entry.tag.link.id}`,
          linkId: entry.tag.link.id,
          number: entry.tag.number,
          external,
          path,
          head,
        };
      });
    };
    return [
      ...buildSide(rail.external, 'left'),
      ...buildSide(rail.internal, 'right'),
    ];
  }, [data, rail, badgeByLink, targetBoxByLink, cardWidth, railWidth]);

  const hotTag =
    displayRails && hotLinkId != null
      ? [...rail.external, ...rail.internal].find((tag) => tag.link.id === hotLinkId) ?? null
      : null;
  const hotLink = hotLinkId != null ? linkById.get(hotLinkId) ?? null : null;
  const hotBadge = hotLinkId != null ? badgeByLink.get(hotLinkId) : undefined;
  const hotTarget =
    hotBadge?.box ?? (hotLinkId != null ? targetBoxByLink.get(hotLinkId) : undefined);
  const hotExternal = hotLink?.external ?? false;
  const hasHot = hotLinkId != null && hotLink != null;
  const badgeHasHot = hasHot && Boolean(hotBadge);
  const visibleArrows = !displayRails
    ? []
    : showAllArrows
      ? arrows
      : hasHot
        ? arrows.filter((arrow) => arrow.linkId === hotLinkId)
        : [];

  const railStyle = (centerY: number, side: 'left' | 'right'): CSSProperties => ({
    top: centerY - TAG_HEIGHT / 2,
    left: side === 'left' ? -railWidth : cardWidth + RAIL_GAP,
    width: tagWidth,
    height: TAG_HEIGHT,
  });

  const renderTag = (tag: RailTag, side: 'left' | 'right') => {
    const { link, centerY, number } = tag;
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
        data-link-id={link.id}
        data-link-number={number}
        title={`${link.label} — ${link.url}`}
        aria-label={`Link ${number}: ${link.label}. ${link.external ? 'External' : 'Internal'} link. ${statusWord(state)}. ${link.url}`}
        onMouseEnter={() => setHotLinkId(link.id)}
        onMouseLeave={() => setHotLinkId((current) => (current === link.id ? null : current))}
        onFocus={() => setHotLinkId(link.id)}
        onBlur={() => setHotLinkId((current) => (current === link.id ? null : current))}
        onClick={(event) => {
          event.stopPropagation();
          onOpenLink(page, link);
        }}
      >
        <span className="tag-num" aria-hidden="true">
          {number}
        </span>
        <span className="tag-label">{link.label}</span>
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

  const chrome = chromeUrlParts(page.url);
  const cardTitle = data?.title || chrome.host;
  const showTitle = cardDisplay.title;
  const showUrl = cardDisplay.url;
  const compactLinks = cameraScale < 0.95;
  const showEmptyNote = emptyEligible && emptyNoteFits;
  const showBadgeCount = Boolean(
    data &&
      cardDisplay.links &&
      !compactLayout &&
      badgeViews.length > 0 &&
      badgeViews.length < data.links.length,
  );

  return (
    <div
      className={`page-panel${selected ? ' is-selected' : ''}${page.status === 'error' ? ' is-error' : ''}${
        loadingPage ? ' is-loading' : ''
      }${enlarged ? ' is-enlarged' : ''}${fullscreen ? ' is-fullscreen' : ''}${
        compactLayout ? ' is-compact' : ''
      }${
        restoredMissing ? ' is-restored' : ''
      }${
        familyState === 'dim' ? ' is-dim' : familyState === 'family' ? ' is-family' : ''
      }`}
      style={{ left: position.x, top: position.y, width: cardWidth, height: cardHeight }}
      data-page-id={page.id}
      data-family-highlight={familyState ?? undefined}
      data-depth={position.col}
      data-layout-row={position.row}
      data-layout-column={position.column}
      data-rail-extent={position.railExtent}
      data-empty-page={emptyPage ? 'true' : 'false'}
      data-compact-page={compactLayout ? 'true' : 'false'}
      data-restored-page={restoredMissing ? 'true' : 'false'}
      data-restored-missing={restoredMissing ? 'true' : undefined}
      data-card-title={showTitle ? 'true' : 'false'}
      data-card-url={showUrl ? 'true' : 'false'}
      data-card-links={cardDisplay.links ? 'true' : 'false'}
      data-render-fallback={fallbackPage ? 'true' : undefined}
      data-loading-page={loadingPage ? 'true' : undefined}
      data-page-status={page.status}
      data-script-page={scriptPage ? 'true' : undefined}
      data-script-fallback={scriptFallback ? 'true' : undefined}
      data-script-status={scriptPage ? scriptStatus : undefined}
      data-cloud-placeholder={cloudPlaceholder ? 'true' : undefined}
      data-render-active={renderActive ? 'true' : 'false'}
    >
      <div className="page-frame" style={{ height: cardHeight }}>
        <div
          className="panel-chrome"
          ref={headerRef}
          onDoubleClick={(event) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest('.card-links-btn, .chrome-size')) return;
            event.preventDefault();
            event.stopPropagation();
            onSelect(page.id);
            onFocusCard(page.id);
          }}
        >
          <button
            type="button"
            className="chrome-select"
            ref={chromeSelectRef}
            onClick={(event) => {
              event.stopPropagation();
              onSelect(page.id);
            }}
            aria-pressed={selected}
            title="Select this page"
          >
            <span className="chrome-glyph" aria-hidden="true">
              {loadingPage ? (
                <Spinner size={12} />
              ) : page.status === 'error' ? (
                <Icon name="alert" size={12} />
              ) : (
                chrome.host.slice(0, 1).toUpperCase()
              )}
            </span>
            {loadingPage ? (
              <span className="chrome-stack">
                <span className="chrome-title">Reading {chrome.host}</span>
                <span className="chrome-url">
                  <span className="chrome-path">{chrome.path || '/'}</span>
                </span>
              </span>
            ) : showTitle && showUrl ? (
              <span className="chrome-stack">
                <span className="chrome-title">{cardTitle}</span>
                <span className="chrome-url">
                  <span className="chrome-host">{chrome.host}</span>
                  <span className="chrome-path">{chrome.path || '/'}</span>
                </span>
              </span>
            ) : showTitle ? (
              <span className="chrome-title chrome-title-only">{cardTitle}</span>
            ) : showUrl ? (
              <span className="chrome-url">
                <span className="chrome-host">{chrome.host}</span>
                <span className="chrome-path">{chrome.path || '/'}</span>
              </span>
            ) : null}
            {showEmptyNote ? (
              <span
                className="chrome-empty-note"
                data-empty-note="header"
                title="The extracted page has no readable text"
              >
                {EMPTY_PAGE_NOTE}
              </span>
            ) : null}
          </button>
          {showBadgeCount && data ? (
            <span
              className="chrome-badge-count"
              data-badge-count="true"
              title={`${badgeViews.length} of ${data.links.length} numbered links shown on this card`}
            >
              {badgeViews.length} of {data.links.length} numbered
            </span>
          ) : null}
          {emptyEligible ? (
            <span className="chrome-empty-probe" ref={emptyProbeRef} aria-hidden="true">
              {EMPTY_PAGE_NOTE}
            </span>
          ) : null}
          {data && cardDisplay.links && !restoredMissing && (data.counts.total > 0 || !compactPage) ? (
            <button
              type="button"
              className={`card-links-btn${compactLinks ? ' is-icon' : ''}`}
              data-page-id={page.id}
              data-card-links="true"
              title={`Open the inspector list for ${formatNumber(data.counts.total)} links`}
              aria-label={`Open inspector list: ${formatNumber(data.counts.total)} links`}
              onClick={(event) => {
                event.stopPropagation();
                onOpenInspectorList(page.id);
              }}
            >
              {compactLinks ? (
                <Icon
                  name="list"
                  size={Math.max(12, 12 / Math.min(1, cameraScale))}
                  strokeWidth={1.8}
                />
              ) : (
                `${formatNumber(data.counts.total)} links`
              )}
            </button>
          ) : null}
          <span className="chrome-index" aria-hidden="true">
            {String(page.order + 1).padStart(2, '0')}
          </span>
          {data && !compactLayout ? (
            <button
              type="button"
              className="chrome-size"
              onClick={(event) => {
                event.stopPropagation();
                onToggleEnlarge(page.id);
              }}
              aria-label={
                fullscreen
                  ? 'Exit full screen card'
                  : enlarged
                    ? 'Shrink page card'
                    : 'Enlarge page card'
              }
              aria-pressed={enlarged}
              title={
                fullscreen
                  ? 'Exit full screen (Esc)'
                  : enlarged
                    ? 'Shrink card'
                    : 'Enlarge card for a readable view'
              }
            >
              <Icon name={enlarged ? 'shrink' : 'expand'} size={14} />
            </button>
          ) : null}
        </div>

        {restoredMissing ? (
          <RestoredMissingBody page={page} />
        ) : loadingPage ? (
          <CompactPageBody
            page={page}
            empty={false}
            retrying={retrying}
            onRetry={() => onRetryPage(page.id)}
          />
        ) : compactPage ? (
          <CompactPageBody
            page={page}
            empty={plainEmptyCompact && emptyPage}
            scriptFailed={scriptFallback}
            retrying={retrying}
            onRetry={() => onRetryPage(page.id)}
          />
        ) : fallbackPage && data ? (
          <RenderFailedBody
            page={page}
            renderFallback={renderFallback}
            retrying={retrying}
            onRetry={() => onRetryPage(page.id)}
          />
        ) : data ? (
          <div
            className="sheet page-sheet"
            onClick={() => onSelect(page.id)}
          >
            <div className="page-viewport" style={{ height: contentHeight }}>
              {scriptPage ? (
                renderActive && scriptRoute && scriptStatus !== 'failed' ? (
                  scriptRoute === 'srcdoc' ? (
                    <iframe
                      key={`script-srcdoc-${page.id}`}
                      ref={scriptIframeRef}
                      className="page-iframe page-iframe-script"
                      title={`Script-rendered page: ${data.title}`}
                      sandbox="allow-scripts"
                      allow="focus-without-user-activation"
                      scrolling="no"
                      tabIndex={-1}
                      referrerPolicy="no-referrer"
                      srcDoc={data.scriptHtml}
                      data-script-frame="srcdoc"
                      style={{
                        width: RENDER_VIEWPORT_WIDTH,
                        height: viewportHeight,
                        transform: `scale(${scale})`,
                      }}
                    />
                  ) : (
                    <iframe
                      key={`script-src-${page.id}`}
                      ref={scriptIframeRef}
                      className="page-iframe page-iframe-script"
                      title={`Script-rendered page: ${data.title}`}
                      sandbox={directFrameSandbox}
                      allow="focus-without-user-activation"
                      scrolling="no"
                      tabIndex={-1}
                      referrerPolicy="no-referrer"
                      src={data.url}
                      data-script-frame="src"
                      onLoad={() =>
                        setScriptStatus((current) => (current === 'loading' ? 'ready' : current))
                      }
                      style={{
                        width: RENDER_VIEWPORT_WIDTH,
                        height: viewportHeight,
                        transform: `scale(${scale})`,
                      }}
                    />
                  )
                ) : (
                  <div className="page-unrendered" data-page-unrendered="true" aria-hidden="true">
                    <span>Not rendered</span>
                  </div>
                )
              ) : renderActive ? (
                <iframe
                  className="page-iframe"
                  title={`Rendered page: ${data.title}`}
                  sandbox=""
                  scrolling="no"
                  tabIndex={-1}
                  referrerPolicy="no-referrer"
                  srcDoc={data.renderHtml}
                  style={{
                    width: RENDER_VIEWPORT_WIDTH,
                    height: viewportHeight,
                    transform: `scale(${scale})`,
                  }}
                />
              ) : (
                <div className="page-unrendered" data-page-unrendered="true" aria-hidden="true">
                  <span>Not rendered</span>
                </div>
              )}
              {scriptPage && scriptActive && scriptRoute && scriptStatus === 'loading' ? (
                <div className="script-loading" data-script-loading="true" aria-hidden="true">
                  <Spinner size={12} />
                  <span>Rendering page scripts…</span>
                </div>
              ) : null}
            </div>
            {cloudPlaceholder ? (
              <button
                type="button"
                className="page-cloud"
                data-page-cloud="true"
                data-page-id={page.id}
                aria-label={`Reveal rendered page: ${data.title || chrome.host}`}
                title="Click to reveal the page"
                onClick={(event) => {
                  event.stopPropagation();
                  onSelect(page.id);
                  onReveal(page.id);
                }}
              >
                <span className="cloud-art" aria-hidden="true">
                  <span className="cloud-puff cloud-puff-a" />
                  <span className="cloud-puff cloud-puff-b" />
                  <span className="cloud-puff cloud-puff-c" />
                  <span className="cloud-base" />
                </span>
                <span className="cloud-label">Click to reveal page</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {data && !compactLayout && !fallbackPage ? (
        <svg
          className={`link-arrows${hasHot ? ' has-hot' : ''}`}
          style={{ left: -railWidth, top: 0 }}
          width={overlayWidth}
          height={cardHeight}
          viewBox={`0 0 ${overlayWidth} ${cardHeight}`}
          aria-hidden="true"
          focusable="false"
        >
          <g className={`page-badge-pointers${badgeHasHot ? ' has-hot' : ''}`}>
            {badgeViews
              .filter((badge) => badge.moved)
              .map((badge) => (
                <g
                  key={`pointer-${badge.linkId}`}
                  className={`page-badge-pointer-group is-${
                    badge.external ? 'external' : 'internal'
                  }${hasHot && hotLinkId === badge.linkId ? ' is-hot' : ''}`}
                >
                  <line
                    className="page-badge-pointer"
                    x1={badge.anchorX}
                    y1={badge.anchorY}
                    x2={badge.cx}
                    y2={badge.cy}
                  />
                  <circle
                    className="page-badge-anchor"
                    cx={badge.anchorX}
                    cy={badge.anchorY}
                    r={1.6}
                  />
                </g>
              ))}
          </g>
          {visibleArrows.map((arrow) => (
            <g
              key={arrow.key}
              data-link-id={arrow.linkId}
              data-link-number={arrow.number}
              className={`link-arrow ${arrow.external ? 'is-external' : 'is-internal'}${
                hasHot && hotLinkId === arrow.linkId ? ' is-hot' : ''
              }`}
            >
              <path d={arrow.path} />
              <path d={arrow.head} className="link-arrow-head" />
            </g>
          ))}
          {hotTarget ? (
            <rect
              className={`page-link-outline is-${hotExternal ? 'external' : 'internal'}`}
              x={railWidth + hotTarget.x}
              y={CHROME_HEIGHT + hotTarget.y}
              width={hotTarget.width}
              height={hotTarget.height}
              rx={Math.min(2.5, hotTarget.height / 2)}
            />
          ) : null}
        </svg>
      ) : null}

      {data && displayRails && !fallbackPage
        ? rail.external.map((tag) => renderTag(tag, 'left'))
        : null}
      {data && displayRails && !fallbackPage
        ? rail.internal.map((tag) => renderTag(tag, 'right'))
        : null}
      {data && displayRails && !fallbackPage && rail.externalToggleY != null
        ? renderToggle('left', rail.externalToggleY, rail.externalHidden)
        : null}
      {data && displayRails && !fallbackPage && rail.internalToggleY != null
        ? renderToggle('right', rail.internalToggleY, rail.internalHidden)
        : null}

      {data && !compactLayout && !fallbackPage ? (
        <div
          className={`page-badges${badgeHasHot ? ' has-hot' : ''}`}
          role="group"
          aria-label="Numbered link badges"
        >
          {badgeViews.map((badge) => (
            <button
              key={badge.linkId}
              type="button"
              data-page-id={page.id}
              data-link-id={badge.linkId}
              data-link-number={badge.number}
              data-badge-size={badge.size}
              data-line-y={badge.lineY}
              className={`page-badge is-${badge.external ? 'external' : 'internal'}${
                hasHot && hotLinkId === badge.linkId ? ' is-hot' : ''
              }`}
              style={{
                left: badge.left,
                top: badge.top,
                width: badge.size,
                height: badge.size,
                fontSize: `${badge.fontSize}px`,
                borderRadius: `${(badge.size / BADGE_SIZE) * 3}px`,
                boxShadow: `0 0 0 ${badge.ring}px #ffffff`,
              }}
              aria-label={`Link ${badge.number}: ${
                linkById.get(badge.linkId)?.label ?? 'Link'
              }`}
              onMouseEnter={() => setHotLinkId(badge.linkId)}
              onMouseLeave={() =>
                setHotLinkId((current) => (current === badge.linkId ? null : current))
              }
              onFocus={() => setHotLinkId(badge.linkId)}
              onBlur={() =>
                setHotLinkId((current) => (current === badge.linkId ? null : current))
              }
              onClick={(event) => {
                event.stopPropagation();
              }}
            >
              {badge.number}
            </button>
          ))}
        </div>
      ) : null}

      {hotLink ? (
        <div
          className={`tag-tip is-${hotLink.external ? 'external' : 'internal'}`}
          style={{
            left: hotTag
              ? hotTag.link.external
                ? 10
                : cardWidth - 240
              : Math.max(
                  10,
                  Math.min(
                    cardWidth - 230,
                    (hotBadge ? hotBadge.cx - railWidth : cardWidth / 2) - 110,
                  ),
                ),
            top: Math.max(
              8,
              Math.min(
                cardHeight - 62,
                (hotTag ? hotTag.centerY : hotBadge ? hotBadge.cy : 60) - 22,
              ),
            ),
          }}
          role="tooltip"
        >
          <span className="tag-tip-label">{hotLink.label}</span>
          <span className="tag-tip-url">{hotLink.url}</span>
        </div>
      ) : null}
    </div>
  );
}

function PagePanelSwitch(props: PagePanelProps) {
  if (props.detailLevel === 'low') {
    return (
      <LowZoomPage
        page={props.page}
        position={props.position}
        selected={props.selected}
        showHost={props.lowZoomShowHost}
        onSelect={props.onSelect}
      />
    );
  }
  if (props.detailLevel === 'culled') {
    return (
      <CulledPage
        page={props.page}
        position={props.position}
        selected={props.selected}
      />
    );
  }
  return <PagePanelComponent {...props} />;
}

export const PagePanel = memo(PagePanelSwitch, (prev, next) => {
  if (prev.detailLevel !== next.detailLevel) return false;
  if (prev.page !== next.page || prev.position !== next.position || prev.selected !== next.selected) {
    return false;
  }
  if (next.detailLevel !== 'full') {
    return prev.lowZoomShowHost === next.lowZoomShowHost;
  }
  return (
    prev.renderFallback === next.renderFallback &&
    prev.cloudMode === next.cloudMode &&
    prev.cloudRevealed === next.cloudRevealed &&
    prev.renderActive === next.renderActive &&
    prev.retrying === next.retrying &&
    prev.expanded === next.expanded &&
    prev.enlarged === next.enlarged &&
    prev.fullscreen === next.fullscreen &&
    prev.showAllArrows === next.showAllArrows &&
    prev.showRails === next.showRails &&
    prev.cameraScale === next.cameraScale &&
    prev.familyState === next.familyState &&
    prev.cardDisplay.title === next.cardDisplay.title &&
    prev.cardDisplay.url === next.cardDisplay.url &&
    prev.cardDisplay.links === next.cardDisplay.links &&
    prev.targets === next.targets &&
    prev.boxes === next.boxes &&
    prev.onBoxes === next.onBoxes &&
    prev.onReveal === next.onReveal &&
    prev.onScriptContent === next.onScriptContent &&
    prev.onSelect === next.onSelect &&
    prev.onOpenLink === next.onOpenLink &&
    prev.onToggleExpand === next.onToggleExpand &&
    prev.onToggleEnlarge === next.onToggleEnlarge &&
    prev.onOpenInspectorList === next.onOpenInspectorList &&
    prev.onFocusCard === next.onFocusCard &&
    prev.onRetryPage === next.onRetryPage
  );
});
