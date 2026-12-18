import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  RENDER_VIEWPORT_WIDTH,
  type MappedPage,
  type PageData,
  type PagePosition,
} from '../../shared/types';
import { canonicalUrlKey, hostOf, siteDomain } from '../../shared/url';
import { layoutPages } from '../lib/layout';
import { siteGroups } from '../lib/sites';
import { Icon, Spinner } from './Icons';
import { PagePreview } from './PagePreview';

const PRESENTATION_KEY = 'webmapper.presentation';
const PRESENTATION_PANEL_KEY = 'webmapper.presentationPanel';

interface PanelPref {
  left: number | null;
  top: number | null;
  collapsed: boolean;
}

function readPresentationPanelPref(): PanelPref {
  try {
    const raw = window.localStorage.getItem(PRESENTATION_PANEL_KEY);
    if (!raw) return { left: null, top: null, collapsed: false };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const left =
      typeof parsed.left === 'number' && Number.isFinite(parsed.left) ? parsed.left : null;
    const top = typeof parsed.top === 'number' && Number.isFinite(parsed.top) ? parsed.top : null;
    return { left, top, collapsed: parsed.collapsed === true };
  } catch {
    return { left: null, top: null, collapsed: false };
  }
}

function savePresentationPanelPref(pref: PanelPref): void {
  try {
    window.localStorage.setItem(PRESENTATION_PANEL_KEY, JSON.stringify(pref));
  } catch {
    // Storage can be unavailable; the panel still moves for this show.
  }
}

interface PresentationProps {
  pages: MappedPage[];
  initialPageId: string | null;
  onSelectPage: (id: string) => void;
  onExit: () => void;
}

export type ShowMode = 'film' | 'gallery' | 'cube' | 'crawl' | 'free' | 'slide' | 'grid';
export type ShowTransition = 'cut' | 'glide' | 'pullback' | 'fade';
export type SelectionOrder = 'map' | 'site' | 'links';
export type ShowEasing = 'smooth' | 'gentle' | 'snappy' | 'linear';

export const SHOW_MODES: Array<{ id: ShowMode; label: string; hint: string }> = [
  { id: 'film', label: 'Film', hint: 'Camera glides through the map' },
  { id: 'gallery', label: 'Gallery', hint: 'Cards come forward one by one' },
  { id: 'cube', label: 'Cube', hint: 'Cards turn on a cube' },
  { id: 'crawl', label: 'Crawl-through', hint: 'Move along link paths page to page' },
  { id: 'free', label: 'Free show', hint: 'Drag, pan and zoom the map yourself' },
  { id: 'slide', label: 'Slide show', hint: 'One card per slide, no camera tricks' },
  { id: 'grid', label: 'Slide grid', hint: 'One slide in the center, neighbours on four sides' },
];

export const SHOW_TRANSITIONS: Array<{ id: ShowTransition; label: string }> = [
  { id: 'cut', label: 'Cut' },
  { id: 'glide', label: 'Glide' },
  { id: 'pullback', label: 'Pull back' },
  { id: 'fade', label: 'Fade' },
];

export const ORDER_OPTIONS: Array<{ id: SelectionOrder; label: string }> = [
  { id: 'map', label: 'Map order' },
  { id: 'site', label: 'Site by site' },
  { id: 'links', label: 'Along links' },
];

const EASING_OPTIONS: Array<{ id: ShowEasing; label: string; css: string }> = [
  { id: 'smooth', label: 'Smooth', css: 'cubic-bezier(0.22, 0.8, 0.24, 1)' },
  { id: 'gentle', label: 'Gentle', css: 'cubic-bezier(0.4, 0, 0.2, 1)' },
  { id: 'snappy', label: 'Snappy', css: 'cubic-bezier(0.2, 0.9, 0.3, 1)' },
  { id: 'linear', label: 'Linear', css: 'linear' },
];

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

const FREE_MIN_SCALE = 0.03;
const FREE_MAX_SCALE = 4;

function readPresentationSettings(): {
  mode: ShowMode;
  transition: ShowTransition;
  easing: ShowEasing;
  speed: number;
  timing: number;
  zoom: number;
  order: SelectionOrder;
  labels: boolean;
  autoplay: boolean;
  skipFailed: boolean;
} | null {
  try {
    const raw = window.localStorage.getItem(PRESENTATION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const mode = SHOW_MODES.some((item) => item.id === parsed.mode) ? (parsed.mode as ShowMode) : 'film';
    const transition = SHOW_TRANSITIONS.some((item) => item.id === parsed.transition)
      ? (parsed.transition as ShowTransition)
      : 'glide';
    const easing = EASING_OPTIONS.some((item) => item.id === parsed.easing)
      ? (parsed.easing as ShowEasing)
      : 'smooth';
    const order = ORDER_OPTIONS.some((item) => item.id === parsed.order)
      ? (parsed.order as SelectionOrder)
      : 'map';
    const speed = Number.isFinite(Number(parsed.speed)) ? clamp(Number(parsed.speed), 0.5, 2) : 1;
    const timing = Number.isFinite(Number(parsed.timing)) ? clamp(Number(parsed.timing), 1, 12) : 4;
    const zoom = Number.isFinite(Number(parsed.zoom)) ? clamp(Number(parsed.zoom), 0.6, 1.5) : 1;
    const labels = parsed.labels !== false;
    const autoplay = parsed.autoplay !== false;
    const skipFailed = parsed.skipFailed !== false;
    return { mode, transition, easing, speed, timing, zoom, order, labels, autoplay, skipFailed };
  } catch {
    return null;
  }
}

function savePresentationSettings(settings: unknown): void {
  try {
    window.localStorage.setItem(PRESENTATION_KEY, JSON.stringify(settings));
  } catch {
    // Storage can be unavailable; settings still apply for this show.
  }
}

function pageTitle(page: MappedPage): string {
  if (page.status === 'ok' && page.data?.title) return page.data.title;
  if (page.status === 'loading') return `Reading ${hostOf(page.url)}`;
  return hostOf(page.url);
}

function pagePath(page: MappedPage): string {
  try {
    const parsed = new URL(page.url);
    return `${parsed.pathname || '/'}${parsed.search}`;
  } catch {
    return '/';
  }
}

function orderPages(pages: MappedPage[], order: SelectionOrder): MappedPage[] {
  const sorted = [...pages].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  if (order === 'site') {
    return siteGroups(pages).flatMap((group) => group.pages);
  }
  if (order === 'links') {
    const byKey = new Map<string, MappedPage>();
    for (const page of sorted) {
      for (const alias of page.aliases) byKey.set(canonicalUrlKey(alias), page);
      byKey.set(canonicalUrlKey(page.url), page);
    }
    const result: MappedPage[] = [];
    const seen = new Set<string>();
    const visit = (page: MappedPage) => {
      if (seen.has(page.id)) return;
      seen.add(page.id);
      result.push(page);
      if (page.status !== 'ok' || !page.data) return;
      const links = [...page.data.links].sort((a, b) => a.number - b.number || a.id - b.id);
      for (const link of links) {
        const target = byKey.get(canonicalUrlKey(link.url));
        if (target && !seen.has(target.id)) visit(target);
      }
    };
    const roots = sorted.filter((page) => page.parentId === null);
    for (const root of roots) visit(root);
    for (const page of sorted) visit(page);
    return result;
  }
  return sorted;
}

const EMPTY_LINK_IDS: ReadonlySet<number> = new Set();

function MiniCard({
  page,
  active,
  className = '',
  light = false,
}: {
  page: MappedPage;
  active?: boolean;
  className?: string;
  light?: boolean;
}) {
  const title = pageTitle(page);
  const data = page.status === 'ok' ? page.data : undefined;
  const activeLinkIds = useMemo(
    () => new Set(data?.links.map((link) => link.id) ?? []),
    [data],
  );
  return (
    <div
      className={`present-mini-card${active ? ' is-current' : ''}${className ? ` ${className}` : ''}${
        page.status === 'error' ? ' is-error' : ''
      }`}
      data-present-mini-page={page.id}
    >
      <div className="present-mini-head">
        <span className="present-mini-glyph">
          {page.status === 'loading' ? (
            <Spinner size={11} />
          ) : page.status === 'error' ? (
            <Icon name="alert" size={11} />
          ) : (
            hostOf(page.url).slice(0, 1).toUpperCase()
          )}
        </span>
        <span className="present-mini-label">
          <span className="present-mini-title">{title}</span>
          <span className="present-mini-host">{hostOf(page.url)}</span>
        </span>
      </div>
      <div className="present-mini-body" aria-hidden="true">
        {page.status === 'loading' ? (
          <div className="present-mini-state">
            <Spinner size={16} />
            <span>Reading {hostOf(page.url)}</span>
          </div>
        ) : page.status === 'error' || !data ? (
          <div className="present-mini-state">
            <Icon name="alert" size={18} />
            <span>Could not read this page</span>
          </div>
        ) : light ? (
          <PagePreview data={data} cardHeight={480} expanded activeLinkIds={activeLinkIds} />
        ) : (
          <PresentSnapshot data={data} title={title} activeLinkIds={activeLinkIds} />
        )}
      </div>
      {page.status === 'ok' && data ? (
        <div className="present-mini-foot">
          <span>{data.counts.internal} internal</span>
          <span>{data.counts.external} cross-site</span>
        </div>
      ) : null}
    </div>
  );
}

function PresentSnapshot({
  data,
  title,
  activeLinkIds,
}: {
  data: PageData;
  title: string;
  activeLinkIds: ReadonlySet<number>;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState({ scale: 0.45, height: 900 });

  useLayoutEffect(() => {
    const element = wrapRef.current;
    if (!element || !data.renderHtml) return;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (!width || !height) return;
      const scale = width / RENDER_VIEWPORT_WIDTH;
      const nextHeight = Math.max(120, Math.ceil(height / scale));
      setFrame((current) =>
        Math.abs(current.scale - scale) < 0.001 && current.height === nextHeight
          ? current
          : { scale, height: nextHeight },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [data.renderHtml]);

  if (!data.renderHtml) {
    return <PagePreview data={data} cardHeight={480} expanded activeLinkIds={activeLinkIds} />;
  }

  return (
    <div className="present-snapshot-wrap" ref={wrapRef}>
      <iframe
        className="present-snapshot"
        title={`Preview of ${title}`}
        sandbox=""
        scrolling="no"
        tabIndex={-1}
        referrerPolicy="no-referrer"
        srcDoc={data.renderHtml}
        aria-hidden="true"
        style={{
          width: RENDER_VIEWPORT_WIDTH,
          height: frame.height,
          transform: `scale(${frame.scale})`,
        }}
      />
    </div>
  );
}

const FilmSnapshot = memo(function FilmSnapshot({
  data,
  title,
  cardWidth,
  bodyHeight,
}: {
  data: PageData;
  title: string;
  cardWidth: number;
  bodyHeight: number;
}) {
  const scale = cardWidth / RENDER_VIEWPORT_WIDTH;
  const viewportHeight = Math.max(120, Math.ceil(bodyHeight / scale));
  return (
    <iframe
      className="present-film-snapshot"
      title={`Preview of ${title}`}
      sandbox=""
      scrolling="no"
      tabIndex={-1}
      referrerPolicy="no-referrer"
      srcDoc={data.renderHtml}
      aria-hidden="true"
      style={{
        width: RENDER_VIEWPORT_WIDTH,
        height: viewportHeight,
        transform: `scale(${scale})`,
      }}
    />
  );
});

const PresentCard = memo(function PresentCard({
  page,
  light = false,
}: {
  page: MappedPage;
  light?: boolean;
}) {
  const data = page.status === 'ok' ? page.data : undefined;
  const activeLinkIds = useMemo(
    () => new Set(data?.links.map((link) => link.id) ?? []),
    [data],
  );
  const title = pageTitle(page);
  return (
    <article
      className={`present-card${page.status === 'error' ? ' is-error' : ''}`}
      data-present-card="true"
      data-present-page-id={page.id}
      data-present-title={title}
      aria-label={`${title}, ${page.url}`}
    >
      <div className="present-card-chrome">
        <span className="present-card-glyph" aria-hidden="true">
          {page.status === 'loading' ? (
            <Spinner size={12} />
          ) : page.status === 'error' ? (
            <Icon name="alert" size={12} />
          ) : (
            hostOf(page.url).slice(0, 1).toUpperCase()
          )}
        </span>
        <span className="present-card-titles">
          <span className="present-card-title">{title}</span>
          <span className="present-card-url">
            <span>{hostOf(page.url)}</span>
            <span className="present-card-path">{pagePath(page)}</span>
          </span>
        </span>
        <span className="present-card-site">{siteDomain(page.url)}</span>
        {data ? (
          <span className="present-card-links" data-present-counts="true">
            {data.counts.internal} internal · {data.counts.external} cross-site
          </span>
        ) : null}
      </div>
      <div className="present-card-body">
        {page.status === 'loading' ? (
          <div className="present-card-state">
            <Spinner size={20} />
            <strong>Reading {hostOf(page.url)}</strong>
            <span>Fetching the HTML and finding its links.</span>
          </div>
        ) : page.status === 'error' || !data ? (
          <div className="present-card-state">
            <Icon name="alert" size={22} />
            <strong>Could not read this page</strong>
            <span>{page.error?.message ?? 'The page did not load.'}</span>
          </div>
        ) : (
          <div className="present-card-preview">
            {light ? (
              <PagePreview data={data} cardHeight={480} expanded activeLinkIds={activeLinkIds} />
            ) : (
              <PresentSnapshot data={data} title={title} activeLinkIds={activeLinkIds} />
            )}
          </div>
        )}
      </div>
    </article>
  );
});

function cameraFor(
  pos: { x: number; y: number; width: number; height: number },
  viewport: { w: number; h: number },
  zoom: number,
): { x: number; y: number; scale: number } {
  const base = Math.min(
    (viewport.w * 0.54) / Math.max(1, pos.width),
    (viewport.h * 0.54) / Math.max(1, pos.height),
  );
  const scale = clamp(base * zoom, 0.06, 3.5);
  return {
    scale,
    x: viewport.w / 2 - (pos.x + pos.width / 2) * scale,
    y: viewport.h / 2 - (pos.y + pos.height / 2) * scale,
  };
}

export function Presentation({
  pages,
  initialPageId,
  onSelectPage,
  onExit,
}: PresentationProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const stored = useMemo(() => readPresentationSettings(), []);
  const [mode, setMode] = useState<ShowMode>(stored?.mode ?? 'film');
  const [transition, setTransition] = useState<ShowTransition>(
    reducedMotion ? 'cut' : (stored?.transition ?? 'glide'),
  );
  const [easing, setEasing] = useState<ShowEasing>(stored?.easing ?? 'smooth');
  const [speed, setSpeed] = useState(stored?.speed ?? 1);
  const [timing, setTiming] = useState(stored?.timing ?? 4);
  const [zoom, setZoom] = useState(stored?.zoom ?? 1);
  const [order, setOrder] = useState<SelectionOrder>(stored?.order ?? 'map');
  const [labels, setLabels] = useState(stored?.labels ?? true);
  const [autoplay, setAutoplay] = useState(stored?.autoplay ?? true);
  const [skipFailed, setSkipFailed] = useState(stored?.skipFailed ?? true);
  const [selectedSlides, setSelectedSlides] = useState<ReadonlySet<string> | null>(null);
  const [playing, setPlaying] = useState(true);
  const autoPlaying = playing && autoplay;
  const storedPanel = useMemo(() => readPresentationPanelPref(), []);
  // Free show keeps its controls on screen from the start; they do not auto-hide.
  const [panelVisible, setPanelVisible] = useState(mode === 'free');
  const [panelCollapsed, setPanelCollapsed] = useState(storedPanel.collapsed);
  const [panelPos, setPanelPos] = useState<{ left: number; top: number } | null>(
    storedPanel.left !== null && storedPanel.top !== null
      ? { left: storedPanel.left, top: storedPanel.top }
      : null,
  );
  const [panelDragging, setPanelDragging] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelPosRef = useRef(panelPos);
  panelPosRef.current = panelPos;
  const panelCollapsedRef = useRef(panelCollapsed);
  panelCollapsedRef.current = panelCollapsed;
  const panelDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originLeft: number;
    originTop: number;
    moved: boolean;
  } | null>(null);
  const panelRafRef = useRef<number | null>(null);
  const pendingPanelPosRef = useRef<{ left: number; top: number } | null>(null);
  const suppressPanelClickRef = useRef(0);

  const allOrdered = useMemo(() => orderPages(pages, order), [pages, order]);
  const chosenSlides = useMemo(
    () =>
      allOrdered.filter(
        (page) => selectedSlides === null || selectedSlides.has(page.id),
      ),
    [allOrdered, selectedSlides],
  );
  const liveChosen = useMemo(
    () => chosenSlides.filter((page) => page.status !== 'error'),
    [chosenSlides],
  );
  const skippingFailed = skipFailed && liveChosen.length > 0;
  const ordered = useMemo(() => {
    const base = chosenSlides.length > 0 ? chosenSlides : allOrdered;
    return skippingFailed ? base.filter((page) => page.status !== 'error') : base;
  }, [allOrdered, chosenSlides, skippingFailed]);
  const failedCount = useMemo(
    () => allOrdered.filter((page) => page.status === 'error').length,
    [allOrdered],
  );
  const excludedByPick = allOrdered.some(
    (page) => selectedSlides !== null && !selectedSlides.has(page.id),
  );
  const deckIndexById = useMemo(
    () => new Map(ordered.map((page, i) => [page.id, i])),
    [ordered],
  );
  const [index, setIndex] = useState(() => {
    if (!initialPageId) return 0;
    const found = ordered.findIndex((page) => page.id === initialPageId);
    return found >= 0 ? found : 0;
  });
  const safeIndex = ordered.length > 0 ? Math.min(index, ordered.length - 1) : 0;
  const current = ordered[safeIndex] ?? null;
  const deckKey = ordered.map((page) => page.id).join('\u0001');
  const deckRef = useRef({ key: deckKey, currentId: current?.id ?? null });
  const [nonce, setNonce] = useState(0);
  const [direction, setDirection] = useState<'forward' | 'back'>('forward');
  const [previousId, setPreviousId] = useState<string | null>(null);
  const [leavingId, setLeavingId] = useState<string | null>(null);
  const [viewport, setViewport] = useState(() => ({
    w: typeof window === 'undefined' ? 1440 : window.innerWidth,
    h: typeof window === 'undefined' ? 900 : window.innerHeight,
  }));

  // When the picked slides change, keep the same slide current if it is still
  // in the show; otherwise stay at the same position in the new deck.
  useLayoutEffect(() => {
    const previous = deckRef.current;
    deckRef.current = { key: deckKey, currentId: current?.id ?? null };
    if (previous.key === deckKey) return;
    const keepIndex = previous.currentId
      ? ordered.findIndex((page) => page.id === previous.currentId)
      : -1;
    if (keepIndex >= 0) {
      setIndex(keepIndex);
    } else {
      setIndex((value) => (ordered.length === 0 ? 0 : Math.min(value, ordered.length - 1)));
    }
  }, [deckKey, ordered, current?.id]);

  useEffect(() => {
    let raf = 0;
    const onResize = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        setViewport({ w: window.innerWidth, h: window.innerHeight });
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, []);

  // Keep the latest settings for auto-advance and camera code.
  const stateRef = useRef({
    mode,
    transition,
    easing,
    speed,
    timing,
    zoom,
    order,
    labels,
    autoplay,
    playing,
    currentId: current?.id ?? null,
  });
  stateRef.current = {
    mode,
    transition,
    easing,
    speed,
    timing,
    zoom,
    order,
    labels,
    autoplay,
    playing,
    currentId: current?.id ?? null,
  };

  // Free show camera. The user owns this camera: drag to pan, wheel or pinch
  // to zoom. The world transform is painted directly so moving stays smooth.
  const currentPosRef = useRef<PagePosition | null>(null);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const freeWorldRef = useRef<HTMLDivElement>(null);
  const freeViewportRef = useRef<HTMLDivElement>(null);
  const freeCamRef = useRef<{ x: number; y: number; scale: number } | null>(null);
  const [freeView, setFreeView] = useState<{ x: number; y: number; scale: number } | null>(null);
  const freePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const freeDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    originScale: number;
    moved: boolean;
  } | null>(null);
  const freePinchRef = useRef<{
    dist: number;
    centerX: number;
    centerY: number;
    cam: { x: number; y: number; scale: number };
  } | null>(null);
  const freeViewTimerRef = useRef<number | null>(null);

  const paintFreeCamera = useCallback((cam: { x: number; y: number; scale: number }) => {
    freeCamRef.current = cam;
    const world = freeWorldRef.current;
    if (world) {
      world.style.transform = `translate3d(${cam.x.toFixed(2)}px, ${cam.y.toFixed(2)}px, 0) scale(${cam.scale.toFixed(4)})`;
    }
  }, []);

  const flushFreeView = useCallback(() => {
    if (freeViewTimerRef.current !== null) {
      window.clearTimeout(freeViewTimerRef.current);
      freeViewTimerRef.current = null;
    }
    const cam = freeCamRef.current;
    if (cam) setFreeView(cam);
  }, []);

  const scheduleFreeView = useCallback((delay = 120) => {
    if (freeViewTimerRef.current !== null) window.clearTimeout(freeViewTimerRef.current);
    freeViewTimerRef.current = window.setTimeout(() => {
      freeViewTimerRef.current = null;
      const cam = freeCamRef.current;
      if (cam) setFreeView(cam);
    }, delay);
  }, []);

  const zoomFreeAt = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      const cam = freeCamRef.current;
      if (!cam) return;
      const rect = freeViewportRef.current?.getBoundingClientRect();
      const localX =
        clientX != null && rect ? clientX - rect.left : (rect?.width ?? viewportRef.current.w) / 2;
      const localY =
        clientY != null && rect ? clientY - rect.top : (rect?.height ?? viewportRef.current.h) / 2;
      const scale = clamp(cam.scale * factor, FREE_MIN_SCALE, FREE_MAX_SCALE);
      if (Math.abs(scale - cam.scale) < 0.00001) return;
      const worldX = (localX - cam.x) / cam.scale;
      const worldY = (localY - cam.y) / cam.scale;
      paintFreeCamera({ scale, x: localX - worldX * scale, y: localY - worldY * scale });
      scheduleFreeView(140);
    },
    [paintFreeCamera, scheduleFreeView],
  );

  useEffect(() => {
    savePresentationSettings({
      mode,
      transition,
      easing,
      speed,
      timing,
      zoom,
      order,
      labels,
      autoplay,
      skipFailed,
    });
  }, [mode, transition, easing, speed, timing, zoom, order, labels, autoplay, skipFailed]);

  // Focus the show so keys and screen readers stay inside it. Restore focus on exit.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    rootRef.current?.focus({ preventScroll: true });
    return () => {
      previous?.focus?.({ preventScroll: true });
    };
  }, []);

  const exitShow = useCallback(() => {
    if (current) onSelectPage(current.id);
    onExit();
  }, [current, onExit, onSelectPage]);

  const goToIndex = useCallback(
    (nextIndex: number, nextDirection: 'forward' | 'back') => {
      if (ordered.length === 0) return;
      const target = Math.max(0, Math.min(ordered.length - 1, nextIndex));
      if (target === safeIndex) return;
      const fromId = current?.id ?? null;
      setPreviousId(fromId);
      setLeavingId(fromId);
      setDirection(nextDirection);
      setIndex(target);
      setNonce((value) => value + 1);
    },
    [current?.id, ordered.length, safeIndex],
  );

  const navigate = useCallback(
    (delta: number) => {
      if (ordered.length < 2) return;
      const nextIndex = ((safeIndex + delta) % ordered.length + ordered.length) % ordered.length;
      if (nextIndex === safeIndex) return;
      goToIndex(nextIndex, delta >= 0 ? 'forward' : 'back');
    },
    [goToIndex, ordered.length, safeIndex],
  );

  const jumpTo = useCallback(
    (nextIndex: number) => {
      if (nextIndex === safeIndex) return;
      goToIndex(nextIndex, nextIndex > safeIndex ? 'forward' : 'back');
    },
    [goToIndex, safeIndex],
  );

  const jumpToPage = useCallback(
    (pageId: string) => {
      const nextIndex = deckIndexById.get(pageId);
      if (nextIndex !== undefined) jumpTo(nextIndex);
    },
    [deckIndexById, jumpTo],
  );

  const toggleSlide = useCallback(
    (pageId: string) => {
      setSelectedSlides((selection) => {
        const included = selection ?? new Set(allOrdered.map((page) => page.id));
        const next = new Set(included);
        if (next.has(pageId)) next.delete(pageId);
        else next.add(pageId);
        if (next.size === 0) return selection;
        return next;
      });
    },
    [allOrdered],
  );

  const selectAllSlides = useCallback(() => setSelectedSlides(null), []);

  const goUp = useCallback(() => {
    if (!current) return;
    const parent = current.parentId
      ? ordered.find((page) => page.id === current.parentId) ?? null
      : null;
    if (parent) {
      goToIndex(ordered.findIndex((page) => page.id === parent.id), 'back');
      return;
    }
    const groups = siteGroups(ordered);
    const currentSite = siteDomain(current.url);
    const groupIndex = groups.findIndex((group) => group.site === currentSite);
    if (groupIndex > 0) {
      const target = groups[groupIndex - 1].pages[0];
      goToIndex(ordered.findIndex((page) => page.id === target.id), 'back');
      return;
    }
    navigate(-1);
  }, [current, goToIndex, navigate, ordered]);

  const goDown = useCallback(() => {
    if (!current) return;
    const child = ordered.find((page) => page.parentId === current.id) ?? null;
    if (child) {
      goToIndex(ordered.findIndex((page) => page.id === child.id), 'forward');
      return;
    }
    const groups = siteGroups(ordered);
    const currentSite = siteDomain(current.url);
    const groupIndex = groups.findIndex((group) => group.site === currentSite);
    if (groupIndex >= 0 && groupIndex < groups.length - 1) {
      const target = groups[groupIndex + 1].pages[0];
      goToIndex(ordered.findIndex((page) => page.id === target.id), 'forward');
      return;
    }
    navigate(1);
  }, [current, goToIndex, navigate, ordered]);

  const gridMove = useCallback(
    (dr: number, dc: number) => {
      if (ordered.length === 0) return;
      const cols = Math.max(1, Math.ceil(Math.sqrt(ordered.length)));
      const row = Math.floor(safeIndex / cols);
      const col = safeIndex % cols;
      const nextRow = row + dr;
      const nextCol = col + dc;
      if (nextRow < 0 || nextCol < 0 || nextCol >= cols) return;
      const nextIndex = nextRow * cols + nextCol;
      if (nextIndex < 0 || nextIndex >= ordered.length || nextIndex === safeIndex) return;
      goToIndex(nextIndex, nextIndex > safeIndex ? 'forward' : 'back');
    },
    [goToIndex, ordered.length, safeIndex],
  );

  const togglePause = useCallback(() => {
    if (autoPlaying) {
      setPlaying(false);
    } else {
      if (!autoplay) setAutoplay(true);
      setPlaying(true);
    }
    setPanelVisible(true);
  }, [autoPlaying, autoplay]);

  const changeAutoplay = useCallback((next: boolean) => {
    setAutoplay(next);
    if (next) setPlaying(true);
    setPanelVisible(true);
  }, []);

  const hideTimerRef = useRef<number | null>(null);
  const lastRevealRef = useRef(0);
  const panelVisibleRef = useRef(panelVisible);
  panelVisibleRef.current = panelVisible;
  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);
  const scheduleHide = useCallback(() => {
    clearHideTimer();
    if (
      !stateRef.current.playing ||
      !stateRef.current.autoplay ||
      stateRef.current.mode === 'free' ||
      panelCollapsedRef.current ||
      panelDragRef.current
    )
      return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      setPanelVisible(false);
    }, 3000);
  }, [clearHideTimer]);
  const revealPanel = useCallback(() => {
    if (!panelVisibleRef.current) setPanelVisible(true);
    const now = Date.now();
    if (hideTimerRef.current !== null && now - lastRevealRef.current < 350) return;
    lastRevealRef.current = now;
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    if (!playing || !autoplay || panelCollapsed || mode === 'free') {
      clearHideTimer();
      return;
    }
    if (panelVisible) scheduleHide();
  }, [playing, autoplay, panelVisible, panelCollapsed, mode, clearHideTimer, scheduleHide]);

  useEffect(
    () => () => {
      clearHideTimer();
      if (panelRafRef.current !== null) {
        window.cancelAnimationFrame(panelRafRef.current);
        panelRafRef.current = null;
      }
      if (freeViewTimerRef.current !== null) {
        window.clearTimeout(freeViewTimerRef.current);
        freeViewTimerRef.current = null;
      }
    },
    [clearHideTimer],
  );

  // Keyboard controls.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        exitShow();
        return;
      }
      const target = event.target as HTMLElement | null;
      const inPanelField =
        Boolean(target?.closest('.present-panel')) &&
        (target?.tagName === 'SELECT' ||
          target?.tagName === 'INPUT' ||
          target?.tagName === 'TEXTAREA');
      if (inPanelField) return;
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        if (stateRef.current.mode === 'grid') gridMove(0, 1);
        else navigate(1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        if (stateRef.current.mode === 'grid') gridMove(0, -1);
        else navigate(-1);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (stateRef.current.mode === 'grid') gridMove(1, 0);
        else goDown();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (stateRef.current.mode === 'grid') gridMove(-1, 0);
        else goUp();
      } else if (event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault();
        togglePause();
      } else if (event.key === '?' || event.key.toLowerCase() === 'h') {
        event.preventDefault();
        setPanelVisible((visible) => !visible);
      } else if (event.key === 'Home') {
        event.preventDefault();
        if (ordered.length > 0) goToIndex(0, 'back');
      } else if (event.key === 'End') {
        event.preventDefault();
        if (ordered.length > 0) goToIndex(ordered.length - 1, 'forward');
      } else if (
        stateRef.current.mode === 'free' &&
        (event.key === '+' || event.key === '=')
      ) {
        event.preventDefault();
        zoomFreeAt(1.2);
      } else if (
        stateRef.current.mode === 'free' &&
        (event.key === '-' || event.key === '_')
      ) {
        event.preventDefault();
        zoomFreeAt(1 / 1.2);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [exitShow, goDown, goUp, goToIndex, gridMove, navigate, ordered.length, togglePause, zoomFreeAt]);

  // Auto-advance at the chosen dwell time.
  useEffect(() => {
    if (!playing || !autoplay || ordered.length < 2) return;
    const timer = window.setTimeout(() => {
      navigate(1);
    }, Math.max(1, timing) * 1000);
    return () => window.clearTimeout(timer);
  }, [playing, autoplay, timing, safeIndex, ordered.length, navigate]);

  // Pointer and touch handling.
  const dragRef = useRef<{ x: number; y: number; at: number; pointerType: string } | null>(null);
  const swipedRef = useRef(false);
  const lastPointerTypeRef = useRef('mouse');

  // Free show pointer controls: drag to pan and two fingers to pinch zoom.
  const startFreePointer = (event: ReactPointerEvent<HTMLDivElement>): boolean => {
    if (stateRef.current.mode !== 'free') return false;
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(
        '.present-panel, .present-close, .present-dock, button, select, input, textarea, a, label',
      )
    ) {
      return false;
    }
    if (event.pointerType === 'mouse' && event.button !== 0) return false;
    lastPointerTypeRef.current = event.pointerType;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is optional.
    }
    let cam = freeCamRef.current;
    if (!cam) {
      const pos = currentPosRef.current;
      const base = pos
        ? cameraFor(pos, viewportRef.current, stateRef.current.zoom)
        : { x: 0, y: 0, scale: 1 };
      cam = { ...base };
      paintFreeCamera(cam);
    }
    freePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (freePointersRef.current.size === 1) {
      freeDragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: cam.x,
        originY: cam.y,
        originScale: cam.scale,
        moved: false,
      };
      freePinchRef.current = null;
      rootRef.current?.classList.add('is-free-panning');
    } else if (freePointersRef.current.size === 2) {
      const pts = Array.from(freePointersRef.current.values());
      freePinchRef.current = {
        dist: Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)),
        centerX: (pts[0].x + pts[1].x) / 2,
        centerY: (pts[0].y + pts[1].y) / 2,
        cam: { x: cam.x, y: cam.y, scale: cam.scale },
      };
      freeDragRef.current = null;
      swipedRef.current = true;
    }
    return true;
  };

  const moveFreePointer = (event: ReactPointerEvent<HTMLDivElement>): boolean => {
    if (stateRef.current.mode !== 'free') return false;
    const pointers = freePointersRef.current;
    if (!pointers.has(event.pointerId)) return false;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const rect = freeViewportRef.current?.getBoundingClientRect();
    if (!rect) return true;
    const pinch = freePinchRef.current;
    if (pinch && pointers.size >= 2) {
      const pts = Array.from(pointers.values()).slice(0, 2);
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const centerX = (pts[0].x + pts[1].x) / 2;
      const centerY = (pts[0].y + pts[1].y) / 2;
      const scale = clamp(pinch.cam.scale * (dist / pinch.dist), FREE_MIN_SCALE, FREE_MAX_SCALE);
      const startPx = pinch.centerX - rect.left;
      const startPy = pinch.centerY - rect.top;
      const currentPx = centerX - rect.left;
      const currentPy = centerY - rect.top;
      const worldX = (startPx - pinch.cam.x) / pinch.cam.scale;
      const worldY = (startPy - pinch.cam.y) / pinch.cam.scale;
      paintFreeCamera({ scale, x: currentPx - worldX * scale, y: currentPy - worldY * scale });
      scheduleFreeView(120);
      swipedRef.current = true;
      return true;
    }
    const drag = freeDragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 3) {
        drag.moved = true;
        swipedRef.current = true;
      }
      if (drag.moved) {
        paintFreeCamera({ x: drag.originX + dx, y: drag.originY + dy, scale: drag.originScale });
        scheduleFreeView(140);
      }
    }
    return true;
  };

  const endFreePointer = (event: ReactPointerEvent<HTMLDivElement>): boolean => {
    const pointers = freePointersRef.current;
    if (!pointers.has(event.pointerId)) return false;
    pointers.delete(event.pointerId);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Pointer capture may already be gone.
    }
    if (pointers.size === 1) {
      const [pointerId, point] = Array.from(pointers.entries())[0];
      const cam = freeCamRef.current ?? { x: 0, y: 0, scale: 1 };
      freePinchRef.current = null;
      freeDragRef.current = {
        pointerId,
        startX: point.x,
        startY: point.y,
        originX: cam.x,
        originY: cam.y,
        originScale: cam.scale,
        moved: true,
      };
    } else if (pointers.size === 0) {
      const moved = Boolean(freeDragRef.current?.moved || freePinchRef.current);
      freeDragRef.current = null;
      freePinchRef.current = null;
      rootRef.current?.classList.remove('is-free-panning');
      if (moved) {
        swipedRef.current = true;
        window.setTimeout(() => {
          swipedRef.current = false;
        }, 80);
      }
      flushFreeView();
    }
    return true;
  };

  const cancelFreePointers = () => {
    freePointersRef.current.clear();
    freeDragRef.current = null;
    freePinchRef.current = null;
    rootRef.current?.classList.remove('is-free-panning');
    flushFreeView();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (stateRef.current.mode === 'free') {
      lastPointerTypeRef.current = event.pointerType;
      startFreePointer(event);
      return;
    }
    lastPointerTypeRef.current = event.pointerType;
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      at: Date.now(),
      pointerType: event.pointerType,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (stateRef.current.mode === 'free') moveFreePointer(event);
    if (event.pointerType !== 'touch') revealPanel();
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (stateRef.current.mode === 'free') {
      endFreePointer(event);
      return;
    }
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    const elapsed = Date.now() - drag.at;
    if (Math.hypot(dx, dy) > 52 && elapsed < 900) {
      swipedRef.current = true;
      if (stateRef.current.mode === 'grid') {
        if (Math.abs(dx) >= Math.abs(dy)) gridMove(0, dx < 0 ? 1 : -1);
        else gridMove(dy < 0 ? 1 : -1, 0);
      } else if (Math.abs(dx) >= Math.abs(dy)) navigate(dx < 0 ? 1 : -1);
      else if (dy < 0) goDown();
      else goUp();
      window.setTimeout(() => {
        swipedRef.current = false;
      }, 80);
    }
  };

  const onPointerCancel = () => {
    if (stateRef.current.mode === 'free') {
      cancelFreePointers();
      return;
    }
    dragRef.current = null;
  };

  const onStageClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('.present-panel') || target?.closest('.present-close')) return;
    if (swipedRef.current) return;
    if (lastPointerTypeRef.current === 'touch' && event.clientY < 110) {
      setPanelVisible((visible) => !visible);
      scheduleHide();
      return;
    }
    if (stateRef.current.mode === 'free') return;
    if (stateRef.current.mode === 'grid') {
      const roleEl = target?.closest<HTMLElement>('[data-present-grid-role]');
      const role = roleEl?.dataset.presentGridRole;
      const pageId = roleEl?.dataset.presentGridPage;
      if (role && role !== 'center' && pageId) {
        const targetIndex = ordered.findIndex((page) => page.id === pageId);
        if (targetIndex >= 0 && targetIndex !== safeIndex) {
          goToIndex(targetIndex, targetIndex > safeIndex ? 'forward' : 'back');
          return;
        }
      }
      const cols = Math.max(1, Math.ceil(Math.sqrt(ordered.length)));
      const col = safeIndex % cols;
      if (col + 1 < cols && safeIndex + 1 < ordered.length) {
        goToIndex(safeIndex + 1, 'forward');
        return;
      }
      if (safeIndex + cols < ordered.length) {
        goToIndex(safeIndex + cols, 'forward');
        return;
      }
      return;
    }
    navigate(1);
  };

  const startPanelDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, select, input, textarea, a, label')) return;
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    panelDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originLeft: rect.left,
      originTop: rect.top,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    setPanelDragging(true);
  };

  const movePanelDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = panelDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    const el = panelRef.current;
    const width = el?.offsetWidth ?? 320;
    const height = el?.offsetHeight ?? 200;
    const left = clamp(drag.originLeft + dx, 8, Math.max(8, window.innerWidth - width - 8));
    const top = clamp(drag.originTop + dy, 8, Math.max(8, window.innerHeight - height - 8));
    const next = { left, top };
    panelPosRef.current = next;
    pendingPanelPosRef.current = next;
    if (panelRafRef.current !== null) return;
    panelRafRef.current = window.requestAnimationFrame(() => {
      panelRafRef.current = null;
      const pending = pendingPanelPosRef.current;
      pendingPanelPosRef.current = null;
      if (pending) setPanelPos(pending);
    });
  };

  const endPanelDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = panelDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    panelDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setPanelDragging(false);
    if (drag.moved) {
      suppressPanelClickRef.current = Date.now();
      savePresentationPanelPref({
        left: panelPosRef.current?.left ?? null,
        top: panelPosRef.current?.top ?? null,
        collapsed: panelCollapsedRef.current,
      });
    }
  };

  const minimizePanel = () => {
    clearHideTimer();
    panelCollapsedRef.current = true;
    setPanelCollapsed(true);
    setPanelVisible(true);
    savePresentationPanelPref({
      left: panelPosRef.current?.left ?? null,
      top: panelPosRef.current?.top ?? null,
      collapsed: true,
    });
  };

  const restorePanel = () => {
    if (Date.now() - suppressPanelClickRef.current < 250) return;
    panelCollapsedRef.current = false;
    setPanelCollapsed(false);
    setPanelVisible(true);
    savePresentationPanelPref({
      left: panelPosRef.current?.left ?? null,
      top: panelPosRef.current?.top ?? null,
      collapsed: false,
    });
  };

  // Keep a moved panel inside the window when the window shrinks or the panel restores.
  useEffect(() => {
    if (!panelVisible || !panelPos) return;
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    const left = clamp(panelPos.left, 8, maxLeft);
    const top = clamp(panelPos.top, 8, maxTop);
    if (left !== panelPos.left || top !== panelPos.top) {
      const next = { left, top };
      panelPosRef.current = next;
      setPanelPos(next);
      savePresentationPanelPref({ left, top, collapsed: panelCollapsedRef.current });
    }
  }, [panelPos, panelVisible, panelCollapsed, viewport.w, viewport.h]);

  const durationMs =
    transition === 'cut' || reducedMotion
      ? 0
      : Math.round((transition === 'pullback' ? 900 : 680) / Math.max(0.5, speed));
  const easingCss =
    (EASING_OPTIONS.find((option) => option.id === easing) ?? EASING_OPTIONS[0]).css;
  const showMotion = transition !== 'cut' && !reducedMotion;

  // Remove the outgoing layer when its transition has finished.
  useEffect(() => {
    if (!leavingId) return;
    if (!showMotion) {
      setLeavingId(null);
      return;
    }
    const timer = window.setTimeout(() => setLeavingId(null), durationMs + 140);
    return () => window.clearTimeout(timer);
  }, [durationMs, leavingId, nonce, showMotion]);

  const worldMode = mode === 'film' || mode === 'free';
  const positions = useMemo(
    () =>
      worldMode
        ? layoutPages(pages, undefined, undefined, viewport.w)
        : new Map<string, PagePosition>(),
    [worldMode, pages, viewport.w],
  );

  const currentPos = current
    ? positions.get(current.id) ?? {
        id: current.id,
        x: safeIndex * 640,
        y: 0,
        width: 560,
        height: 456,
        railWidth: 0,
        col: 0,
        row: 0,
        column: 0,
        railExtent: 0,
      }
    : null;

  const camera = currentPos
    ? cameraFor(currentPos, viewport, zoom)
    : { x: 0, y: 0, scale: 1 };
  currentPosRef.current = currentPos;
  // Free show previews follow the user's camera, not the film target camera.
  const viewCamera = mode === 'free' && freeView ? freeView : camera;

  const worldPages = useMemo(
    () =>
      worldMode
        ? pages.map((page, i) => {
            const pos = positions.get(page.id) ?? {
              id: page.id,
              x: i * 640,
              y: 0,
              width: 560,
              height: 456,
              railWidth: 0,
              col: 0,
              row: 0,
              column: 0,
              railExtent: 0,
            };
            return { page, pos };
          })
        : [],
    [worldMode, pages, positions],
  );

  // Show real page previews inside the film world for the cards near the camera.
  const filmShotIds = useMemo(() => {
    const ids = new Set<string>();
    if (mode !== 'film' && mode !== 'free') return ids;
    const margin = mode === 'free' ? 0.75 : 0.4;
    const left = -viewport.w * margin;
    const top = -viewport.h * margin;
    const right = viewport.w * (1 + margin);
    const bottom = viewport.h * (1 + margin);
    for (const { page, pos } of worldPages) {
      const x = pos.x * viewCamera.scale + viewCamera.x;
      const y = pos.y * viewCamera.scale + viewCamera.y;
      const w = pos.width * viewCamera.scale;
      const h = pos.height * viewCamera.scale;
      if (x + w >= left && x <= right && y + h >= top && y <= bottom) ids.add(page.id);
    }
    return ids;
  }, [mode, worldPages, viewCamera.scale, viewCamera.x, viewCamera.y, viewport.w, viewport.h]);

  // Keep real previews to a small budget in the film world so the camera stays
  // smooth. The current page and its on-screen neighbours come first; extra
  // on-screen cards keep the light preview.
  const filmRealIds = useMemo(() => {
    const ids = new Set<string>();
    if (mode !== 'film' && mode !== 'free') return ids;
    const budget = viewport.w <= 700 ? 3 : 5;
    const add = (id: string | undefined | null) => {
      if (ids.size >= budget || !id || ids.has(id)) return;
      if (id === current?.id || filmShotIds.has(id)) ids.add(id);
    };
    add(current?.id);
    if (ordered.length > 1) {
      add(ordered[(safeIndex + 1) % ordered.length]?.id);
      add(ordered[(safeIndex - 1 + ordered.length) % ordered.length]?.id);
    }
    if (ids.size >= budget || filmShotIds.size === 0) return ids;
    const centerX = (viewport.w / 2 - viewCamera.x) / viewCamera.scale;
    const centerY = (viewport.h / 2 - viewCamera.y) / viewCamera.scale;
    const candidates = worldPages
      .filter(({ page }) => filmShotIds.has(page.id) && !ids.has(page.id))
      .map(({ page, pos }) => {
        const dx = pos.x + pos.width / 2 - centerX;
        const dy = pos.y + pos.height / 2 - centerY;
        return { page, distance: Math.hypot(dx, dy) };
      })
      .sort(
        (a, b) =>
          a.distance - b.distance ||
          a.page.order - b.page.order ||
          a.page.id.localeCompare(b.page.id),
      );
    for (const { page } of candidates) {
      if (ids.size >= budget) break;
      ids.add(page.id);
    }
    return ids;
  }, [
    mode,
    current,
    ordered,
    safeIndex,
    filmShotIds,
    worldPages,
    viewCamera.x,
    viewCamera.y,
    viewCamera.scale,
    viewport.w,
    viewport.h,
  ]);

  const cubeRef = useRef<HTMLDivElement>(null);

  // Set up the free show camera when the mode opens. It stays where the user
  // leaves it, even when slides advance or autoplay changes.
  useLayoutEffect(() => {
    if (mode !== 'free') {
      freeCamRef.current = null;
      freePointersRef.current.clear();
      freeDragRef.current = null;
      freePinchRef.current = null;
      if (freeViewTimerRef.current !== null) {
        window.clearTimeout(freeViewTimerRef.current);
        freeViewTimerRef.current = null;
      }
      rootRef.current?.classList.remove('is-free-panning');
      setFreeView(null);
      return;
    }
    if (!freeCamRef.current) {
      const pos = currentPosRef.current;
      const base = pos
        ? cameraFor(pos, viewportRef.current, zoomRef.current)
        : { x: 0, y: 0, scale: 1 };
      freeCamRef.current = { ...base };
      setFreeView({ ...base });
    }
    paintFreeCamera(freeCamRef.current);
  }, [mode, paintFreeCamera]);

  // Wheel zoom for the free show camera, anchored at the pointer.
  useEffect(() => {
    if (mode !== 'free') return;
    const el = freeViewportRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const cam = freeCamRef.current;
      if (!cam) return;
      const rect = el.getBoundingClientRect();
      const unit =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(1, rect.height) : 1;
      const raw = (event.deltaY || event.deltaX) * unit;
      if (!raw) return;
      const delta = clamp(raw, -240, 240);
      const factor = clamp(Math.exp(-delta * 0.0018), 0.72, 1.4);
      const scale = clamp(cam.scale * factor, FREE_MIN_SCALE, FREE_MAX_SCALE);
      if (Math.abs(scale - cam.scale) < 0.00001) return;
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const worldX = (px - cam.x) / cam.scale;
      const worldY = (py - cam.y) / cam.scale;
      paintFreeCamera({ scale, x: px - worldX * scale, y: py - worldY * scale });
      scheduleFreeView(140);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [mode, paintFreeCamera, scheduleFreeView]);

  // Cube turns run on the compositor so the 3D faces stay smooth.
  useLayoutEffect(() => {
    if (mode !== 'cube' || !showMotion || nonce === 0) return;
    const cube = cubeRef.current;
    if (!cube) return;
    const duration = Math.max(1, durationMs);
    if (transition === 'fade') {
      const front = cube.querySelector<HTMLElement>('.present-cube-face.is-front:not(.is-leave)');
      const leave = cube.querySelector<HTMLElement>('.present-cube-face.is-leave');
      const anims: Animation[] = [];
      if (front) {
        anims.push(front.animate([{ opacity: 0 }, { opacity: 1 }], { duration, easing: easingCss, fill: 'both' }));
      }
      if (leave) {
        anims.push(leave.animate([{ opacity: 1 }, { opacity: 0 }], { duration, easing: easingCss, fill: 'both' }));
      }
      return () => anims.forEach((anim) => anim.cancel());
    }
    const from: Keyframe = {
      transform: `rotateY(${direction === 'forward' ? 88 : -88}deg)${transition === 'pullback' ? ' scale(0.9)' : ''}`,
      ...(transition === 'pullback' ? { opacity: 0.4 } : {}),
    };
    const to: Keyframe = {
      transform: `rotateY(0deg)${transition === 'pullback' ? ' scale(1)' : ''}`,
      ...(transition === 'pullback' ? { opacity: 1 } : {}),
    };
    const anim = cube.animate([from, to], { duration, easing: easingCss, fill: 'both' });
    return () => anim.cancel();
  }, [mode, transition, direction, nonce, durationMs, easingCss, showMotion]);

  if (!current) {
    return (
      <div className="presentation" data-presentation="true" ref={rootRef} tabIndex={-1}>
        <div className="present-empty">No pages to show. Map a page first.</div>
        <button type="button" className="present-close" data-present-close onClick={exitShow} aria-label="Exit presentation">
          <Icon name="close" size={20} strokeWidth={2} />
        </button>
        <div className="present-edge" data-present-edge="true" aria-hidden="true" />
      </div>
    );
  }

  const leavingPage =
    leavingId && leavingId !== current.id
      ? ordered.find((page) => page.id === leavingId) ?? null
      : null;
  const previousPage = previousId
    ? ordered.find((page) => page.id === previousId) ?? null
    : ordered.length > 1
      ? ordered[(safeIndex - 1 + ordered.length) % ordered.length]
      : null;
  const nextPage = ordered.length > 1 ? ordered[(safeIndex + 1) % ordered.length] : null;
  const prevCubePage = ordered.length > 1 ? ordered[(safeIndex - 1 + ordered.length) % ordered.length] : null;
  const cubeLeftPage = leavingPage && direction === 'forward' ? leavingPage : prevCubePage;
  const cubeRightPage = leavingPage && direction === 'back' ? leavingPage : nextPage;
  const gallerySlots: Array<{
    slot: 'prev2' | 'prev' | 'front' | 'next' | 'next2';
    page: MappedPage;
  }> = [];
  {
    const seen = new Set<string>();
    const add = (offset: number, slot: 'prev2' | 'prev' | 'front' | 'next' | 'next2') => {
      const page = ordered[((safeIndex + offset) % ordered.length + ordered.length) % ordered.length];
      if (!page || seen.has(page.id)) return;
      seen.add(page.id);
      gallerySlots.push({ slot, page });
    };
    add(0, 'front');
    if (ordered.length > 1) {
      add(-1, 'prev');
      add(1, 'next');
      add(-2, 'prev2');
      add(2, 'next2');
    }
  }
  const slideLayers: Array<{ role: 'leaving' | 'current' | 'preload'; page: MappedPage }> = [];
  if (mode === 'slide') {
    if (showMotion && leavingPage && leavingPage.id !== current.id) {
      slideLayers.push({ role: 'leaving', page: leavingPage });
    }
    slideLayers.push({ role: 'current', page: current });
    // Keep the next card preloaded after a move settles, so its preview is ready before
    // the next transition starts.
    if (!leavingId && nextPage && nextPage.id !== current.id) {
      slideLayers.push({ role: 'preload', page: nextPage });
    }
    slideLayers.sort((a, b) => a.page.order - b.page.order || a.page.id.localeCompare(b.page.id));
  }
  const cubeFaces: Array<{ role: 'front' | 'leave' | 'left' | 'right'; page: MappedPage }> = [];
  if (mode === 'cube') {
    if (transition === 'fade') {
      if (leavingPage && leavingPage.id !== current.id) {
        cubeFaces.push({ role: 'leave', page: leavingPage });
      }
    } else {
      if (cubeLeftPage && cubeLeftPage.id !== current.id) {
        cubeFaces.push({ role: 'left', page: cubeLeftPage });
      }
      if (
        cubeRightPage &&
        cubeRightPage.id !== current.id &&
        cubeRightPage.id !== cubeLeftPage?.id
      ) {
        cubeFaces.push({ role: 'right', page: cubeRightPage });
      }
    }
    cubeFaces.push({ role: 'front', page: current });
    cubeFaces.sort((a, b) => a.page.order - b.page.order || a.page.id.localeCompare(b.page.id));
  }
  const gridCards: Array<{
    role: 'center' | 'left' | 'right' | 'up' | 'down';
    page: MappedPage;
  }> = [];
  if (mode === 'grid') {
    const cols = Math.max(1, Math.ceil(Math.sqrt(ordered.length)));
    const row = Math.floor(safeIndex / cols);
    const col = safeIndex % cols;
    const at = (dr: number, dc: number): MappedPage | null => {
      const r = row + dr;
      const c = col + dc;
      if (r < 0 || c < 0 || c >= cols) return null;
      const i = r * cols + c;
      return i >= 0 && i < ordered.length ? ordered[i] : null;
    };
    const add = (role: 'center' | 'left' | 'right' | 'up' | 'down', page: MappedPage | null) => {
      if (page && !gridCards.some((item) => item.page.id === page.id)) {
        gridCards.push({ role, page });
      }
    };
    add('center', current);
    add('left', at(0, -1));
    add('right', at(0, 1));
    add('up', at(-1, 0));
    add('down', at(1, 0));
    gridCards.sort((a, b) => a.page.order - b.page.order || a.page.id.localeCompare(b.page.id));
  }
  const galleryStaged = showMotion && (transition === 'fade' || transition === 'pullback');
  const enterClass = nonce > 0 && showMotion ? ` present-enter is-${transition} is-${direction}` : '';

  const transitionStyle = {
    '--present-dur': `${durationMs}ms`,
    '--present-ease': easingCss,
  } as CSSProperties;

  const panelStyle = panelPos
    ? ({ left: panelPos.left, top: panelPos.top, bottom: 'auto', right: 'auto' } as CSSProperties)
    : undefined;

  return (
    <div
      ref={rootRef}
      className={`presentation is-mode-${mode} is-transition-${transition}${
        labels ? '' : ' hide-labels'
      }${reducedMotion ? ' is-reduced' : ''}`}
      data-presentation="true"
      data-present-mode={mode}
      data-present-transition={transition}
      data-present-order={order}
      data-present-index={safeIndex}
      data-present-count={ordered.length}
      data-present-total-count={allOrdered.length}
      data-present-skip-failed={skipFailed ? 'true' : 'false'}
      data-present-page-id={current.id}
      data-present-paused={autoPlaying ? 'false' : 'true'}
      data-present-autoplay={autoplay ? 'true' : 'false'}
      data-present-labels={labels ? 'on' : 'off'}
      data-present-reduced={reducedMotion ? 'true' : 'false'}
      data-present-panel-visible={panelVisible ? 'true' : 'false'}
      data-present-panel-collapsed={panelCollapsed ? 'true' : 'false'}
      style={transitionStyle}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={`Presentation: ${pageTitle(current)}`}
      onPointerMove={onPointerMove}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onClick={onStageClick}
    >
      <div className="present-stage">
        {mode === 'slide' ? (
          <div className="present-slide">
            {slideLayers.map(({ role, page }) => (
              <div
                key={page.id}
                className={
                  role === 'current'
                    ? `present-card-wrap${enterClass}`
                    : role === 'leaving'
                      ? `present-card-wrap present-leave is-${transition} is-${direction}`
                      : 'present-card-wrap is-preload'
                }
                aria-hidden={role === 'current' ? undefined : 'true'}
                data-present-transition-layer={role === 'current' ? 'true' : undefined}
              >
                <PresentCard page={page} />
              </div>
            ))}
          </div>
        ) : null}

        {mode === 'grid' ? (
          <div className="present-grid" data-present-grid="true">
            {gridCards.map(({ role, page }) => (
              <div
                key={page.id}
                className={`present-grid-card is-${role}`}
                data-present-grid-role={role}
                data-present-grid-page={page.id}
                aria-hidden={role === 'center' ? undefined : 'true'}
              >
                <PresentCard page={page} />
              </div>
            ))}
          </div>
        ) : null}

        {mode === 'gallery' ? (
          galleryStaged ? (
            <div className="present-gallery is-staged">
              <div
                key={current.id}
                className="present-gallery-slot is-front"
                data-present-transition-layer="true"
              >
                <div className={`present-gallery-front${enterClass}`}>
                  <PresentCard page={current} />
                </div>
              </div>
              {leavingPage && leavingPage.id !== current.id ? (
                <div
                  key={leavingPage.id}
                  className="present-gallery-slot is-front is-leave"
                  aria-hidden="true"
                >
                  <div className={`present-gallery-front present-leave is-${transition} is-${direction}`}>
                    <PresentCard page={leavingPage} />
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="present-gallery">
              {[...gallerySlots]
                .sort((a, b) => a.page.order - b.page.order || a.page.id.localeCompare(b.page.id))
                .map(({ slot, page }) => (
                  <div
                    key={page.id}
                    className={`present-gallery-slot is-${slot}`}
                    aria-hidden={slot === 'front' ? undefined : 'true'}
                    data-present-gallery-slot={slot}
                  >
                    <PresentCard page={page} light={viewport.w <= 900 && slot !== 'front'} />
                  </div>
                ))}
            </div>
          )
        ) : null}

        {mode === 'cube' ? (
          <div className="present-cube-scene">
            <div ref={cubeRef} className="present-cube" data-present-transition-layer="true">
              {cubeFaces.map(({ role, page }) => {
                const faceClass =
                  role === 'leave'
                    ? 'is-front is-leave'
                    : role === 'front'
                      ? 'is-front'
                      : role === 'left'
                        ? 'is-left'
                        : 'is-right';
                return (
                  <div
                    key={page.id}
                    className={`present-cube-face ${faceClass}`}
                    aria-hidden={role === 'front' ? undefined : 'true'}
                  >
                    <PresentCard page={page} />
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {mode === 'crawl' ? (
          <div className="present-crawl">
            {previousPage && previousPage.id !== current.id ? (
              <>
                <div className="present-crawl-from" data-crawl-from={previousPage.id}>
                  <MiniCard page={previousPage} light={viewport.w <= 700} />
                </div>
                <svg
                  className="present-crawl-path"
                  viewBox="0 0 220 120"
                  aria-hidden="true"
                  focusable="false"
                  data-crawl-path="true"
                >
                  <path
                    id="present-crawl-curve"
                    className="present-crawl-curve"
                    d="M 4 94 C 70 94, 74 24, 150 24"
                  />
                  <path
                    className="present-crawl-head"
                    d="M 150 24 L 138 17 L 140 31 Z"
                  />
                  {transition !== 'cut' && !reducedMotion ? (
                    <circle className="present-crawl-dot" r="4">
                      <animateMotion
                        dur={`${Math.max(0.7, 1.8 / speed)}s`}
                        repeatCount="indefinite"
                        path="M 4 94 C 70 94, 74 24, 150 24"
                      />
                    </circle>
                  ) : null}
                </svg>
              </>
            ) : null}
            <div
              key={`crawl-${current.id}-${nonce}`}
              className={`present-card-wrap is-crawl-current${enterClass}`}
              data-present-transition-layer="true"
              data-crawl-to={current.id}
            >
              <PresentCard page={current} />
            </div>
          </div>
        ) : null}

        {mode === 'film' || mode === 'free' ? (
          <div
            ref={freeViewportRef}
            className="present-film-viewport"
            data-present-world="true"
          >
            <div
              ref={mode === 'free' ? freeWorldRef : undefined}
              className="present-film-world"
              style={
                mode === 'film'
                  ? {
                      transform: `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.scale})`,
                      transition:
                        transition === 'cut' || reducedMotion
                          ? 'none'
                          : `transform ${durationMs}ms ${easingCss}`,
                    }
                  : undefined
              }
            >
              {worldPages.map(({ page, pos }) => {
                const isCurrent = page.id === current.id;
                const showNear = isCurrent || filmShotIds.has(page.id);
                const data = page.status === 'ok' ? page.data : undefined;
                const realPreview =
                  showNear &&
                  (isCurrent || filmRealIds.has(page.id)) &&
                  Boolean(data?.renderHtml);
                return (
                  <div
                    key={page.id}
                    className={`present-film-card${
                      page.id === current.id ? ' is-current' : ''
                    }${page.status === 'error' ? ' is-error' : ''}${
                      page.id === current.id ? enterClass : ''
                    }`}
                    data-present-film-card={page.id}
                    style={{
                      left: pos.x,
                      top: pos.y,
                      width: pos.width,
                      height: pos.height,
                    }}
                  >
                    <div className="present-film-card-head">
                      <span className="present-film-glyph">
                        {hostOf(page.url).slice(0, 1).toUpperCase()}
                      </span>
                      <span className="present-world-label">
                        <span className="present-film-title">{pageTitle(page)}</span>
                        <span className="present-film-host">{hostOf(page.url)}</span>
                      </span>
                    </div>
                    {realPreview && data ? (
                      <div className="present-film-card-body has-snapshot" aria-hidden="true">
                        <FilmSnapshot
                          data={data}
                          title={pageTitle(page)}
                          cardWidth={pos.width}
                          bodyHeight={pos.height - 36}
                        />
                      </div>
                    ) : showNear && page.status === 'ok' && data ? (
                      <div className="present-film-card-body has-snapshot is-wire" aria-hidden="true">
                        <PagePreview
                          data={data}
                          cardHeight={Math.max(200, pos.height - 36)}
                          expanded
                          activeLinkIds={EMPTY_LINK_IDS}
                        />
                      </div>
                    ) : showNear && page.status === 'loading' ? (
                      <div className="present-film-card-body is-state" aria-hidden="true">
                        <Spinner size={16} />
                      </div>
                    ) : showNear && page.status === 'error' ? (
                      <div className="present-film-card-body is-state" aria-hidden="true">
                        <Icon name="alert" size={16} />
                      </div>
                    ) : (
                      <div className="present-film-card-body" aria-hidden="true">
                        <span className="present-film-line is-strong" />
                        <span className="present-film-line" />
                        <span className="present-film-line is-short" />
                        <span className="present-film-line" />
                        <span className="present-film-line is-short" />
                        <span className="present-film-line" />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>

      <div className="present-dock">
        <button
          type="button"
          className="present-step is-prev"
          data-present-prev-step="true"
          onClick={(event) => {
            event.stopPropagation();
            navigate(-1);
          }}
          aria-label="Previous slide"
          title="Previous slide (Left arrow)"
          disabled={ordered.length < 2}
        >
          <Icon name="arrowRight" size={14} />
        </button>
        <div className="present-counter" aria-live="polite">
          <span>
            {safeIndex + 1} / {ordered.length}
          </span>
          {!autoPlaying ? (
            <span className="present-paused-tag">{playing ? 'Manual' : 'Paused'}</span>
          ) : null}
          <span className="present-counter-site">{pageTitle(current)}</span>
          {ordered.length > 1 && autoplay ? (
            <span
              key={`${current.id}-${nonce}-${timing}`}
              className="present-progress"
              data-present-progress="true"
              aria-hidden="true"
              style={{
                animationDuration: `${Math.max(1, timing)}s`,
                animationPlayState: playing ? 'running' : 'paused',
              }}
            />
          ) : null}
        </div>
        <button
          type="button"
          className="present-step"
          data-present-next-step="true"
          onClick={(event) => {
            event.stopPropagation();
            navigate(1);
          }}
          aria-label="Next slide"
          title="Next slide (Right arrow)"
          disabled={ordered.length < 2}
        >
          <Icon name="arrowRight" size={14} />
        </button>
      </div>

      <button
        type="button"
        className="present-close"
        data-present-close="true"
        onClick={(event) => {
          event.stopPropagation();
          exitShow();
        }}
        aria-label="Exit presentation"
        title="Exit presentation (Esc)"
      >
        <Icon name="close" size={20} strokeWidth={2} />
      </button>

      <div className="present-edge" data-present-edge="true" aria-hidden="true" />

      {panelVisible ? (
        panelCollapsed ? (
          <div
            ref={panelRef}
            className={`present-panel is-collapsed${panelDragging ? ' is-dragging' : ''}`}
            style={panelStyle}
            data-present-panel="true"
            data-present-panel-collapsed="true"
            role="group"
            aria-label="Show controls"
            title="Drag to move · Click to open"
            onClick={(event) => {
              event.stopPropagation();
              restorePanel();
            }}
            onPointerDown={(event) => {
              event.stopPropagation();
              startPanelDrag(event);
            }}
            onPointerMove={(event) => {
              event.stopPropagation();
              movePanelDrag(event);
            }}
            onPointerUp={(event) => {
              event.stopPropagation();
              endPanelDrag(event);
            }}
            onPointerCancel={endPanelDrag}
          >
            <span className="present-panel-grip" aria-hidden="true" />
            <span className="eyebrow">Show controls</span>
            <span className="present-panel-count">
              {safeIndex + 1} of {ordered.length}
            </span>
            <button
              type="button"
              className="present-panel-icon-btn"
              data-present-panel-restore="true"
              aria-label="Restore show controls"
              title="Show controls"
            >
              <Icon name="sliders" size={13} />
            </button>
          </div>
        ) : (
        <div
          ref={panelRef}
          className={`present-panel${panelDragging ? ' is-dragging' : ''}`}
          style={panelStyle}
          data-present-panel="true"
          data-present-panel-collapsed="false"
          role="group"
          aria-label="Show controls"
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          onPointerMove={(event) => event.stopPropagation()}
          onMouseEnter={clearHideTimer}
          onMouseLeave={scheduleHide}
        >
          <div
            className="present-panel-head"
            title="Drag to move the controls"
            onPointerDown={startPanelDrag}
            onPointerMove={movePanelDrag}
            onPointerUp={endPanelDrag}
            onPointerCancel={endPanelDrag}
          >
            <span className="present-panel-drag">
              <span className="present-panel-grip" aria-hidden="true" />
              <span className="eyebrow">Show controls</span>
            </span>
            <span className="present-panel-head-right">
              <span className="present-panel-count">
                {safeIndex + 1} of {ordered.length}
              </span>
              <button
                type="button"
                className="present-panel-icon-btn"
                data-present-panel-minimize="true"
                onClick={minimizePanel}
                aria-label="Minimize show controls"
                title="Minimize show controls"
              >
                <Icon name="minus" size={13} />
              </button>
            </span>
          </div>
          <div className="present-panel-grid">
            <label className="present-field">
              <span>Show style</span>
              <select
                value={mode}
                data-present-mode-select="true"
                onChange={(event) => {
                  const next = event.target.value as ShowMode;
                  setMode(next);
                  if (next === 'crawl' && order === 'map') setOrder('links');
                  setNonce((value) => value + 1);
                }}
              >
                {SHOW_MODES.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="present-field">
              <span>Transition</span>
              <select
                value={transition}
                data-present-transition-select="true"
                onChange={(event) => {
                  setTransition(event.target.value as ShowTransition);
                  setNonce((value) => value + 1);
                }}
              >
                {SHOW_TRANSITIONS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="present-field">
              <span>Selection order</span>
              <select
                value={order}
                data-present-order-select="true"
                onChange={(event) => setOrder(event.target.value as SelectionOrder)}
              >
                {ORDER_OPTIONS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="present-field">
              <span>Easing</span>
              <select
                value={easing}
                data-present-easing="true"
                onChange={(event) => setEasing(event.target.value as ShowEasing)}
              >
                {EASING_OPTIONS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="present-field present-field-wide">
              <span>
                Speed <em>{speed.toFixed(speed % 1 === 0 ? 0 : 2)}×</em>
              </span>
              <input
                type="range"
                min={0.5}
                max={2}
                step={0.25}
                value={speed}
                data-present-speed="true"
                onChange={(event) => setSpeed(Number(event.target.value))}
              />
            </label>
            <label className="present-field present-field-wide">
              <span>
                Time on each card <em>{timing} s</em>
              </span>
              <input
                type="range"
                min={1}
                max={12}
                step={1}
                value={timing}
                data-present-timing="true"
                onChange={(event) => setTiming(Number(event.target.value))}
              />
            </label>
            <label className="present-field present-field-wide">
              <span>
                Zoom <em>{Math.round(zoom * 100)}%</em>
              </span>
              <input
                type="range"
                min={0.6}
                max={1.5}
                step={0.05}
                value={zoom}
                data-present-zoom="true"
                onChange={(event) => {
                  const nextZoom = Number(event.target.value);
                  if (mode === 'free' && zoomRef.current > 0) {
                    zoomFreeAt(nextZoom / zoomRef.current);
                  }
                  setZoom(nextZoom);
                }}
              />
            </label>
            <div className="present-panel-checks">
              <label className="present-check">
                <input
                  type="checkbox"
                  checked={autoplay}
                  data-present-autoplay-toggle="true"
                  onChange={(event) => changeAutoplay(event.target.checked)}
                />
                <span>Autoplay</span>
              </label>
              <label className="present-check">
                <input
                  type="checkbox"
                  checked={labels}
                  data-present-labels-toggle="true"
                  onChange={(event) => setLabels(event.target.checked)}
                />
                <span>Show labels</span>
              </label>
              <label
                className="present-check"
                title={
                  failedCount > 0
                    ? `Leave out ${failedCount} failed card${failedCount === 1 ? '' : 's'}`
                    : 'Leave out cards that failed to load'
                }
              >
                <input
                  type="checkbox"
                  checked={skipFailed}
                  data-present-skip-failed-toggle="true"
                  onChange={(event) => setSkipFailed(event.target.checked)}
                />
                <span>Skip failed cards</span>
              </label>
            </div>
          </div>
          <div className="present-panel-nav">
            <button
              type="button"
              className="present-btn"
              data-present-back="true"
              onClick={() => navigate(-1)}
              title="Previous card (Left arrow)"
            >
              Back
            </button>
            <button
              type="button"
              className="present-btn is-primary"
              data-present-pause="true"
              onClick={togglePause}
              title="Pause or play (Space)"
              aria-pressed={!autoPlaying}
            >
              {autoPlaying ? <Icon name="pause" size={13} /> : <Icon name="play" size={13} />}
              <span>{autoPlaying ? 'Pause' : 'Play'}</span>
            </button>
            <button
              type="button"
              className="present-btn"
              data-present-next="true"
              onClick={() => navigate(1)}
              title="Next card (Right arrow)"
            >
              Next
            </button>
          </div>
          <div className="present-panel-slides" data-present-slides="true">
            <div className="present-slides-head">
              <span className="eyebrow">Slides in show</span>
              <span className="present-slides-head-right">
                <span className="present-panel-count" data-present-slide-count="true">
                  {ordered.length} of {allOrdered.length}
                </span>
                {excludedByPick ? (
                  <button
                    type="button"
                    className="present-slides-all"
                    data-present-slides-all="true"
                    onClick={selectAllSlides}
                    title="Include every slide again"
                  >
                    All
                  </button>
                ) : null}
              </span>
            </div>
            <ul className="present-slide-list" aria-label="Slides in show">
              {allOrdered.map((page, i) => {
                const rawIncluded =
                  selectedSlides === null || selectedSlides.has(page.id);
                const rowSkipped = skippingFailed && page.status === 'error';
                const checked = rawIncluded && !rowSkipped;
                const deckIndex = deckIndexById.get(page.id);
                const isCurrent = deckIndex !== undefined && page.id === current.id;
                const onlySlide =
                  rawIncluded &&
                  !rowSkipped &&
                  (chosenSlides.length <= 1 ||
                    (skippingFailed &&
                      page.status !== 'error' &&
                      liveChosen.length <= 1));
                const disabled = rowSkipped || onlySlide;
                const checkTitle = rowSkipped
                  ? 'Skipped because this card failed to load. Turn off Skip failed cards to include it.'
                  : onlySlide
                    ? 'Keep at least one slide in the show.'
                    : rawIncluded
                      ? 'Leave this slide out of the show'
                      : 'Include this slide in the show';
                const jumpTitle =
                  deckIndex !== undefined
                    ? `${i + 1}. ${pageTitle(page)}`
                    : rowSkipped
                      ? 'Skipped because this card failed to load'
                      : 'Not in this show';
                return (
                  <li
                    key={page.id}
                    className={`present-slide-row${isCurrent ? ' is-current' : ''}${
                      rowSkipped
                        ? ' is-skipped'
                        : rawIncluded
                          ? ''
                          : ' is-excluded'
                    }${page.status === 'error' ? ' is-error' : ''}`}
                    data-present-slide-row={page.id}
                  >
                    <label
                      className="present-slide-include"
                      title={checkTitle}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        data-present-slide-include={page.id}
                        aria-label={`Include slide ${i + 1}: ${pageTitle(page)}`}
                        onChange={() => toggleSlide(page.id)}
                      />
                    </label>
                    <button
                      type="button"
                      className="present-slide-jump"
                      data-present-slide-jump={page.id}
                      data-present-jump={deckIndex}
                      onClick={() => jumpToPage(page.id)}
                      disabled={deckIndex === undefined}
                      aria-label={`Slide ${i + 1}: ${pageTitle(page)}`}
                      aria-current={isCurrent ? 'true' : undefined}
                      title={jumpTitle}
                    >
                      <span className="present-slide-num">{i + 1}</span>
                      <span className="present-slide-title">{pageTitle(page)}</span>
                      <span className="present-slide-host">{hostOf(page.url)}</span>
                    </button>
                    {page.status === 'error' ? (
                      <span className="present-slide-tag">
                        {rowSkipped ? 'Skipped' : 'Failed'}
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
          <p className="present-panel-hint">
            {mode === 'free'
              ? 'Free show: drag the map to pan; scroll or pinch to zoom. '
              : ''}
            Tick a slide to include it; click its name to jump to it. Skip failed cards leaves
            out cards that did not load. Drag the top bar to move this panel. Space pauses; Esc
            ends the show.
          </p>
        </div>
        )
      ) : null}
    </div>
  );
}
