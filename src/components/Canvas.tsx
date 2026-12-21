import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { CardDisplay, MappedPage, PageLink, PagePosition } from '../../shared/types';
import {
  CARD_WIDTH,
  CHROME_HEIGHT,
  MAX_CLOUD_REVEALED,
  MAX_RENDERED_CARDS,
  RAIL_WIDTH,
  RENDER_VIEWPORT_WIDTH,
  ROW_GAP,
} from '../../shared/types';
import { canonicalUrlKey, hostOf, siteDomain } from '../../shared/url';
import { clamp, fmt } from '../lib/format';
import { roundedPolyline } from '../lib/path';
import {
  boundsOfPositions,
  computeLinkNumbers,
  pageBounds,
  unionBounds,
  type Bounds,
} from '../lib/layout';
import type { RawLinkBoxes } from '../lib/measurePage';
import type { TargetLookup } from '../lib/mapState';
import type { CrossLinkMode, RenderFallback } from '../lib/settings';
import type { ScriptFrameContent } from '../lib/scriptFrame';
import { pageHasNoText } from '../lib/pageText';
import { siteGroups } from '../lib/sites';
import { Icon, Spinner } from './Icons';
import { PagePanel } from './PagePanel';

const EMPTY_BOXES: RawLinkBoxes = {};

interface CanvasProps {
  pages: MappedPage[];
  positions: Map<string, PagePosition>;
  selectedId: string | null;
  expandedIds: ReadonlySet<string>;
  enlargedIds: ReadonlySet<string>;
  showAllArrows: boolean;
  crawling: boolean;
  fetchingUrls: ReadonlySet<string>;
  overview: boolean;
  onSetOverview: (open: boolean) => void;
  targets: TargetLookup;
  focusRequest: { pageId: string; nonce: number; at100?: boolean } | null;
  rootBusyUrl: string | null;
  sheetOpen: boolean;
  suspended: boolean;
  cardDisplay: CardDisplay;
  crossLinksEnabled: boolean;
  crossLinkMode: CrossLinkMode;
  fetchExternalEnabled: boolean;
  renderFallback: RenderFallback;
  scriptsOff: boolean;
  cloudMode: boolean;
  unloadNonce: number;
  onScriptContent: (pageId: string, content: ScriptFrameContent) => void;
  fitNonce: number;
  notice: string | null;
  onDismissNotice: () => void;
  onSelectPage: (id: string) => void;
  onSelectPageQuiet: (id: string) => void;
  onOpenLink: (page: MappedPage, link: PageLink) => void;
  onToggleExpand: (id: string) => void;
  onToggleEnlarge: (id: string) => void;
  onAssignNumbersBatch: (changes: Record<string, Record<number, number>>) => void;
  onOpenInspectorList: (id: string) => void;
  onRetryPage: (id: string) => void;
}

interface Camera {
  x: number;
  y: number;
  scale: number;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  cam: Camera;
}

interface PinchState {
  dist: number;
  centerX: number;
  centerY: number;
  cam: Camera;
}

// Automatic fitting of new neighbours stays readable at 60% or more. Manual
// zoom may go down to 2%, and Fit whole map may go to 1% for a very large site.
const AUTO_MIN_SCALE = 0.6;
const MANUAL_MIN_SCALE = 0.02;
const FIT_ALL_MIN_SCALE = 0.01;
const LOW_ZOOM_CARD_SCALE = 0.22;
const CULL_MARGIN = 360;
// Dense maps can have hundreds of cross-site arrows. Draw the most relevant
// ones near the viewport so zooming and panning stay smooth.
const MAX_VISIBLE_CROSSLINKS = 80;
const CROSSLINK_LOW_ZOOM_LIMIT = 48;
// Live page frames only mount for cards close to the visible canvas.
const RENDER_NEAR_MARGIN = 420;
const MAX_SCALE = 1.8;
const SCALE_READOUT_MS = 2200;
const OVERVIEW_MIN_SCALE = 1;
const OVERVIEW_MAX_SCALE = 2.5;

function pagePathOf(page: MappedPage): string {
  if (page.data?.path) return page.data.path || '/';
  try {
    const url = new URL(page.url);
    return `${url.pathname || '/'}${url.search}`;
  } catch {
    return '/';
  }
}

/** Closest free point to `preferred` inside [lo, hi], avoiding forbidden intervals. */
function freeCoordinate(
  lo: number,
  hi: number,
  preferred: number,
  forbidden: Array<[number, number]>,
): number | null {
  if (hi < lo) return null;
  const clipped = forbidden
    .map(([a, b]): [number, number] => [Math.max(lo, Math.min(hi, a)), Math.max(lo, Math.min(hi, b))])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const interval of clipped) {
    const last = merged[merged.length - 1];
    if (last && interval[0] <= last[1] + 0.001) last[1] = Math.max(last[1], interval[1]);
    else merged.push([...interval]);
  }
  const gaps: Array<[number, number]> = [];
  let cursor = lo;
  for (const [a, b] of merged) {
    if (a > cursor + 0.001) gaps.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (cursor < hi - 0.001) gaps.push([cursor, hi]);
  if (gaps.length === 0) return null;
  let best: number | null = null;
  for (const [a, b] of gaps) {
    const point = Math.min(b, Math.max(a, preferred));
    if (best == null || Math.abs(point - preferred) < Math.abs(best - preferred)) best = point;
  }
  return best;
}

// Card-only footprint for fitting several site clusters. Rails are hidden at
// cluster scale, so including them would shrink the cards for no gain.
function cardBoundsOfPositions(positions: Iterable<PagePosition>): Bounds | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const position of positions) {
    minX = Math.min(minX, position.x);
    minY = Math.min(minY, position.y);
    maxX = Math.max(maxX, position.x + position.width);
    maxY = Math.max(maxY, position.y + position.height);
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function fitSpace(width: number, height: number, sheetInset = 0) {
  const compact = width < 640;
  if (compact && sheetInset > 0) {
    // Above a bottom sheet the legend stays clear and the zoom controls are
    // covered, so only a small top margin is needed.
    const sidePad = 10;
    const topPad = 24;
    const bottomPad = 16;
    return {
      sidePad,
      topPad,
      bottomPad,
      usableW: Math.max(80, width - sidePad * 2),
      usableH: Math.max(80, height - topPad - bottomPad),
    };
  }
  const sidePad = compact ? 10 : 24;
  const topPad = compact ? 52 : 60;
  const bottomPad = compact ? 72 : 148;
  return {
    sidePad,
    topPad,
    bottomPad,
    usableW: Math.max(80, width - sidePad * 2),
    usableH: Math.max(80, height - topPad - bottomPad),
  };
}

function EmptyState() {
  return (
    <div className="empty-state">
      <div className="empty-art" aria-hidden="true">
        <svg width="320" height="96" viewBox="0 0 320 96" fill="none">
          <rect
            className="empty-card"
            x="94"
            y="2"
            width="132"
            height="92"
            rx="9"
            fill="#fffefb"
            stroke="#c5c0b4"
            strokeWidth="1"
          />
          <path
            className="empty-head"
            d="M103 2H217A9 9 0 0 1 226 11V14H94V11A9 9 0 0 1 103 2Z"
            fill="#f3f0e9"
          />
          <line className="empty-rule" x1="94" y1="14" x2="226" y2="14" stroke="#e8e4db" strokeWidth="1" />
          <rect className="empty-bar" x="112" y="24" width="44" height="6" rx="4" fill="#c5c0b4" />
          <rect className="empty-bar" x="112" y="34" width="72" height="6" rx="4" fill="#c5c0b4" />
          <rect className="empty-bar" x="112" y="44" width="28" height="6" rx="4" fill="#c5c0b4" />
          <rect
            className="empty-pill"
            x="8"
            y="41"
            width="44"
            height="14"
            rx="7"
            fill="#fffefb"
            stroke="#c5c0b4"
            strokeWidth="1"
          />
          <rect
            className="empty-pill"
            x="268"
            y="41"
            width="44"
            height="14"
            rx="7"
            fill="#fffefb"
            stroke="#c5c0b4"
            strokeWidth="1"
          />
          <line className="empty-internal" x1="94" y1="48" x2="52" y2="48" stroke="#1f5ad6" strokeWidth="1.5" />
          <path className="empty-internal" d="M52 48L57 44L57 52Z" fill="#1f5ad6" />
          <line
            className="empty-external"
            x1="226"
            y1="48"
            x2="268"
            y2="48"
            stroke="#bc5328"
            strokeWidth="1.5"
            strokeDasharray="4 4"
          />
          <path className="empty-external" d="M268 48L263 44L263 52Z" fill="#bc5328" />
        </svg>
      </div>
      <h1 className="empty-title">Map the web, page by page.</h1>
      <p className="empty-line">
        Enter a web address above and select <strong>Map</strong> to see its links.
      </p>
    </div>
  );
}

function CanvasLoading({ url }: { url: string }) {
  const host = hostOf(url);
  return (
    <div className="canvas-loading" role="status" aria-live="polite">
      <Spinner size={18} />
      <div>
        <div className="loading-title">Reading {host}</div>
        <div className="loading-sub">Fetching the HTML and finding its links.</div>
      </div>
    </div>
  );
}

function FullscreenCard({
  page,
  expanded,
  retrying,
  cardDisplay,
  renderFallback,
  scriptsOff,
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
  onClose,
}: {
  page: MappedPage;
  expanded: boolean;
  retrying: boolean;
  cardDisplay: CardDisplay;
  renderFallback: RenderFallback;
  scriptsOff: boolean;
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
  onClose: () => void;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const position = useMemo<PagePosition>(
    () => ({
      id: page.id,
      x: 0,
      y: 0,
      width: size.w,
      height: size.h,
      railWidth: 0,
      col: 0,
      row: 0,
      column: 0,
      railExtent: 0,
    }),
    [page.id, size.w, size.h],
  );

  return (
    <div
      className="card-fullscreen"
      data-card-fullscreen="true"
      role="dialog"
      aria-label={`Full screen card: ${page.data?.title || hostOf(page.url)}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="card-fullscreen-inner" ref={innerRef}>
        {size.w > 0 && size.h > 0 ? (
          <PagePanel
            page={page}
            position={position}
            selected
            expanded={expanded}
            enlarged
            fullscreen
            showAllArrows={false}
            showRails={false}
            cameraScale={1}
            detailLevel="full"
            lowZoomShowHost={false}
            familyState={null}
            cardDisplay={cardDisplay}
            renderFallback={renderFallback}
            scriptsOff={scriptsOff}
            cloudMode={false}
            cloudRevealed
            renderActive
            retrying={retrying}
            targets={targets}
            boxes={boxes}
            onBoxes={onBoxes}
            onReveal={onReveal}
            onScriptContent={onScriptContent}
            onSelect={onSelect}
            onOpenLink={onOpenLink}
            onToggleExpand={onToggleExpand}
            onToggleEnlarge={onToggleEnlarge}
            onOpenInspectorList={onOpenInspectorList}
            onFocusCard={(id) => {
              onClose();
              onFocusCard(id);
            }}
            onRetryPage={onRetryPage}
          />
        ) : null}
      </div>
    </div>
  );
}

export function Canvas({
  pages,
  positions,
  selectedId,
  expandedIds,
  enlargedIds,
  showAllArrows,
  crawling,
  fetchingUrls,
  overview,
  onSetOverview,
  targets,
  focusRequest,
  rootBusyUrl,
  sheetOpen,
  suspended,
  cardDisplay,
  crossLinksEnabled,
  crossLinkMode,
  fetchExternalEnabled,
  renderFallback,
  scriptsOff,
  cloudMode,
  unloadNonce,
  onScriptContent,
  fitNonce,
  notice,
  onDismissNotice,
  onSelectPage,
  onSelectPageQuiet,
  onOpenLink,
  onToggleExpand,
  onToggleEnlarge,
  onAssignNumbersBatch,
  onOpenInspectorList,
  onRetryPage,
}: CanvasProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const zoomReadoutRef = useRef<HTMLButtonElement>(null);
  const cameraRef = useRef<Camera>({ x: 0, y: 0, scale: 1 });
  const [camera, setCamera] = useState<Camera>(cameraRef.current);
  const [dragging, setDragging] = useState(false);
  const [showScale, setShowScale] = useState(false);
  const [viewport, setViewport] = useState({ w: 0, h: 0 });
  const overviewStageRef = useRef<HTMLDivElement>(null);
  const [overviewStage, setOverviewStage] = useState({ w: 0, h: 0 });
  const [overviewView, setOverviewView] = useState({ x: 0, y: 0, scale: 1 });
  const overviewViewRef = useRef(overviewView);
  const overviewRafRef = useRef<number | null>(null);
  const pendingOverviewRef = useRef<{ x: number; y: number; scale: number } | null>(null);
  const overviewDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const [overviewDragging, setOverviewDragging] = useState(false);
  const [familyPageId, setFamilyPageId] = useState<string | null>(null);
  const fullscreenPage = useMemo(() => {
    if (enlargedIds.size === 0) return null;
    for (const id of enlargedIds) {
      const page = pages.find((candidate) => candidate.id === id);
      if (page) return page;
    }
    return null;
  }, [enlargedIds, pages]);
  const positionsRef = useRef(positions);
  const sheetOpenRef = useRef(sheetOpen);
  const selectedIdRef = useRef(selectedId);
  useEffect(() => {
    sheetOpenRef.current = sheetOpen;
  }, [sheetOpen]);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);
  useEffect(() => {
    if (pages.length === 0 && overview) onSetOverview(false);
  }, [pages.length, overview, onSetOverview]);
  useEffect(() => {
    if (!overview) setFamilyPageId(null);
  }, [overview]);
  useLayoutEffect(() => {
    if (!overview) return;
    const el = overviewStageRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setOverviewStage((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    update();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    observer?.observe(el);
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [overview]);

  const clampOverviewView = useCallback((next: { x: number; y: number; scale: number }) => {
    const el = overviewStageRef.current;
    const w = Math.max(120, el?.clientWidth || 320);
    const h = Math.max(120, el?.clientHeight || 240);
    const scale = clamp(next.scale, OVERVIEW_MIN_SCALE, OVERVIEW_MAX_SCALE);
    // Keep half of the stage covered so the tree never slides out of reach.
    const keepW = w * 0.5;
    const keepH = h * 0.5;
    return {
      x: clamp(next.x, keepW - w * scale, w - keepW),
      y: clamp(next.y, keepH - h * scale, h - keepH),
      scale,
    };
  }, []);

  const applyOverviewView = useCallback(
    (next: { x: number; y: number; scale: number }) => {
      const view = clampOverviewView(next);
      overviewViewRef.current = view;
      if (overviewRafRef.current !== null) {
        window.cancelAnimationFrame(overviewRafRef.current);
        overviewRafRef.current = null;
      }
      pendingOverviewRef.current = null;
      setOverviewView((prev) =>
        prev.x === view.x && prev.y === view.y && prev.scale === view.scale ? prev : view,
      );
    },
    [clampOverviewView],
  );

  const queueOverviewView = useCallback(
    (next: { x: number; y: number; scale: number }) => {
      const view = clampOverviewView(next);
      overviewViewRef.current = view;
      pendingOverviewRef.current = view;
      if (overviewRafRef.current !== null) return;
      overviewRafRef.current = window.requestAnimationFrame(() => {
        overviewRafRef.current = null;
        const pending = pendingOverviewRef.current;
        pendingOverviewRef.current = null;
        if (pending) {
          setOverviewView((prev) =>
            prev.x === pending.x && prev.y === pending.y && prev.scale === pending.scale
              ? prev
              : pending,
          );
        }
      });
    },
    [clampOverviewView],
  );

  const panOverview = useCallback(
    (dx: number, dy: number) => {
      const view = overviewViewRef.current;
      queueOverviewView({ scale: view.scale, x: view.x + dx, y: view.y + dy });
    },
    [queueOverviewView],
  );

  const zoomOverview = useCallback(
    (factor: number, anchorX?: number, anchorY?: number) => {
      const el = overviewStageRef.current;
      if (!el) return;
      const view = overviewViewRef.current;
      const scale = clamp(view.scale * factor, OVERVIEW_MIN_SCALE, OVERVIEW_MAX_SCALE);
      if (Math.abs(scale - view.scale) < 0.0001) return;
      const px = anchorX ?? el.clientWidth / 2;
      const py = anchorY ?? el.clientHeight / 2;
      const worldX = (px - view.x) / view.scale;
      const worldY = (py - view.y) / view.scale;
      queueOverviewView({ scale, x: px - worldX * scale, y: py - worldY * scale });
    },
    [queueOverviewView],
  );

  // The overview opens fitted to the stage; pan and zoom reset when it closes.
  useEffect(() => {
    if (overview) {
      applyOverviewView(overviewViewRef.current);
      return;
    }
    if (overviewRafRef.current !== null) {
      window.cancelAnimationFrame(overviewRafRef.current);
      overviewRafRef.current = null;
    }
    pendingOverviewRef.current = null;
    overviewViewRef.current = { x: 0, y: 0, scale: 1 };
    setOverviewView((prev) =>
      prev.x === 0 && prev.y === 0 && prev.scale === 1 ? prev : { x: 0, y: 0, scale: 1 },
    );
    setOverviewDragging(false);
    overviewDragRef.current = null;
  }, [overview, overviewStage.w, overviewStage.h, applyOverviewView]);

  const onOverviewPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button')) return;
    const view = overviewViewRef.current;
    overviewDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: view.x,
      originY: view.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setOverviewDragging(true);
  };

  const onOverviewPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = overviewDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    queueOverviewView({
      scale: overviewViewRef.current.scale,
      x: drag.originX + (event.clientX - drag.startX),
      y: drag.originY + (event.clientY - drag.startY),
    });
  };

  const endOverviewDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = overviewDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    overviewDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setOverviewDragging(false);
  };
  const pageGroups = useMemo(() => siteGroups(pages), [pages]);
  const multiSiteRef = useRef(false);
  multiSiteRef.current = pageGroups.length > 1;
  const [pageBoxes, setPageBoxes] = useState<Record<string, RawLinkBoxes>>({});
  const pendingBoxesRef = useRef<Record<string, RawLinkBoxes>>({});
  const boxesRafRef = useRef<number | null>(null);
  // Many cards report their measured link boxes together. Collect them into
  // one state update per frame so the canvas and its connectors do not rebuild
  // once per card.
  const handleBoxes = useCallback((pageId: string, next: RawLinkBoxes) => {
    pendingBoxesRef.current[pageId] = next;
    if (boxesRafRef.current !== null) return;
    boxesRafRef.current = window.requestAnimationFrame(() => {
      boxesRafRef.current = null;
      const pending = pendingBoxesRef.current;
      pendingBoxesRef.current = {};
      setPageBoxes((prev) => {
        let changed = false;
        const updated: Record<string, RawLinkBoxes> = { ...prev };
        for (const [id, boxes] of Object.entries(pending)) {
          const current = prev[id];
          const empty = Object.keys(boxes).length === 0;
          if (empty) {
            if (!current || Object.keys(current).length === 0) continue;
            updated[id] = boxes;
            changed = true;
          } else if (current !== boxes) {
            updated[id] = boxes;
            changed = true;
          }
        }
        return changed ? updated : prev;
      });
    });
  }, []);
  useEffect(() => {
    return () => {
      if (boxesRafRef.current !== null) window.cancelAnimationFrame(boxesRafRef.current);
    };
  }, []);
  useEffect(() => {
    setPageBoxes((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0 || keys.every((id) => positions.has(id))) return prev;
      const kept: Record<string, RawLinkBoxes> = {};
      for (const id of keys) {
        if (positions.has(id)) kept[id] = prev[id];
      }
      return kept;
    });
  }, [positions]);
  const [renderOrder, setRenderOrder] = useState<string[]>([]);
  const [rendersPaused, setRendersPaused] = useState(false);
  const pausedCameraRef = useRef<Camera | null>(null);
  const lastUnloadRef = useRef(unloadNonce);
  const [cloudRevealed, setCloudRevealed] = useState<ReadonlySet<string>>(() => new Set());
  const prevCloudModeRef = useRef(cloudMode);

  // Reading-order numbers are computed once per page from the measured boxes
  // and stored on the links. Every badge, tag, inspector row and arrow reads
  // that stored number; the rails only sort their rows by y.
  useEffect(() => {
    const changes: Record<string, Record<number, number>> = {};
    let any = false;
    for (const page of pages) {
      if (page.status !== 'ok' || !page.data) continue;
      const boxes = pageBoxes[page.id];
      if (!boxes || Object.keys(boxes).length === 0) continue;
      const numbers = computeLinkNumbers(page.data, boxes);
      const next: Record<number, number> = {};
      let changed = false;
      for (const link of page.data.links) {
        const value = numbers.get(link.id) ?? link.number;
        next[link.id] = value;
        if (value !== link.number) changed = true;
      }
      if (changed) {
        changes[page.id] = next;
        any = true;
      }
    }
    if (any) onAssignNumbersBatch(changes);
  }, [pages, pageBoxes, onAssignNumbersBatch]);

  // Number guard: after layout, every rendered badge must match its rail tag,
  // its inspector row and the stored link number. A mismatch is a real error.
  useEffect(() => {
    // Keep mapping smooth; the check runs again when the run stops.
    if (crawling) return;
    const problems: string[] = [];
    let checked = 0;
    let railChecked = 0;
    let inspectorChecked = 0;

    const pagesById = new Map(pages.map((page) => [page.id, page]));
    const rowByKey = new Map<string, HTMLElement>();
    document.querySelectorAll<HTMLElement>('.side-link-row[data-page-id]').forEach((row) => {
      rowByKey.set(`${row.dataset.pageId}\u0001${row.dataset.linkId}`, row);
    });
    const panels = document.querySelectorAll<HTMLElement>(
      '.page-panel[data-page-id]:not([data-culled])',
    );
    for (const panel of Array.from(panels)) {
      const page = pagesById.get(panel.dataset.pageId ?? '');
      if (!page || page.status !== 'ok' || !page.data) continue;
      const linkById = new Map(page.data.links.map((link) => [link.id, link]));
      const badges = panel.querySelectorAll<HTMLElement>('.page-badge');
      for (const badgeEl of Array.from(badges)) {
        const linkId = Number(badgeEl.dataset.linkId);
        const link = linkById.get(linkId);
        const badgeText = (badgeEl.textContent ?? '').trim();
        if (!link) {
          problems.push(`page ${page.id}: badge ${linkId} has no link record`);
          continue;
        }
        checked += 1;
        if (badgeText !== String(link.number)) {
          problems.push(
            `page ${page.id} link ${link.id}: badge ${badgeText} != stored ${link.number}`,
          );
        }
        if (badgeEl.dataset.linkNumber !== String(link.number)) {
          problems.push(
            `page ${page.id} link ${link.id}: badge attribute ${badgeEl.dataset.linkNumber} != stored ${link.number}`,
          );
        }

        const tagEl = panel.querySelector<HTMLElement>(
          `.link-tag[data-link-id="${linkId}"]`,
        );
        if (tagEl) {
          railChecked += 1;
          const tagText = (tagEl.querySelector('.tag-num')?.textContent ?? '').trim();
          if (tagText !== badgeText) {
            problems.push(
              `page ${page.id} link ${link.id}: rail ${tagText} != badge ${badgeText}`,
            );
          }
          if (tagEl.dataset.linkNumber !== String(link.number)) {
            problems.push(
              `page ${page.id} link ${link.id}: rail attribute ${tagEl.dataset.linkNumber} != badge ${badgeText}`,
            );
          }
        }

        const rowEl = rowByKey.get(`${page.id}\u0001${linkId}`);
        if (rowEl) {
          inspectorChecked += 1;
          const rowText = (rowEl.querySelector('.side-link-num')?.textContent ?? '').trim();
          if (rowText !== badgeText) {
            problems.push(
              `page ${page.id} link ${link.id}: inspector ${rowText} != badge ${badgeText}`,
            );
          }
          if (rowEl.dataset.linkNumber !== String(link.number)) {
            problems.push(
              `page ${page.id} link ${link.id}: inspector attribute ${rowEl.dataset.linkNumber} != badge ${badgeText}`,
            );
          }
        }
      }
    }

    document.documentElement.dataset.wmNumberCheck = problems.length ? 'fail' : 'ok';
    document.documentElement.dataset.wmNumberCheckCount = String(checked);
    document.documentElement.dataset.wmNumberCheckRail = String(railChecked);
    document.documentElement.dataset.wmNumberCheckInspector = String(inspectorChecked);
    if (problems.length > 0) {
      console.error(`Webmapper number check failed: ${problems.join(' | ')}`);
    }
  }, [pages, selectedId, expandedIds, enlargedIds, showAllArrows, pageBoxes, crawling]);
  const animRef = useRef<number | null>(null);
  const fitTimerRef = useRef<number | null>(null);
  const scaleTimerRef = useRef<number | null>(null);
  const lastScaleRevealRef = useRef(0);
  const knownIdsRef = useRef<Set<string>>(new Set());
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragRef = useRef<DragState | null>(null);
  const pinchRef = useRef<PinchState | null>(null);

  const cameraRafRef = useRef<number | null>(null);
  const pendingCameraRef = useRef<Camera | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const paintedScaleRef = useRef<number | null>(null);
  const paintedZoomTextRef = useRef('');
  const scaleHideTimerRef = useRef<number | null>(null);

  // Write the camera straight to the world element. During drag, pinch and
  // wheel gestures this avoids a React render for every frame; React state
  // catches up once the gesture settles.
  const paintCamera = useCallback((next: Camera) => {
    cameraRef.current = next;
    const world = worldRef.current;
    if (world) {
      world.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.scale})`;
      // Panning keeps the scale, so leave the custom property alone. Each
      // write invalidates style on every descendant that reads the variable.
      if (paintedScaleRef.current !== next.scale) {
        paintedScaleRef.current = next.scale;
        world.style.setProperty(
          '--wm-zoom-inv',
          String(1 / Math.max(next.scale, MANUAL_MIN_SCALE)),
        );
        // Long SVG link curves are expensive to re-raster while the world
        // scale changes. Hide the connector layer during the scale gesture
        // and bring it back once the zoom has settled.
        world.classList.add('is-scaling');
        if (scaleHideTimerRef.current !== null) {
          window.clearTimeout(scaleHideTimerRef.current);
        }
        scaleHideTimerRef.current = window.setTimeout(() => {
          scaleHideTimerRef.current = null;
          world.classList.remove('is-scaling');
        }, 170);
      }
    }
    const zoomText = `${Math.round(next.scale * 100)}%`;
    const readout = zoomReadoutRef.current;
    if (readout && paintedZoomTextRef.current !== zoomText) {
      paintedZoomTextRef.current = zoomText;
      readout.textContent = zoomText;
    }
  }, []);

  const cancelSettle = useCallback(() => {
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const settleCamera = useCallback(() => {
    cancelSettle();
    const next = cameraRef.current;
    setCamera((prev) =>
      prev.x === next.x && prev.y === next.y && prev.scale === next.scale ? prev : next,
    );
  }, [cancelSettle]);

  const scheduleSettle = useCallback((delay = 150) => {
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null;
      const next = cameraRef.current;
      setCamera((prev) =>
        prev.x === next.x && prev.y === next.y && prev.scale === next.scale ? prev : next,
      );
    }, delay);
  }, []);

  const applyCamera = useCallback(
    (next: Camera) => {
      paintCamera(next);
      if (cameraRafRef.current !== null) {
        window.cancelAnimationFrame(cameraRafRef.current);
        cameraRafRef.current = null;
      }
      pendingCameraRef.current = null;
      cancelSettle();
      setCamera(next);
    },
    [cancelSettle, paintCamera],
  );

  // Drag, pinch and wheel events can arrive faster than the screen paints.
  // Keep the latest camera in a ref and paint at most once per frame.
  const queueCamera = useCallback(
    (next: Camera) => {
      cameraRef.current = next;
      pendingCameraRef.current = next;
      if (cameraRafRef.current !== null) return;
      cameraRafRef.current = window.requestAnimationFrame(() => {
        cameraRafRef.current = null;
        const pending = pendingCameraRef.current;
        pendingCameraRef.current = null;
        if (pending) paintCamera(pending);
      });
    },
    [paintCamera],
  );

  useLayoutEffect(() => {
    paintCamera(cameraRef.current);
  }, [paintCamera]);

  const stopAnim = useCallback(() => {
    if (animRef.current !== null) {
      cancelAnimationFrame(animRef.current);
      animRef.current = null;
    }
  }, []);

  const animateTo = useCallback(
    (target: Camera, duration = 340) => {
      stopAnim();
      cancelSettle();
      const from = cameraRef.current;
      const started = performance.now();
      const tick = (now: number) => {
        const t = Math.min(1, (now - started) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        if (t >= 1) {
          animRef.current = null;
          paintCamera(target);
          setCamera(target);
          return;
        }
        paintCamera({
          x: from.x + (target.x - from.x) * eased,
          y: from.y + (target.y - from.y) * eased,
          scale: from.scale + (target.scale - from.scale) * eased,
        });
        animRef.current = requestAnimationFrame(tick);
      };
      animRef.current = requestAnimationFrame(tick);
    },
    [cancelSettle, paintCamera, stopAnim],
  );

  const revealScale = useCallback(() => {
    setShowScale(true);
    const now = Date.now();
    if (scaleTimerRef.current !== null && now - lastScaleRevealRef.current < 300) return;
    lastScaleRevealRef.current = now;
    if (scaleTimerRef.current !== null) window.clearTimeout(scaleTimerRef.current);
    scaleTimerRef.current = window.setTimeout(() => {
      scaleTimerRef.current = null;
      setShowScale(false);
    }, SCALE_READOUT_MS);
  }, []);

  useEffect(
    () => () => {
      stopAnim();
      if (cameraRafRef.current !== null) {
        window.cancelAnimationFrame(cameraRafRef.current);
        cameraRafRef.current = null;
      }
      if (overviewRafRef.current !== null) {
        window.cancelAnimationFrame(overviewRafRef.current);
        overviewRafRef.current = null;
      }
      if (fitTimerRef.current !== null) window.clearTimeout(fitTimerRef.current);
      if (scaleTimerRef.current !== null) window.clearTimeout(scaleTimerRef.current);
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
      if (scaleHideTimerRef.current !== null) window.clearTimeout(scaleHideTimerRef.current);
    },
    [stopAnim],
  );

  // Keyboard movement: arrows pan, + / - zoom about the canvas centre,
  // O toggles overview and Escape leaves overview. Typing in the address
  // field is never intercepted.
  useEffect(() => {
    const zoomAtCentre = (factor: number) => {
      const el = viewportRef.current;
      if (!el) return;
      stopAnim();
      const cam = cameraRef.current;
      const scale = clamp(cam.scale * factor, MANUAL_MIN_SCALE, MAX_SCALE);
      if (Math.abs(scale - cam.scale) < 0.00001) return;
      const px = el.clientWidth / 2;
      const py = el.clientHeight / 2;
      const worldX = (px - cam.x) / cam.scale;
      const worldY = (py - cam.y) / cam.scale;
      applyCamera({
        scale,
        x: px - worldX * scale,
        y: py - worldY * scale,
      });
      revealScale();
    };

    const onKey = (event: KeyboardEvent) => {
      if (suspended) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[data-settings-panel], [data-saved-panel], .search-panel')) return;
      const key = event.key;
      if (key === 'Escape') {
        if (fullscreenPage) {
          event.preventDefault();
          onToggleEnlarge(fullscreenPage.id);
          return;
        }
        if (overview) {
          event.preventDefault();
          onSetOverview(false);
        }
        return;
      }
      if (fullscreenPage) return;
      if (key === 'o' || key === 'O') {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        event.preventDefault();
        onSetOverview(!overview);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (overview) {
        const step = 80;
        if (key === 'ArrowLeft') {
          event.preventDefault();
          panOverview(step, 0);
        } else if (key === 'ArrowRight') {
          event.preventDefault();
          panOverview(-step, 0);
        } else if (key === 'ArrowUp') {
          event.preventDefault();
          panOverview(0, step);
        } else if (key === 'ArrowDown') {
          event.preventDefault();
          panOverview(0, -step);
        } else if (key === '+' || key === '=') {
          event.preventDefault();
          zoomOverview(1.2);
        } else if (key === '-' || key === '_') {
          event.preventDefault();
          zoomOverview(1 / 1.2);
        }
        return;
      }
      const cam = cameraRef.current;
      const step = 80;
      if (key === 'ArrowLeft') {
        event.preventDefault();
        stopAnim();
        applyCamera({ ...cam, x: cam.x + step });
      } else if (key === 'ArrowRight') {
        event.preventDefault();
        stopAnim();
        applyCamera({ ...cam, x: cam.x - step });
      } else if (key === 'ArrowUp') {
        event.preventDefault();
        stopAnim();
        applyCamera({ ...cam, y: cam.y + step });
      } else if (key === 'ArrowDown') {
        event.preventDefault();
        stopAnim();
        applyCamera({ ...cam, y: cam.y - step });
      } else if (key === '+' || key === '=') {
        event.preventDefault();
        zoomAtCentre(1.2);
      } else if (key === '-' || key === '_') {
        event.preventDefault();
        zoomAtCentre(1 / 1.2);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [overview, onSetOverview, applyCamera, stopAnim, revealScale, panOverview, zoomOverview, fullscreenPage, onToggleEnlarge, suspended]);


  // Visible canvas size. On narrow screens the inspector is a bottom sheet, so
  // fitting happens in the part of the canvas above the sheet.
  const visibleMetrics = useCallback(() => {
    const el = viewportRef.current;
    const width = el?.clientWidth || 1024;
    const height = el?.clientHeight || 700;
    let bottomInset = 0;
    if (el && sheetOpenRef.current && window.innerWidth <= 700) {
      const panel = el.closest('.workspace')?.querySelector<HTMLElement>('.side-panel');
      if (panel) bottomInset = Math.min(height * 0.7, panel.offsetHeight);
    }
    return { width, height, bottomInset };
  }, []);

  const cameraForBounds = useCallback(
    (bounds: Bounds, scale: number): Camera => {
      const { width, height, bottomInset } = visibleMetrics();
      const visibleHeight = Math.max(160, height - bottomInset);
      const { sidePad, topPad, usableW, usableH } = fitSpace(width, visibleHeight, bottomInset);
      return {
        scale,
        x: sidePad + (usableW - bounds.width * scale) / 2 - bounds.x * scale,
        y: topPad + (usableH - bounds.height * scale) / 2 - bounds.y * scale,
      };
    },
    [visibleMetrics],
  );

  // Default view for one card: show it at 100% with its rails when the rails
  // fit. If 100% does not fit, fit the card itself, never below the 60% floor.
  const fitCardFor = useCallback(
    (pos: PagePosition): Camera => {
      const { width, height, bottomInset } = visibleMetrics();
      const visibleHeight = Math.max(160, height - bottomInset);
      const space = fitSpace(width, visibleHeight, bottomInset);
      const full = pageBounds(pos);
      const fullFit = Math.min(space.usableW / full.width, space.usableH / full.height);
      if (fullFit >= 1) return cameraForBounds(full, 1);
      const card = { x: pos.x, y: pos.y, width: pos.width, height: pos.height };
      const cardFit = Math.min(space.usableW / card.width, space.usableH / card.height);
      // The 60% readability floor cannot hold on 320px screens: a 560px card
      // needs about 54% to fit. Let the floor drop only when a single card
      // would otherwise run off both edges.
      const floor = Math.min(AUTO_MIN_SCALE, Math.max(0.35, cardFit));
      const scale = clamp(Math.min(1, cardFit), floor, 1);
      return cameraForBounds(card, scale);
    },
    [visibleMetrics, cameraForBounds],
  );

  // Fit what fits. Show the whole bounds at 60% or more; if that is impossible,
  // show the selected card at 100% and leave the rest off-canvas.
  const fitMapFor = useCallback(
    (bounds: Bounds, selectedPos?: PagePosition | null): Camera => {
      const { width, height, bottomInset } = visibleMetrics();
      const visibleHeight = Math.max(160, height - bottomInset);
      const space = fitSpace(width, visibleHeight, bottomInset);
      const rawScale = Math.min(space.usableW / bounds.width, space.usableH / bounds.height);
      if (rawScale >= AUTO_MIN_SCALE) {
        const scale = clamp(rawScale, AUTO_MIN_SCALE, 1);
        return cameraForBounds(bounds, scale);
      }
      const fallback =
        selectedPos ??
        (selectedIdRef.current ? positionsRef.current.get(selectedIdRef.current) : undefined) ??
        Array.from(positionsRef.current.values())[0];
      if (fallback) return fitCardFor(fallback);
      return cameraForBounds(bounds, AUTO_MIN_SCALE);
    },
    [visibleMetrics, cameraForBounds, fitCardFor],
  );

  const fitWholeMapFor = useCallback(
    (bounds: Bounds): Camera => {
      const { width, height, bottomInset } = visibleMetrics();
      const visibleHeight = Math.max(160, height - bottomInset);
      const space = fitSpace(width, visibleHeight, bottomInset);
      const rawScale = Math.min(space.usableW / bounds.width, space.usableH / bounds.height);
      const scale = clamp(Math.min(1, rawScale), FIT_ALL_MIN_SCALE, 1);
      return cameraForBounds(bounds, scale);
    },
    [visibleMetrics, cameraForBounds],
  );

  const focusPageAt100 = useCallback(
    (pageId: string) => {
      const pos = positionsRef.current.get(pageId);
      if (!pos) return;
      animateTo(fitCardFor(pos), 340);
    },
    [animateTo, fitCardFor],
  );

  // Opening or closing the narrow-screen inspector changes the visible canvas
  // area. Refit once the sheet has settled; several sites keep every cluster in view.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const all = positionsRef.current.values();
      const bounds = boundsOfPositions(all);
      if (!bounds) return;
      if (multiSiteRef.current) {
        applyCamera(fitWholeMapFor(cardBoundsOfPositions(all) ?? bounds));
        return;
      }
      const selected = selectedIdRef.current
        ? positionsRef.current.get(selectedIdRef.current)
        : undefined;
      applyCamera(fitMapFor(bounds, selected ?? null));
    }, 280);
    return () => window.clearTimeout(timer);
  }, [sheetOpen, applyCamera, fitMapFor, fitWholeMapFor]);

  // Refit when the visible canvas changes size and keep viewport size for edge
  // hints. Several site clusters always stay all in view, down to the fit floor.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => {
      setViewport({ w: el.clientWidth, h: el.clientHeight });
      const bounds = boundsOfPositions(positionsRef.current.values());
      if (!bounds) return;
      if (multiSiteRef.current) {
        const cards = cardBoundsOfPositions(positionsRef.current.values()) ?? bounds;
        applyCamera(fitWholeMapFor(cards));
        return;
      }
      const selected = selectedIdRef.current
        ? positionsRef.current.get(selectedIdRef.current)
        : undefined;
      applyCamera(fitMapFor(bounds, selected ?? null));
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    observer?.observe(el);
    window.addEventListener('resize', update);
    update();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [applyCamera, fitMapFor, fitWholeMapFor]);

  // Wheel zoom. Ctrl + wheel is a trackpad pinch in Chromium-based browsers.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      stopAnim();

      const rect = el.getBoundingClientRect();
      const cam = cameraRef.current;
      const unit =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(1, rect.height) : 1;
      const zoomModifier = event.ctrlKey || event.metaKey;

      if (zoomModifier) {
        const rawDelta = event.deltaY || event.deltaX;
        if (!rawDelta) return;
        const delta = clamp(rawDelta * unit, -240, 240);
        const rate = event.ctrlKey && Math.abs(delta) < 40 ? 0.008 : 0.0018;
        const factor = clamp(Math.exp(-delta * rate), 0.72, 1.4);
        const scale = clamp(cam.scale * factor, MANUAL_MIN_SCALE, MAX_SCALE);
        if (Math.abs(scale - cam.scale) < 0.00001) return;
        const px = event.clientX - rect.left;
        const py = event.clientY - rect.top;
        const worldX = (px - cam.x) / cam.scale;
        const worldY = (py - cam.y) / cam.scale;
        queueCamera({
          scale,
          x: px - worldX * scale,
          y: py - worldY * scale,
        });
        scheduleSettle(170);
        revealScale();
        return;
      }

      let dx = event.deltaX * unit;
      let dy = event.deltaY * unit;
      if (event.shiftKey) {
        dx = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        dy = 0;
      }
      if (!dx && !dy) return;
      queueCamera({
        scale: cam.scale,
        x: cam.x - dx,
        y: cam.y - dy,
      });
      scheduleSettle(170);
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [queueCamera, scheduleSettle, stopAnim, revealScale]);

  // Overview wheel: wheel pans, Shift + wheel pans sideways, Ctrl or Cmd + wheel
  // zooms around the cursor, matching the map.
  useEffect(() => {
    if (!overview) return;
    const el = overviewStageRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const unit =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(1, rect.height) : 1;
      if (event.ctrlKey || event.metaKey) {
        const rawDelta = event.deltaY || event.deltaX;
        if (!rawDelta) return;
        const delta = clamp(rawDelta * unit, -240, 240);
        const rate = event.ctrlKey && Math.abs(delta) < 40 ? 0.008 : 0.0018;
        const factor = clamp(Math.exp(-delta * rate), 0.72, 1.4);
        zoomOverview(factor, event.clientX - rect.left, event.clientY - rect.top);
        return;
      }
      let dx = event.deltaX * unit;
      let dy = event.deltaY * unit;
      if (event.shiftKey) {
        dx = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        dy = 0;
      }
      if (!dx && !dy) return;
      panOverview(-dx, -dy);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [overview, overviewStage.w, panOverview, zoomOverview]);

  useLayoutEffect(() => {
    positionsRef.current = positions;
  }, [positions]);

  // Open on the first card at 100% (or the 60% floor if it is wider than the
  // window). When a child lands, fit parent and child together only if both
  // fit at 60% or more; otherwise keep the new card at 100% and hint the way
  // back to the parent.
  const scheduleFit = useCallback((fn: () => void, delay: number) => {
    if (fitTimerRef.current !== null) window.clearTimeout(fitTimerRef.current);
    fitTimerRef.current = window.setTimeout(() => {
      fitTimerRef.current = null;
      fn();
    }, delay);
  }, []);

  useLayoutEffect(() => {
    const known = knownIdsRef.current;

    if (pages.length === 0) {
      known.clear();
      if (fitTimerRef.current !== null) {
        window.clearTimeout(fitTimerRef.current);
        fitTimerRef.current = null;
      }
      return;
    }

    const newPages = pages.filter((page) => !known.has(page.id));
    if (newPages.length === 0) return;
    const hadPages = known.size > 0;
    for (const page of pages) known.add(page.id);

    const isInitial = newPages.some((page) => page.parentId === null);
    if (isInitial) {
      const multipleSites = siteGroups(pages).length > 1;
      if (hadPages) {
        scheduleFit(() => {
          const all = positionsRef.current.values();
          const bounds =
            (multipleSites ? cardBoundsOfPositions(all) : null) ?? boundsOfPositions(all);
          if (bounds) animateTo(fitWholeMapFor(bounds), 380);
        }, 100);
        return;
      }
      if (multipleSites) {
        // A restored or shared map with several sites opens with every cluster in view.
        const fitClusters = (): Camera | null => {
          const all = positionsRef.current.values();
          const bounds = cardBoundsOfPositions(all) ?? boundsOfPositions(all);
          return bounds ? fitWholeMapFor(bounds) : null;
        };
        const first = fitClusters();
        if (first) applyCamera(first);
        scheduleFit(() => {
          const fresh = fitClusters();
          if (fresh) animateTo(fresh, 220);
        }, 120);
        return;
      }
      const primary = newPages.find((page) => page.parentId === null) ?? newPages[newPages.length - 1];
      const initialPos = positions.get(primary.id);
      if (initialPos) applyCamera(fitCardFor(initialPos));
      scheduleFit(() => {
        const freshPos = positionsRef.current.get(primary.id);
        if (freshPos) animateTo(fitCardFor(freshPos), 220);
      }, 120);
      return;
    }

    if (crawling) {
      // Follow the newest crawled card at a readable scale. Keep the current
      // scale and do not move at all while the newest card is already visible,
      // so the map stays steady instead of jumping on every page.
      scheduleFit(() => {
        const pos = positionsRef.current;
        const primary = newPages[newPages.length - 1];
        const primaryPos = pos.get(primary.id);
        if (!primaryPos) return;
        const fitCam = fitCardFor(primaryPos);
        const targetScale = fitCam.scale;
        const cam = cameraRef.current;
        const { width, height, bottomInset } = visibleMetrics();
        const visH = Math.max(160, height - bottomInset);
        const margin = 18;
        const sx = primaryPos.x * cam.scale + cam.x;
        const sy = primaryPos.y * cam.scale + cam.y;
        const sw = primaryPos.width * cam.scale;
        const sh = primaryPos.height * cam.scale;
        const visible =
          Math.abs(cam.scale - targetScale) < 0.02 &&
          sx >= margin &&
          sy >= margin &&
          sx + sw <= width - margin &&
          sy + sh <= visH - margin;
        if (visible) return;
        animateTo(fitCam, 460);
      }, 120);
      return;
    }

    scheduleFit(() => {
      const pos = positionsRef.current;
      const primary = newPages[newPages.length - 1];
      const primaryPos = pos.get(primary.id);
      if (!primaryPos) return;
      const newBounds = pageBounds(primaryPos);
      const parentPos = primary.parentId ? pos.get(primary.parentId) : undefined;
      const union = parentPos ? unionBounds(pageBounds(parentPos), newBounds) : newBounds;
      animateTo(fitMapFor(union, primaryPos), 380);
    }, 90);
  }, [pages, positions, crawling, applyCamera, animateTo, fitCardFor, fitMapFor, fitWholeMapFor, scheduleFit, visibleMetrics]);

  const fitNonceRef = useRef(fitNonce);
  useEffect(() => {
    if (fitNonceRef.current === fitNonce) return;
    fitNonceRef.current = fitNonce;
    const all = positionsRef.current.values();
    const bounds =
      (siteGroups(pages).length > 1 ? cardBoundsOfPositions(all) : null) ??
      boundsOfPositions(all);
    if (!bounds) return;
    revealScale();
    animateTo(fitWholeMapFor(bounds), 360);
  }, [fitNonce, animateTo, fitWholeMapFor, revealScale, pages]);

  useEffect(() => {
    if (!focusRequest) return;
    const pagePos = positionsRef.current.get(focusRequest.pageId);
    if (!pagePos) return;
    if (focusRequest.at100) {
      const { width, height } = visibleMetrics();
      animateTo(
        {
          scale: 1,
          x: width / 2 - (pagePos.x + pagePos.width / 2),
          y: height / 2 - (pagePos.y + pagePos.height / 2),
        },
        420,
      );
      return;
    }
    animateTo(fitCardFor(pagePos), 420);
  }, [focusRequest, animateTo, fitCardFor, visibleMetrics]);

  const finishPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    try {
      viewportRef.current?.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer capture may already be gone.
    }

    if (pointers.size === 1) {
      const [pointerId, point] = Array.from(pointers.entries())[0];
      pinchRef.current = null;
      dragRef.current = { pointerId, startX: point.x, startY: point.y, cam: cameraRef.current };
    } else if (pointers.size === 0) {
      pinchRef.current = null;
      dragRef.current = null;
      setDragging(false);
      settleCamera();
    } else {
      const pts = Array.from(pointers.values()).slice(0, 2);
      pinchRef.current = {
        dist: Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)),
        centerX: (pts[0].x + pts[1].x) / 2,
        centerY: (pts[0].y + pts[1].y) / 2,
        cam: cameraRef.current,
      };
      dragRef.current = null;
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.target !== event.currentTarget) return;
    cancelSettle();

    stopAnim();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is optional.
    }
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 1) {
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        cam: cameraRef.current,
      };
      setDragging(true);
    } else if (pointersRef.current.size === 2) {
      const pts = Array.from(pointersRef.current.values());
      pinchRef.current = {
        dist: Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)),
        centerX: (pts[0].x + pts[1].x) / 2,
        centerY: (pts[0].y + pts[1].y) / 2,
        cam: cameraRef.current,
      };
      dragRef.current = null;
      setDragging(true);
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    const pinch = pinchRef.current;
    if (pinch && pointers.size >= 2) {
      const pts = Array.from(pointers.values()).slice(0, 2);
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const centerX = (pts[0].x + pts[1].x) / 2;
      const centerY = (pts[0].y + pts[1].y) / 2;
      const scale = clamp(pinch.cam.scale * (dist / pinch.dist), MANUAL_MIN_SCALE, MAX_SCALE);
      const rect = event.currentTarget.getBoundingClientRect();
      const startPx = pinch.centerX - rect.left;
      const startPy = pinch.centerY - rect.top;
      const currentPx = centerX - rect.left;
      const currentPy = centerY - rect.top;
      const worldX = (startPx - pinch.cam.x) / pinch.cam.scale;
      const worldY = (startPy - pinch.cam.y) / pinch.cam.scale;
      queueCamera({
        scale,
        x: currentPx - worldX * scale,
        y: currentPy - worldY * scale,
      });
      if (Math.abs(scale - pinch.cam.scale) > 0.00001) revealScale();
      return;
    }

    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      queueCamera({
        ...drag.cam,
        x: drag.cam.x + (event.clientX - drag.startX),
        y: drag.cam.y + (event.clientY - drag.startY),
      });
    }
  };

  const zoomBy = (factor: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const cam = cameraRef.current;
    const scale = clamp(cam.scale * factor, MANUAL_MIN_SCALE, MAX_SCALE);
    if (Math.abs(scale - cam.scale) < 0.00001) return;
    const cx = el.clientWidth / 2;
    const cy = el.clientHeight / 2;
    const worldX = (cx - cam.x) / cam.scale;
    const worldY = (cy - cam.y) / cam.scale;
    revealScale();
    animateTo({ scale, x: cx - worldX * scale, y: cy - worldY * scale }, 180);
  };

  const resetZoom = () => {
    const el = viewportRef.current;
    if (!el) return;
    const cam = cameraRef.current;
    const cx = el.clientWidth / 2;
    const cy = el.clientHeight / 2;
    const worldX = (cx - cam.x) / cam.scale;
    const worldY = (cy - cam.y) / cam.scale;
    revealScale();
    animateTo({ scale: 1, x: cx - worldX, y: cy - worldY }, 220);
  };

  const fitAll = () => {
    const bounds = boundsOfPositions(positionsRef.current.values());
    if (!bounds) {
      animateTo({ x: 0, y: 0, scale: 1 }, 240);
      return;
    }
    revealScale();
    animateTo(fitWholeMapFor(bounds), 360);
  };

  useEffect(() => {
    const onFitKey = (event: KeyboardEvent) => {
      if ((event.key !== 'f' && event.key !== 'F') || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (suspended) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[data-settings-panel], [data-saved-panel], .search-panel')) return;
      if (overview) return;
      event.preventDefault();
      const bounds = boundsOfPositions(positionsRef.current.values());
      if (!bounds) return;
      revealScale();
      animateTo(fitWholeMapFor(bounds), 360);
    };
    window.addEventListener('keydown', onFitKey);
    return () => window.removeEventListener('keydown', onFitKey);
  }, [overview, animateTo, fitWholeMapFor, revealScale, suspended]);

  // Connector routing depends on layout, measured link boxes and selection,
  // not on the camera. Memoizing keeps zoom and pan smooth with many cards.
  const connectors = useMemo<Array<{
    key: string;
    pageId: string;
    parentId: string;
    parentLinkId: number;
    d: string;
    bodyPath: string | null;
    gapX: number;
    rowGapY: number;
    approachX: number;
    bodyFrom: number;
    bodyTo: number;
    parentCardRight: number;
    parentHead: string;
    childHead: string;
    boxAttr: string;
    exact: boolean;
    active: boolean;
  }>>(() => {
    const pageById = new Map(pages.map((page) => [page.id, page]));
    // Visual row extents for the wrapped depth grid. Connectors route through
    // clear row gutters and column gaps, stepping around intervening rows.
    const rowTop = new Map<number, number>();
  const rowBottom = new Map<number, number>();
  const rowCards = new Map<number, PagePosition[]>();
  for (const pos of positions.values()) {
    const row = pos.row ?? pos.col;
    const top = rowTop.get(row);
    rowTop.set(row, top == null ? pos.y : Math.min(top, pos.y));
    const bottom = rowBottom.get(row);
    rowBottom.set(row, bottom == null ? pos.y + pos.height : Math.max(bottom, pos.y + pos.height));
    const list = rowCards.get(row);
    if (list) list.push(pos);
    else rowCards.set(row, [pos]);
  }
  for (const list of rowCards.values()) list.sort((a, b) => a.x - b.x);

  const routeList: Array<{
    key: string;
    pageId: string;
    parentId: string;
    parentLinkId: number;
    d: string;
    bodyPath: string | null;
    gapX: number;
    rowGapY: number;
    approachX: number;
    bodyFrom: number;
    bodyTo: number;
    parentCardRight: number;
    parentHead: string;
    childHead: string;
    boxAttr: string;
    exact: boolean;
    active: boolean;
  }> = [];

  for (const page of pages) {
    if (!page.parentId || page.parentLinkId == null) continue;
    const parentPage = pageById.get(page.parentId);
    if (parentPage && siteDomain(parentPage.url) !== siteDomain(page.url)) continue;
    const parentPos = positions.get(page.parentId);
    const childPos = positions.get(page.id);
    if (!parentPos || !childPos) continue;

    const parentWidth = parentPos.width || CARD_WIDTH;
    const scale = parentWidth / RENDER_VIEWPORT_WIDTH;
    const rawList = pageBoxes[page.parentId]?.[page.parentLinkId];
    const rawBox = rawList && rawList.length > 0 ? rawList[0] : null;
    let box = {
      x: parentPos.x,
      y: parentPos.y + CHROME_HEIGHT,
      width: 18,
      height: 18,
    };
    if (rawBox) {
      box = {
        x: parentPos.x + rawBox.x * scale,
        y: parentPos.y + CHROME_HEIGHT + rawBox.y * scale,
        width: rawBox.width * scale,
        height: rawBox.height * scale,
      };
    }

    const startY = box.y + box.height / 2;
    const linkRight = box.x + box.width;
    const arrowLen = 8;
    const arrowHalf = 3.8;
    const parentBaseX = linkRight;
    const startX = parentBaseX + arrowLen;
    const parentHead = `M ${fmt(startX)} ${fmt(startY)} L ${fmt(parentBaseX)} ${fmt(startY - arrowHalf)} L ${fmt(parentBaseX)} ${fmt(startY + arrowHalf)} Z`;

    // The child card's left border is exactly childPos.x in world space at
    // every camera scale. Put the arrow tip on that measured edge at the
    // header's centre line; only the arrowhead and the line stay outside it.
    const endY = childPos.y + CHROME_HEIGHT / 2;
    const childEdgeX = childPos.x;
    const childArrowLen = 10;
    const childArrowHalf = 4.2;
    const childTipX = childEdgeX;
    const endX = childEdgeX - childArrowLen;
    const childHead = `M ${fmt(childTipX)} ${fmt(endY)} L ${fmt(endX)} ${fmt(endY - childArrowHalf)} L ${fmt(endX)} ${fmt(endY + childArrowHalf)} Z`;

    const parentCardRight = parentPos.x + parentWidth;
    const parentRail = parentPos.railExtent ?? 0;
    // Centre of the 48 px gutter after the parent's right rail boundary.
    const laneX = Math.max(parentCardRight + parentRail + 24, startX + 16);
    const parentRow = parentPos.row ?? parentPos.col;
    const childRow = childPos.row ?? childPos.col;
    const approachX = childEdgeX - 24;

    const bodyFrom = startX;
    const bodyTo = Math.min(parentCardRight, laneX);
    const hasBody = bodyTo > bodyFrom + 0.01;
    const bodyPath = hasBody
      ? `M ${fmt(bodyFrom)} ${fmt(startY)} L ${fmt(bodyTo)} ${fmt(startY)}`
      : null;
    const gapFrom = hasBody ? bodyTo : startX;

    const points: Array<[number, number]> = [
      [gapFrom, startY],
      [laneX, startY],
    ];
    let curX = laneX;
    const pBottom = rowBottom.get(parentRow) ?? parentPos.y + parentPos.height;
    const pGutter = pBottom + ROW_GAP / 2;
    points.push([laneX, pGutter]);
    let curY = pGutter;

    // Step down through any rows between the parent row and the child row.
    for (let r = parentRow + 1; r < childRow; r += 1) {
      const cards = rowCards.get(r);
      const top = rowTop.get(r);
      const bottom = rowBottom.get(r);
      if (!cards || cards.length === 0 || top == null || bottom == null) continue;
      const spans = cards.map((card) => ({
        l: card.x - (card.railExtent ?? 0),
        r: card.x + card.width + (card.railExtent ?? 0),
      }));
      const clearAt = (x: number) => spans.every((span) => x <= span.l + 0.01 || x >= span.r - 0.01);
      let lane = curX;
      if (!clearAt(lane)) {
        const candidates: number[] = [spans[0].l - 24];
        for (let i = 1; i < spans.length; i += 1) {
          candidates.push((spans[i - 1].r + spans[i].l) / 2);
        }
        candidates.push(spans[spans.length - 1].r + 24);
        lane = candidates.reduce((best, next) =>
          Math.abs(next - curX) < Math.abs(best - curX) ? next : best,
        );
      }
      if (Math.abs(lane - curX) > 0.01) points.push([lane, curY]);
      const below = bottom + ROW_GAP / 2;
      points.push([lane, below]);
      curX = lane;
      curY = below;
    }

    const corridorY = curY;
    if (Math.abs(approachX - curX) > 0.01) points.push([approachX, corridorY]);
    points.push([approachX, endY]);
    points.push([endX, endY]);
    const cleanPoints = points.filter(
      (point, index) =>
        index === 0 ||
        Math.hypot(point[0] - points[index - 1][0], point[1] - points[index - 1][1]) > 0.01,
    );
    const d = roundedPolyline(cleanPoints, 10);

    routeList.push({
      key: `${page.parentId}->${page.id}`,
      pageId: page.id,
      parentId: page.parentId,
      parentLinkId: page.parentLinkId,
      d,
      bodyPath,
      gapX: laneX,
      rowGapY: corridorY,
      approachX,
      bodyFrom,
      bodyTo,
      parentCardRight,
      parentHead,
      childHead,
      boxAttr: `${fmt(box.x)},${fmt(box.y)},${fmt(box.width)},${fmt(box.height)}`,
      exact: Boolean(rawBox),
      active: selectedId === page.id || selectedId === page.parentId,
    });
  }
  return routeList;
  }, [pages, positions, pageBoxes, selectedId]);

  // Links between two mapped sites are drawn as their own curves, both ways.
  // They start at the real measured link box and point at the target card edge.
  // An exact page arrow is drawn when both pages exist. When external fetching
  // is on, an unmapped target is fetched as its own card instead of pointing
  // at a nearby card in the target site's cluster.
  const crossLinks = useMemo<Array<{
    key: string;
    sourceId: string;
    targetId: string;
    linkId: number;
    external: boolean;
    level: 'page' | 'site';
    d: string;
    head: string;
    origin: { x: number; y: number };
    sourceSite: string;
    targetSite: string;
  }>>(() => {
    if (!crossLinksEnabled) return [];
    const positionByPage = positions;
    const aliasMap = new Map<string, MappedPage>();
    const sitePages = new Map<string, MappedPage[]>();
    for (const page of pages) {
      for (const alias of page.aliases) aliasMap.set(canonicalUrlKey(alias), page);
      const pageSiteName = siteDomain(page.url);
      const list = sitePages.get(pageSiteName);
      if (list) list.push(page);
      else sitePages.set(pageSiteName, [page]);
    }
    const seen = new Set<string>();
    const result: Array<{
      key: string;
      sourceId: string;
      targetId: string;
      linkId: number;
      external: boolean;
      level: 'page' | 'site';
      d: string;
      head: string;
      origin: { x: number; y: number };
      sourceSite: string;
      targetSite: string;
    }> = [];
    const ARROW_LEN = 9;
    const ARROW_HALF = 4;

    for (const source of pages) {
      if (source.status !== 'ok' || !source.data) continue;
      const sourcePos = positionByPage.get(source.id);
      if (!sourcePos) continue;
      const sourceSite = siteDomain(source.url);
      const exactTargets = new Map<number, MappedPage>();
      const exactTargetSites = new Set<string>();
      for (const link of source.data.links) {
        const exact = aliasMap.get(canonicalUrlKey(link.url));
        if (!exact || exact.id === source.id) continue;
        const exactSite = siteDomain(exact.url);
        if (exactSite === sourceSite) continue;
        exactTargets.set(link.id, exact);
        exactTargetSites.add(exactSite);
      }
      for (const link of source.data.links) {
        const exact = exactTargets.get(link.id) ?? null;
        const targetSite = exact ? siteDomain(exact.url) : siteDomain(link.url);
        if (targetSite === sourceSite) continue;
        let target: MappedPage | null = null;
        let level: 'page' | 'site' = 'page';
        if (crossLinkMode === 'site') {
          level = 'site';
        } else if (exact) {
          target = exact;
        } else {
          // With external fetching on, wait for the linked page's own card
          // rather than drawing a substitute arrow to another card.
          if (fetchExternalEnabled) continue;
          // With external fetching off, keep the site-cluster hint only when
          // this source page has no exact arrow to that target site yet.
          if (exactTargetSites.has(targetSite)) continue;
          level = 'site';
        }

        // Deduplicate before measuring or searching candidates. A page with
        // many links to the same site must not repeat that work for every link.
        if (level === 'site' && !target) {
          const siteKey = `site:${source.id}->${targetSite}`;
          if (seen.has(siteKey)) continue;
          seen.add(siteKey);
        } else if (target) {
          const pageKey = `page:${source.id}->${target.id}`;
          if (seen.has(pageKey)) continue;
          seen.add(pageKey);
        }

        const sourceScale = sourcePos.width / RENDER_VIEWPORT_WIDTH;
        const rawBox = pageBoxes[source.id]?.[link.id]?.[0];
        const boxLeft = sourcePos.x + (rawBox ? rawBox.x * sourceScale : sourcePos.width / 2);
        const boxTop =
          sourcePos.y + CHROME_HEIGHT + (rawBox ? rawBox.y * sourceScale : sourcePos.height / 2);
        const boxWidth = rawBox ? rawBox.width * sourceScale : 4;
        const boxHeight = rawBox ? rawBox.height * sourceScale : 4;
        const boxCx = boxLeft + boxWidth / 2;
        const boxCy = boxTop + boxHeight / 2;

        if (!target) {
          const candidates = (sitePages.get(targetSite) ?? []).filter((candidate) =>
            positionByPage.has(candidate.id),
          );
          if (candidates.length === 0) continue;
          let best: MappedPage | null = null;
          let bestDistance = Infinity;
          for (const candidate of candidates) {
            const candidatePos = positionByPage.get(candidate.id);
            if (!candidatePos) continue;
            const candidateCx = candidatePos.x + (candidatePos.width || CARD_WIDTH) / 2;
            const candidateCy = candidatePos.y + candidatePos.height / 2;
            const distance = Math.hypot(candidateCx - boxCx, candidateCy - boxCy);
            if (distance < bestDistance) {
              bestDistance = distance;
              best = candidate;
            }
          }
          target = best;
        }
        if (!target) continue;
        const targetPos = positionByPage.get(target.id);
        if (!targetPos) continue;

        const targetWidth = targetPos.width || CARD_WIDTH;
        const targetHeight = targetPos.height;
        const targetCx = targetPos.x + targetWidth / 2;
        const targetCy = targetPos.y + targetHeight / 2;
        const dx = targetCx - boxCx;
        const dy = targetCy - boxCy;
        const horizontal = Math.abs(dx) >= Math.abs(dy);

        let sx = boxCx;
        let sy = boxCy;
        if (rawBox) {
          if (horizontal) {
            sx = dx >= 0 ? boxLeft + boxWidth : boxLeft;
          } else {
            sy = dy >= 0 ? boxTop + boxHeight : boxTop;
          }
        }

        let dirX = 0;
        let dirY = 0;
        let tipX = 0;
        let tipY = 0;
        if (horizontal) {
          dirX = dx >= 0 ? 1 : -1;
          tipX = dx >= 0 ? targetPos.x : targetPos.x + targetWidth;
          tipY = clamp(
            sy,
            targetPos.y + Math.min(24, targetHeight / 3),
            targetPos.y + targetHeight - Math.min(24, targetHeight / 3),
          );
        } else {
          dirY = dy >= 0 ? 1 : -1;
          tipY = dy >= 0 ? targetPos.y : targetPos.y + targetHeight;
          tipX = clamp(
            sx,
            targetPos.x + 16,
            targetPos.x + targetWidth - 16,
          );
        }
        const baseX = tipX - dirX * ARROW_LEN;
        const baseY = tipY - dirY * ARROW_LEN;
        const perpX = -dirY * ARROW_HALF;
        const perpY = dirX * ARROW_HALF;
        const head = `M ${fmt(tipX)} ${fmt(tipY)} L ${fmt(baseX + perpX)} ${fmt(baseY + perpY)} L ${fmt(baseX - perpX)} ${fmt(baseY - perpY)} Z`;
        let d: string;
        if (horizontal) {
          const midX = (sx + baseX) / 2;
          // Opposite directions bow to opposite sides so both arrows stay readable.
          const bow = clamp(Math.abs(dx) * 0.07, 28, 96) * (dirX >= 0 ? 1 : -1);
          d = `M ${fmt(sx)} ${fmt(sy)} C ${fmt(midX)} ${fmt(sy + bow)}, ${fmt(midX)} ${fmt(baseY)}, ${fmt(baseX)} ${fmt(baseY)}`;
        } else {
          const midY = (sy + baseY) / 2;
          const bow = clamp(Math.abs(dy) * 0.07, 28, 96) * (dirY >= 0 ? 1 : -1);
          d = `M ${fmt(sx)} ${fmt(sy)} C ${fmt(sx + bow)} ${fmt(midY)}, ${fmt(baseX)} ${fmt(midY)}, ${fmt(baseX)} ${fmt(baseY)}`;
        }
        result.push({
          key: `${source.id}-${target.id}-${link.id}-${level}`,
          sourceId: source.id,
          targetId: target.id,
          linkId: link.id,
          external: link.external,
          level,
          d,
          head,
          origin: { x: sx, y: sy },
          sourceSite,
          targetSite,
        });
      }
    }
    return result;
  }, [
    pages,
    positions,
    pageBoxes,
    crossLinksEnabled,
    crossLinkMode,
    fetchExternalEnabled,
  ]);

  const renderMetrics = visibleMetrics();
  const visW = viewport.w || renderMetrics.width;
  const visH = Math.max(160, (viewport.h || renderMetrics.height) - renderMetrics.bottomInset);

  // Cards near the visible canvas, closest first (selected card first).
  const nearRenderIds = useMemo(() => {
    if (visW <= 0 || visH <= 0) return [];
    const margin = RENDER_NEAR_MARGIN;
    const centerX = visW / 2;
    const centerY = visH / 2;
    const items: Array<{ id: string; score: number }> = [];
    for (const page of pages) {
      const pos = positions.get(page.id);
      if (!pos) continue;
      const sx = pos.x * camera.scale + camera.x;
      const sy = pos.y * camera.scale + camera.y;
      const sw = pos.width * camera.scale;
      const sh = pos.height * camera.scale;
      if (
        sx + sw < -margin ||
        sx > visW + margin ||
        sy + sh < -margin ||
        sy > visH + margin
      ) {
        continue;
      }
      const score =
        (page.id === selectedId ? -1000 : 0) +
        Math.abs(sx + sw / 2 - centerX) / Math.max(1, visW) +
        Math.abs(sy + sh / 2 - centerY) / Math.max(1, visH);
      items.push({ id: page.id, score });
    }
    items.sort((a, b) => a.score - b.score);
    return items.map((item) => item.id);
  }, [pages, positions, camera.scale, camera.x, camera.y, visW, visH, selectedId]);

  const nearRenderSet = useMemo(() => new Set(nearRenderIds), [nearRenderIds]);
  const renderOrderSet = useMemo(() => new Set(renderOrder), [renderOrder]);
  // Cloud reveals unload as soon as their card leaves the visible canvas.
  const cloudNearSet = useMemo(() => {
    const set = new Set<string>();
    if (!cloudMode || visW <= 0 || visH <= 0) return set;
    for (const page of pages) {
      const pos = positions.get(page.id);
      if (!pos) continue;
      const sx = pos.x * camera.scale + camera.x;
      const sy = pos.y * camera.scale + camera.y;
      const sw = pos.width * camera.scale;
      const sh = pos.height * camera.scale;
      if (sx + sw > -20 && sx < visW + 20 && sy + sh > -20 && sy < visH + 20) {
        set.add(page.id);
      }
    }
    return set;
  }, [pages, positions, camera.scale, camera.x, camera.y, visW, visH, cloudMode]);

  const handleReveal = useCallback((id: string) => {
    setRendersPaused(false);
    setCloudRevealed((prev) => {
      const next = new Set(prev);
      next.delete(id);
      next.add(id);
      while (next.size > MAX_CLOUD_REVEALED) {
        const first = next.values().next().value;
        if (first === undefined) break;
        next.delete(first);
      }
      return next;
    });
  }, []);

  // Drop cloud reveals that left the visible canvas so they unload again.
  useEffect(() => {
    setCloudRevealed((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set([...prev].filter((id) => cloudNearSet.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [cloudNearSet]);

  useEffect(() => {
    if (rendersPaused || cloudMode) {
      setRenderOrder((prev) => (prev.length > 0 ? [] : prev));
      return;
    }
    setRenderOrder((prev) => {
      let kept = prev.filter((id) => nearRenderSet.has(id)).slice(-MAX_RENDERED_CARDS);
      // The selected card (near the screen) always gets a render slot.
      const priority = nearRenderIds[0];
      if (priority && !kept.includes(priority) && nearRenderIds.length > 0) {
        if (kept.length >= MAX_RENDERED_CARDS) kept = kept.slice(1);
        kept = [...kept, priority];
      }
      const keep = new Set(kept);
      const slots = MAX_RENDERED_CARDS - kept.length;
      const additions =
        slots > 0 ? nearRenderIds.filter((id) => !keep.has(id)).slice(0, slots) : [];
      if (additions.length === 0 && kept.length === prev.length && kept.every((id, index) => id === prev[index])) {
        return prev;
      }
      return [...kept, ...additions];
    });
  }, [nearRenderSet, nearRenderIds, rendersPaused, cloudMode]);

  useEffect(() => {
    if (prevCloudModeRef.current === cloudMode) return;
    prevCloudModeRef.current = cloudMode;
    setRendersPaused(false);
    setCloudRevealed(new Set());
  }, [cloudMode]);

  // Unload renders: drop frames and stay unloaded until the next selection,
  // cloud reveal or canvas move.
  useEffect(() => {
    if (unloadNonce === lastUnloadRef.current) return;
    lastUnloadRef.current = unloadNonce;
    pausedCameraRef.current = { ...cameraRef.current };
    setRendersPaused(true);
    setCloudRevealed(new Set());
    setRenderOrder([]);
    setPageBoxes({});
  }, [unloadNonce]);

  useEffect(() => {
    if (!rendersPaused) return;
    const paused = pausedCameraRef.current;
    if (
      paused &&
      (camera.x !== paused.x || camera.y !== paused.y || camera.scale !== paused.scale)
    ) {
      setRendersPaused(false);
    }
  }, [camera, rendersPaused]);

  const prevSelectedRef = useRef(selectedId);
  useEffect(() => {
    if (prevSelectedRef.current === selectedId) return;
    prevSelectedRef.current = selectedId;
    setRendersPaused(false);
  }, [selectedId]);

  // One edge hint per side (left, right, top, bottom), placed at the middle of
  // its edge and kept clear of the legend, the zoom controls and every visible
  // card. Each hint counts the cards off screen on that side and opens the
  // nearest one.
  const hintList = useMemo<Array<{
    side: 'left' | 'right' | 'top' | 'bottom';
    count: number;
    pageId: string;
    number: number;
    x: number;
    y: number;
  }>>(() => {
    const hintList: Array<{
      side: 'left' | 'right' | 'top' | 'bottom';
      count: number;
      pageId: string;
      number: number;
      x: number;
      y: number;
    }> = [];
    if (!overview && visW > 0 && visH > 0) {
    const compact = visW < 640;
    const hintW = 60;
    const hintH = 30;
    const margin = 4;
    const legendRect = { x: 0, y: 0, w: compact ? 190 : 210, h: compact ? 44 : 46 };
    const controlsRect = {
      x: 0,
      y: Math.max(0, visH - (compact ? 54 : 58)),
      w: compact ? 300 : 320,
      h: 60,
    };
    const obstacles: Array<{ x: number; y: number; w: number; h: number }> = [
      legendRect,
      controlsRect,
    ];
    const offscreenBySide: Record<'left' | 'right' | 'top' | 'bottom', Array<{ page: MappedPage; sideGap: number; totalGap: number }>> = {
      left: [],
      right: [],
      top: [],
      bottom: [],
    };
    for (const page of pages) {
      const pos = positions.get(page.id);
      if (!pos) continue;
      const sx = pos.x * camera.scale + camera.x;
      const sy = pos.y * camera.scale + camera.y;
      const sw = pos.width * camera.scale;
      const sh = pos.height * camera.scale;
      const left = sx;
      const right = sx + sw;
      const top = sy;
      const bottom = sy + sh;
      if (right > 0 && left < visW && bottom > 0 && top < visH) {
        obstacles.push({ x: left, y: top, w: sw, h: sh });
      }
      const inside = left >= -0.5 && top >= -0.5 && right <= visW + 0.5 && bottom <= visH + 0.5;
      if (inside) continue;
      const cx = sx + sw / 2;
      const cy = sy + sh / 2;
      const dx = (cx - visW / 2) / Math.max(1, visW);
      const dy = (cy - visH / 2) / Math.max(1, visH);
      const side: 'left' | 'right' | 'top' | 'bottom' =
        Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : dy < 0 ? 'top' : 'bottom';
      const dxGap = right < 0 ? -right : left > visW ? left - visW : 0;
      const dyGap = bottom < 0 ? -bottom : top > visH ? top - visH : 0;
      const sideGap = side === 'left' || side === 'right' ? dxGap : dyGap;
      offscreenBySide[side].push({ page, sideGap, totalGap: Math.hypot(dxGap, dyGap) });
    }

    const sides: Array<'left' | 'right' | 'top' | 'bottom'> = ['left', 'right', 'top', 'bottom'];
    for (const side of sides) {
      const list = offscreenBySide[side];
      if (list.length === 0) continue;
      list.sort((a, b) => a.totalGap - b.totalGap || a.sideGap - b.sideGap || a.page.order - b.page.order);
      const nearest = list[0];
      let x = visW / 2;
      let y = visH / 2;
      if (side === 'left' || side === 'right') {
        const xRect = side === 'left' ? 10 : visW - 10 - hintW;
        const forbidden: Array<[number, number]> = [];
        for (const obs of obstacles) {
          if (obs.x < xRect + hintW + margin && obs.x + obs.w > xRect - margin) {
            forbidden.push([obs.y - margin - hintH / 2, obs.y + obs.h + margin + hintH / 2]);
          }
        }
        const chosen = freeCoordinate(8 + hintH / 2, visH - 8 - hintH / 2, visH / 2, forbidden);
        if (chosen == null) continue;
        y = chosen;
        x = side === 'left' ? 10 : visW - 10;
      } else {
        const xRect = visW / 2 - hintW / 2;
        const forbidden: Array<[number, number]> = [];
        for (const obs of obstacles) {
          if (obs.x < xRect + hintW + margin && obs.x + obs.w > xRect - margin) {
            forbidden.push([obs.y - margin - hintH, obs.y + obs.h + margin]);
          }
        }
        if (side === 'top') {
          const chosen = freeCoordinate(8, visH - 8 - hintH, 8, forbidden);
          if (chosen == null) continue;
          y = chosen;
          x = visW / 2;
        } else {
          const forbiddenBottom: Array<[number, number]> = forbidden.map(([a, b]) => [a + hintH, b + hintH]);
          const chosen = freeCoordinate(8 + hintH, visH - 8, visH - 8, forbiddenBottom);
          if (chosen == null) continue;
          y = chosen;
          x = visW / 2;
        }
      }
      hintList.push({
        side,
        count: list.length,
        pageId: nearest.page.id,
        number: nearest.page.order + 1,
        x,
        y,
      });
    }
    }
    return hintList;
  }, [overview, visW, visH, pages, positions, camera.scale, camera.x, camera.y]);

  const familyActive = Boolean(
    overview && familyPageId && pages.some((page) => page.id === familyPageId),
  );
  const familySet = useMemo(() => {
    const set = new Set<string>();
    if (!familyActive || !familyPageId) return set;
    const pageById = new Map(pages.map((page) => [page.id, page]));
    let current = pageById.get(familyPageId);
    let guard = 0;
    while (current && guard < pages.length + 1) {
      if (set.has(current.id)) break;
      set.add(current.id);
      current = current.parentId ? pageById.get(current.parentId) : undefined;
      guard += 1;
    }
    for (const page of pages) {
      if (page.parentId === familyPageId) set.add(page.id);
    }
    return set;
  }, [familyActive, familyPageId, pages]);

  // Schematic overview geometry: a compact screen-space grid that mirrors the
  // map's depth rows and column order. Rectangles shrink to fit the canvas;
  // the text labels stay at a fixed readable size.
  const overviewModel = useMemo(() => {
    if (!overview || pages.length === 0) return null;

    const stageW = Math.max(120, overviewStage.w || visW || 320);
    const stageH = Math.max(120, overviewStage.h || Math.max(160, (viewport.h || renderMetrics.height) - 64));
    const compactStage = stageW < 480;
    const pad = compactStage ? 12 : stageW < 900 ? 20 : 24;
    const gapBlock = 24;
    const gapLevel = 40;
    const dropGap = 12;
    const availW = Math.max(40, stageW - pad * 2);
    const availH = Math.max(40, stageH - pad * 2);

    const pageById = new Map(pages.map((page) => [page.id, page]));
    const childrenMap = new Map<string, MappedPage[]>();
    const childOrder = new Map<string, number>();
    const rootPages: MappedPage[] = [];

    for (const page of pages) {
      const parent =
        page.parentId && page.parentId !== page.id ? pageById.get(page.parentId) : undefined;
      if (!parent) {
        rootPages.push(page);
        continue;
      }
      const link = parent.data?.links.find((candidate) => candidate.id === page.parentLinkId);
      childOrder.set(page.id, link ? link.number : page.order);
      const list = childrenMap.get(parent.id);
      if (list) list.push(page);
      else childrenMap.set(parent.id, [page]);
    }
    for (const list of childrenMap.values()) {
      list.sort(
        (a, b) =>
          (childOrder.get(a.id) ?? a.order) - (childOrder.get(b.id) ?? b.order) ||
          a.order - b.order ||
          a.id.localeCompare(b.id),
      );
    }
    rootPages.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

    interface TreeNode {
      page: MappedPage;
      children: TreeNode[];
    }

    const buildNode = (page: MappedPage, trail: ReadonlySet<string>): TreeNode => {
      const nextTrail = new Set(trail);
      nextTrail.add(page.id);
      const kids = (childrenMap.get(page.id) ?? []).filter((child) => !nextTrail.has(child.id));
      return { page, children: kids.map((child) => buildNode(child, nextTrail)) };
    };

    const roots: TreeNode[] = [];
    const visited = new Set<string>();
    const markVisited = (node: TreeNode) => {
      visited.add(node.page.id);
      node.children.forEach(markVisited);
    };
    for (const root of rootPages) {
      if (visited.has(root.id)) continue;
      const node = buildNode(root, new Set());
      markVisited(node);
      roots.push(node);
    }
    for (const page of [...pages].sort((a, b) => a.order - b.order)) {
      if (visited.has(page.id)) continue;
      const node = buildNode(page, new Set());
      markVisited(node);
      roots.push(node);
    }

    interface LaidRow {
      blocks: Array<{ node: LaidNode; x: number; y: number }>;
      width: number;
      height: number;
      y: number;
    }

    interface LaidNode {
      page: MappedPage;
      children: LaidNode[];
      rows: LaidRow[];
      w: number;
      h: number;
    }

    const layoutForest = (cellW: number, cellH: number) => {
      const layoutNode = (node: TreeNode): LaidNode => {
        const kids = node.children.map(layoutNode);
        const rows: LaidRow[] = [];
        let current: Array<{ node: LaidNode; x: number; y: number }> = [];
        let currentWidth = 0;
        for (const child of kids) {
          const needed = current.length > 0 ? gapBlock + child.w : child.w;
          if (current.length > 0 && currentWidth + needed > availW + 0.01) {
            rows.push({
              blocks: current,
              width: currentWidth,
              height: Math.max(...current.map((block) => block.node.h)),
              y: 0,
            });
            current = [];
            currentWidth = 0;
          }
          const x =
            current.length > 0
              ? current[current.length - 1].x + current[current.length - 1].node.w + gapBlock
              : 0;
          current.push({ node: child, x, y: 0 });
          currentWidth = x + child.w;
        }
        if (current.length > 0) {
          rows.push({
            blocks: current,
            width: currentWidth,
            height: Math.max(...current.map((block) => block.node.h)),
            y: 0,
          });
        }
        let cursorY = cellH + gapLevel;
        for (const row of rows) {
          row.y = cursorY;
          for (const block of row.blocks) block.y = cursorY;
          cursorY += row.height + gapBlock;
        }
        const childBlockW = rows.reduce((max, row) => Math.max(max, row.width), 0);
        const w = Math.max(cellW, childBlockW);
        const h = rows.length > 0 ? cursorY - gapBlock : cellH;
        return { page: node.page, children: kids, rows, w, h };
      };

      const laidRoots = roots.map(layoutNode);
      const rootPositions: Array<{ node: LaidNode; x: number; y: number }> = [];
      let cursorX = 0;
      let cursorY = 0;
      let rowHeight = 0;
      let maxW = 0;
      for (const root of laidRoots) {
        if (cursorX > 0 && cursorX + root.w > availW + 0.01) {
          cursorX = 0;
          cursorY += rowHeight + gapBlock;
          rowHeight = 0;
        }
        rootPositions.push({ node: root, x: cursorX, y: cursorY });
        cursorX += root.w + gapBlock;
        maxW = Math.max(maxW, cursorX - gapBlock);
        rowHeight = Math.max(rowHeight, root.h);
      }
      const totalH = laidRoots.length > 0 ? cursorY + rowHeight : 0;
      return { rootPositions, width: maxW, height: totalH };
    };

    let chosen: {
      cellW: number;
      cellH: number;
      forest: ReturnType<typeof layoutForest>;
    } | null = null;
    for (let step = 100; step >= 0; step -= 1) {
      const s = step / 100;
      const cellW = Math.round((88 + 44 * s) * 10) / 10;
      const cellH = Math.round((56 + 20 * s) * 10) / 10;
      const forest = layoutForest(cellW, cellH);
      if (forest.width <= availW + 0.01 && forest.height <= availH + 0.01) {
        chosen = { cellW, cellH, forest };
        break;
      }
    }
    if (!chosen) {
      for (let step = 1; step <= 100; step += 1) {
        const t = step / 100;
        const cellW = Math.round((88 - 24 * t) * 10) / 10;
        const cellH = Math.round((56 - 20 * t) * 10) / 10;
        const forest = layoutForest(cellW, cellH);
        if (forest.width <= availW + 0.01 && forest.height <= availH + 0.01) {
          chosen = { cellW, cellH, forest };
          break;
        }
      }
    }
    if (!chosen) {
      const cellW = 88;
      const cellH = 56;
      chosen = { cellW, cellH, forest: layoutForest(cellW, cellH) };
    }
    const cellW = chosen.cellW;
    const cellH = chosen.cellH;

    const rects = new Map<
      string,
      { x: number; y: number; w: number; h: number; level: number }
    >();
    const placeNode = (node: LaidNode, x: number, y: number, level: number): void => {
      rects.set(node.page.id, { x, y, w: cellW, h: cellH, level });
      for (const row of node.rows) {
        for (const block of row.blocks) {
          placeNode(block.node, x + block.x, y + block.y, level + 1);
        }
      }
    };
    for (const rootPos of chosen.forest.rootPositions) {
      placeNode(rootPos.node, pad + rootPos.x, pad + rootPos.y, 0);
    }

    const makeHead = (tipX: number, tipY: number, len: number): string => {
      const half = len * 0.56;
      return `M ${fmt(tipX)} ${fmt(tipY)} L ${fmt(tipX - half)} ${fmt(tipY - len)} L ${fmt(tipX + half)} ${fmt(tipY - len)} Z`;
    };
    const orthogonalPath = (points: Array<[number, number]>): string => {
      const clean = points.filter(
        (point, index) =>
          index === 0 ||
          Math.hypot(point[0] - points[index - 1][0], point[1] - points[index - 1][1]) > 0.05,
      );
      if (clean.length === 0) return '';
      let d = `M ${fmt(clean[0][0])} ${fmt(clean[0][1])}`;
      for (let i = 1; i < clean.length; i += 1) {
        d += ` L ${fmt(clean[i][0])} ${fmt(clean[i][1])}`;
      }
      return d;
    };

    interface OverviewBranch {
      key: string;
      parentId: string;
      childId: string;
      d: string;
      fullD: string;
      head: string;
    }

    interface OverviewTree {
      parentId: string;
      laneY: number;
      trunk: string;
      spine: string;
      branches: OverviewBranch[];
    }

    const trees: OverviewTree[] = [];
    const walkNodes = (
      node: LaidNode,
      absX: number,
      absY: number,
    ): void => {
      const connectedRows: Array<{
        row: LaidRow;
        rowY: number;
        blocks: Array<{ child: LaidNode; cx: number }>;
      }> = [];
      for (const row of node.rows) {
        const blocks = row.blocks
          .filter(
            (block) =>
              block.node.page.parentId === node.page.id &&
              block.node.page.parentLinkId != null,
          )
          .map((block) => ({
            child: block.node,
            cx: absX + block.x + cellW / 2,
          }));
        if (blocks.length > 0) {
          connectedRows.push({ row, rowY: absY + row.y, blocks });
        }
      }
      if (connectedRows.length > 0) {
        const px = absX + cellW / 2;
        const parentBottom = absY + cellH;
        const firstSpineY = connectedRows[0].rowY - dropGap;
        const channelX = absX - 8;
        const spineParts: string[] = [];
        const branches: OverviewBranch[] = [];
        connectedRows.forEach((entry, rowIndex) => {
          const spineY = entry.rowY - dropGap;
          const firstCx = entry.blocks[0].cx;
          const lastCx = entry.blocks[entry.blocks.length - 1].cx;
          if (rowIndex === 0) {
            spineParts.push(`M ${fmt(firstCx)} ${fmt(spineY)} H ${fmt(lastCx)}`);
          } else {
            const lastRowSpine = connectedRows[connectedRows.length - 1].rowY - dropGap;
            if (rowIndex === 1) {
              spineParts.push(`M ${fmt(channelX)} ${fmt(firstSpineY)} H ${fmt(px)}`);
              spineParts.push(`M ${fmt(channelX)} ${fmt(firstSpineY)} V ${fmt(lastRowSpine)}`);
            }
            spineParts.push(`M ${fmt(channelX)} ${fmt(spineY)} H ${fmt(lastCx)}`);
          }
          for (const block of entry.blocks) {
            const childId = block.child.page.id;
            const cx = block.cx;
            const childTop = entry.rowY;
            const drop = Math.max(0, childTop - spineY);
            const headLen = Math.max(2, Math.min(6, drop * 0.8));
            const fullPoints: Array<[number, number]> =
              rowIndex === 0
                ? [
                    [px, parentBottom],
                    [px, spineY],
                    [cx, spineY],
                    [cx, childTop],
                  ]
                : [
                    [px, parentBottom],
                    [px, firstSpineY],
                    [channelX, firstSpineY],
                    [channelX, spineY],
                    [cx, spineY],
                    [cx, childTop],
                  ];
            branches.push({
              key: `${node.page.id}->${childId}`,
              parentId: node.page.id,
              childId,
              d: orthogonalPath([
                [cx, spineY],
                [cx, childTop],
              ]),
              fullD: orthogonalPath(fullPoints),
              head: makeHead(cx, childTop, headLen),
            });
          }
        });
        trees.push({
          parentId: node.page.id,
          laneY: firstSpineY,
          trunk: orthogonalPath([
            [px, parentBottom],
            [px, firstSpineY],
          ]),
          spine: spineParts.join(' '),
          branches,
        });
      }
      for (const row of node.rows) {
        for (const block of row.blocks) {
          walkNodes(block.node, absX + block.x, absY + block.y);
        }
      }
    };
    for (const rootPos of chosen.forest.rootPositions) {
      walkNodes(rootPos.node, pad + rootPos.x, pad + rootPos.y);
    }

    const connectorCount = trees.reduce((sum, tree) => sum + tree.branches.length, 0);

    return {
      stageW,
      stageH,
      cellW,
      cellH,
      rects,
      trees,
      connectorCount,
      showHost: cellW >= 56 && cellH >= 30,
      showPath: cellW >= 88 && cellH >= 52,
      tinyCells: cellW < 88 || cellH < 56,
      items: pages
        .map((page) => ({ page, rect: rects.get(page.id) }))
        .filter(
          (item): item is { page: MappedPage; rect: { x: number; y: number; w: number; h: number; level: number } } =>
            Boolean(item.rect),
        ),
    };
  }, [overview, pages, overviewStage.w, overviewStage.h, viewport.h, renderMetrics.height, visW]);

  const zoomPercent = Math.round(camera.scale * 100);
  const lowZoomScene = camera.scale < LOW_ZOOM_CARD_SCALE;
  // Several clusters already carry a host label above them, so lightweight
  // cards only keep their number at low zoom.
  const showLowZoomHost = camera.scale >= 0.1 && !multiSiteRef.current;
  const cullOffscreen = pages.length > 24;
  // Rails only show at 100% or more. Keep the card scale stable while zoomed
  // in so cards do not recompute badge placement on every zoom settle.
  const panelScale =
    camera.scale < 0.55 ? 0.55 : camera.scale >= 0.9999 ? 1 : camera.scale;

  const visibleCrossLinks = useMemo(() => {
    if (!crossLinksEnabled || crossLinks.length === 0) return [];
    if (lowZoomScene && crossLinks.length > CROSSLINK_LOW_ZOOM_LIMIT) return [];
    if (visW <= 0 || visH <= 0) return crossLinks.slice(0, MAX_VISIBLE_CROSSLINKS);
    const scale = Math.max(0.0001, camera.scale);
    const margin = 280 / scale;
    const left = -camera.x / scale - margin;
    const top = -camera.y / scale - margin;
    const right = (visW - camera.x) / scale + margin;
    const bottom = (visH - camera.y) / scale + margin;
    const near = (pos: PagePosition) =>
      pos.x + pos.width >= left &&
      pos.x <= right &&
      pos.y + pos.height >= top &&
      pos.y <= bottom;
    const selectedPos = selectedId ? positions.get(selectedId) : undefined;
    const selectedNear = Boolean(selectedPos && near(selectedPos));
    const centerX = (visW / 2 - camera.x) / scale;
    const centerY = (visH / 2 - camera.y) / scale;
    const span = Math.max(1, Math.hypot(right - left, bottom - top));
    const candidates: Array<{ link: (typeof crossLinks)[number]; priority: number }> = [];
    for (const link of crossLinks) {
      const sourcePos = positions.get(link.sourceId);
      const targetPos = positions.get(link.targetId);
      if (!sourcePos || !targetPos) continue;
      // Draw a link only when both ends are near the viewport. Links to pages
      // far off screen are invisible anyway and cost a lot to draw when there
      // are many external links.
      if (!near(sourcePos) || !near(targetPos)) continue;
      const selected =
        selectedNear && (link.sourceId === selectedId || link.targetId === selectedId);
      const midX = (sourcePos.x + sourcePos.width / 2 + targetPos.x + targetPos.width / 2) / 2;
      const midY = (sourcePos.y + sourcePos.height / 2 + targetPos.y + targetPos.height / 2) / 2;
      const distance = Math.hypot(midX - centerX, midY - centerY) / span;
      const priority = (selected ? 0 : 10) + (link.level === 'page' ? 0 : 5) + distance;
      candidates.push({ link, priority });
    }
    if (candidates.length > MAX_VISIBLE_CROSSLINKS) {
      candidates.sort((a, b) => a.priority - b.priority);
      candidates.length = MAX_VISIBLE_CROSSLINKS;
    }
    return candidates.map((item) => item.link);
  }, [
    crossLinks,
    crossLinksEnabled,
    lowZoomScene,
    positions,
    camera.scale,
    camera.x,
    camera.y,
    visW,
    visH,
    selectedId,
  ]);

  // Readable site labels sit above each cluster and stay fixed-size on screen.
  const clusterLabels = useMemo(() => {
    if (pages.length === 0 || visW <= 0 || visH <= 0) return [];
    const labels: Array<{ site: string; count: number; x: number; y: number; width: number }> = [];
    const placed: Array<{ x: number; y: number; width: number; height: number }> = [
      { x: 8, y: 10, width: visW < 640 ? 196 : 220, height: 32 },
    ];
    const intersects = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
      a.x < b.x + b.width + 4 &&
      a.x + a.width + 4 > b.x &&
      a.y < b.y + b.height + 4 &&
      a.y + a.height + 4 > b.y;

    for (const group of pageGroups) {
      let minX = Infinity;
      let minY = Infinity;
      for (const page of group.pages) {
        const pos = positions.get(page.id);
        if (!pos) continue;
        minX = Math.min(minX, pos.x);
        minY = Math.min(minY, pos.y);
      }
      if (!Number.isFinite(minX) || !Number.isFinite(minY)) continue;
      const rawSx = minX * camera.scale + camera.x;
      const rawSy = minY * camera.scale + camera.y - 26;
      const width = Math.min(260, 40 + group.site.length * 7.2 + String(group.pages.length).length * 6.4);
      if (rawSx + width < 0 || rawSx > visW || rawSy + 24 < 0 || rawSy > visH) continue;
      const rightOfLegend = 8 + (visW < 640 ? 196 : 220) + 6;
      const xCandidates = Array.from(
        new Set([
          Math.max(8, Math.min(visW - width - 8, rawSx)),
          Math.max(8, Math.min(visW - width - 8, rightOfLegend)),
        ]),
      );
      const yCandidates = [rawSy, rawSy - 28, rawSy + 28, rawSy - 56, rawSy + 56];
      let chosen: { x: number; y: number } | null = null;
      for (const rawY of yCandidates) {
        for (const rawX of xCandidates) {
          const candidate = {
            x: Math.max(8, Math.min(visW - width - 8, rawX)),
            y: Math.max(6, Math.min(visH - 30, rawY)),
            width,
            height: 24,
          };
          if (!placed.some((rect) => intersects(candidate, rect))) {
            chosen = { x: candidate.x, y: candidate.y };
            break;
          }
        }
        if (chosen) break;
      }
      if (!chosen) {
        chosen = {
          x: Math.max(8, Math.min(visW - width - 8, rawSx)),
          y: Math.max(6, Math.min(visH - 30, rawSy)),
        };
      }
      placed.push({ x: chosen.x, y: chosen.y, width, height: 24 });
      labels.push({ site: group.site, count: group.pages.length, x: chosen.x, y: chosen.y, width });
    }
    return labels;
  }, [pages, positions, camera.scale, camera.x, camera.y, visW, visH, pageGroups]);

  return (
    <div className="canvas-host" tabIndex={-1}>
      <div
        ref={viewportRef}
        className={`canvas-viewport${dragging ? ' is-dragging' : ''}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointer}
        onPointerCancel={finishPointer}
        onLostPointerCapture={finishPointer}
      >
        <div
          ref={worldRef}
          className={`world${lowZoomScene ? ' is-low-zoom' : ''}`}
        >
          <svg className="world-connectors" width="1" height="1" aria-hidden="true" focusable="false">
            {connectors.map((connector) => (
              <g
                key={connector.key}
                className={`page-connector${connector.active ? ' is-active' : ''}${connector.exact ? ' is-exact' : ''}${
                  familyActive
                    ? familySet.has(connector.pageId) && familySet.has(connector.parentId)
                      ? ' is-family'
                      : ' is-dim'
                    : ''
                }`}
                data-connector-for={connector.pageId}
                data-family-highlight={
                  familyActive
                    ? familySet.has(connector.pageId) && familySet.has(connector.parentId)
                      ? 'family'
                      : 'dim'
                    : undefined
                }
                data-parent-page-id={connector.parentId}
                data-parent-link-id={connector.parentLinkId}
                data-parent-box={connector.boxAttr}
                data-gap-x={fmt(connector.gapX)}
                data-row-gap-y={fmt(connector.rowGapY)}
                data-approach-x={fmt(connector.approachX)}
                data-parent-card-right={fmt(connector.parentCardRight)}
                data-body-from={fmt(connector.bodyFrom)}
                data-body-to={fmt(connector.bodyTo)}
                data-route="grid"
              >
                {connector.bodyPath ? (
                  <path
                    d={connector.bodyPath}
                    className="connector-line connector-line-body"
                    data-connector-part="body"
                    vectorEffect="non-scaling-stroke"
                  />
                ) : null}
                <path
                  d={connector.d}
                  className="connector-line"
                  data-connector-part="gap"
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={connector.parentHead}
                  className="connector-head connector-head-parent"
                  vectorEffect="non-scaling-stroke"
                />
                <path
                  d={connector.childHead}
                  className="connector-head connector-head-child"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            ))}
            {visibleCrossLinks.map((link) => (
              <g
                key={`cross-${link.key}`}
                className={`cross-link is-${link.external ? 'external' : 'internal'} is-${link.level}${
                  selectedId === link.sourceId || selectedId === link.targetId ? ' is-active' : ''
                }`}
                data-cross-link="true"
                data-cross-level={link.level}
                data-from-page={link.sourceId}
                data-to-page={link.targetId}
                data-from-site={link.sourceSite}
                data-to-site={link.targetSite}
                data-link-id={link.linkId}
              >
                <path
                  className="cross-link-path"
                  d={link.d}
                  vectorEffect="non-scaling-stroke"
                />
                <circle
                  className="cross-link-origin"
                  cx={link.origin.x}
                  cy={link.origin.y}
                  r={3}
                />
                <path
                  className="cross-link-head"
                  d={link.head}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            ))}
          </svg>

          {pages.map((page) => {
            const pos = positions.get(page.id);
            if (!pos) return null;
            const sx = pos.x * camera.scale + camera.x;
            const sy = pos.y * camera.scale + camera.y;
            const sw = pos.width * camera.scale;
            const sh = pos.height * camera.scale;
            const nearViewport =
              sx + sw >= -CULL_MARGIN &&
              sx <= visW + CULL_MARGIN &&
              sy + sh >= -CULL_MARGIN &&
              sy <= visH + CULL_MARGIN;
            const detailLevel = lowZoomScene
              ? 'low'
              : cullOffscreen && !nearViewport
                ? 'culled'
                : 'full';
            const renderActive =
              detailLevel === 'full' &&
              (cloudMode ? cloudRevealed.has(page.id) : renderOrderSet.has(page.id));
            return (
              <PagePanel
                key={page.id}
                page={page}
                position={pos}
                selected={page.id === selectedId}
                expanded={expandedIds.has(page.id)}
                enlarged={false}
                showAllArrows={showAllArrows}
                showRails={
                  !lowZoomScene &&
                  camera.scale >= 0.9999 &&
                  renderMetrics.width >= pos.width + (pos.railWidth || RAIL_WIDTH) * 2 + 20
                }
                cameraScale={panelScale}
                detailLevel={detailLevel}
                lowZoomShowHost={showLowZoomHost}
                familyState={familyActive ? (familySet.has(page.id) ? 'family' : 'dim') : null}
                cardDisplay={cardDisplay}
                renderFallback={renderFallback}
                scriptsOff={scriptsOff}
                cloudMode={cloudMode}
                cloudRevealed={cloudRevealed.has(page.id)}
                renderActive={renderActive}
                retrying={fetchingUrls.has(canonicalUrlKey(page.url))}
                targets={targets}
                boxes={pageBoxes[page.id] ?? EMPTY_BOXES}
                onBoxes={handleBoxes}
                onReveal={handleReveal}
                onScriptContent={onScriptContent}
                onSelect={onSelectPage}
                onOpenLink={onOpenLink}
                onToggleExpand={onToggleExpand}
                onToggleEnlarge={onToggleEnlarge}
                onOpenInspectorList={onOpenInspectorList}
                onFocusCard={focusPageAt100}
                onRetryPage={onRetryPage}
              />
            );
          })}
        </div>
      </div>

      {!overview && clusterLabels.length > 0 ? (
        <div className="cluster-labels" aria-hidden="true">
          {clusterLabels.map((label) => (
            <span
              key={label.site}
              className="cluster-label"
              style={{ left: label.x, top: label.y, maxWidth: label.width }}
              data-cluster-site={label.site}
              data-cluster-count={label.count}
            >
              <span className="cluster-label-name">{label.site}</span>
              <span className="cluster-label-count">{label.count}</span>
            </span>
          ))}
        </div>
      ) : null}

      {!overview
        ? hintList.map((hint) => (
            <button
              key={`hint-${hint.side}`}
              type="button"
              className={`edge-hint is-${hint.side}`}
              style={{ left: hint.x, top: hint.y }}
              data-edge-hint={hint.side}
              data-edge-count={hint.count}
              data-card-number={hint.number}
              aria-label={`${hint.count} ${hint.count === 1 ? 'card' : 'cards'} off screen to the ${hint.side}. Show card ${hint.number}.`}
              title={`${hint.count} ${hint.count === 1 ? 'card' : 'cards'} off screen to the ${hint.side} — show card ${hint.number}`}
              onClick={() => {
                onSelectPageQuiet(hint.pageId);
                window.setTimeout(() => focusPageAt100(hint.pageId), 40);
              }}
            >
              <svg width="18" height="12" viewBox="0 0 18 12" aria-hidden="true" focusable="false">
                <path d="M2 6H16M11 1.8L16 6L11 10.2" />
              </svg>
              <span className="edge-hint-num">{hint.count}</span>
            </button>
          ))
        : null}

      {pages.length === 0 && rootBusyUrl ? <CanvasLoading url={rootBusyUrl} /> : null}
      {pages.length === 0 && !rootBusyUrl ? <EmptyState /> : null}

      {pages.length > 0 || !rootBusyUrl ? (
        <div className="canvas-legend" aria-label="Line styles">
          <span className="legend-item is-internal">
            <svg className="legend-line" width="32" height="12" viewBox="0 0 32 12" aria-hidden="true">
              <path className="legend-line-stroke is-solid" d="M 1 6 H 25" />
              <path className="legend-line-head" d="M 31 6 L 23 2.6 L 23 9.4 Z" />
            </svg>
            Internal
          </span>
          <span className="legend-item is-external">
            <svg className="legend-line" width="32" height="12" viewBox="0 0 32 12" aria-hidden="true">
              <path className="legend-line-stroke is-dashed" d="M 1 6 H 25" />
              <path className="legend-line-head" d="M 31 6 L 23 2.6 L 23 9.4 Z" />
            </svg>
            External
          </span>
        </div>
      ) : null}

      {notice ? (
        <div className="canvas-notice" role="status">
          <Icon name="info" size={14} />
          <span>{notice}</span>
          <button type="button" className="notice-close" onClick={onDismissNotice} aria-label="Dismiss message">
            <Icon name="close" size={13} />
          </button>
        </div>
      ) : null}

      <div className="canvas-controls" role="group" aria-label="Canvas zoom">
        <button type="button" className="ctrl-btn" onClick={() => zoomBy(0.8)} aria-label="Zoom out" title="Zoom out">
          <Icon name="minus" size={15} />
        </button>
        <button
          ref={zoomReadoutRef}
          type="button"
          className={`ctrl-zoom${showScale ? '' : ' is-hidden'}`}
          onClick={resetZoom}
          title="Reset zoom to 100%"
          tabIndex={showScale ? 0 : -1}
          aria-hidden={!showScale}
        >
          {`${zoomPercent}%`}
        </button>
        <button type="button" className="ctrl-btn" onClick={() => zoomBy(1.25)} aria-label="Zoom in" title="Zoom in">
          <Icon name="plus" size={15} />
        </button>
        <span className="ctrl-divider" aria-hidden="true" />
        <button
          type="button"
          className={`ctrl-btn ctrl-overview${overview ? ' is-active' : ''}`}
          onClick={() => onSetOverview(!overview)}
          aria-pressed={overview}
          aria-label="Open map overview"
          title="Overview: small schematic of the whole map"
        >
          <Icon name="grid" size={14} />
          <span>Overview</span>
        </button>
        <button
          type="button"
          className="ctrl-btn ctrl-fit"
          onClick={fitAll}
          aria-label="Fit whole map in view"
          title="Fit whole map in view (F)"
          data-fit-whole-map="true"
        >
          <Icon name="fit" size={15} />
          <span>Fit whole map</span>
        </button>
      </div>

      {fullscreenPage ? (
        <FullscreenCard
          page={fullscreenPage}
          expanded={expandedIds.has(fullscreenPage.id)}
          retrying={fetchingUrls.has(canonicalUrlKey(fullscreenPage.url))}
          cardDisplay={cardDisplay}
          renderFallback={renderFallback}
          scriptsOff={scriptsOff}
          targets={targets}
          boxes={pageBoxes[fullscreenPage.id] ?? EMPTY_BOXES}
          onBoxes={handleBoxes}
          onReveal={handleReveal}
          onScriptContent={onScriptContent}
          onSelect={onSelectPage}
          onOpenLink={onOpenLink}
          onToggleExpand={onToggleExpand}
          onToggleEnlarge={onToggleEnlarge}
          onOpenInspectorList={onOpenInspectorList}
          onFocusCard={focusPageAt100}
          onRetryPage={onRetryPage}
          onClose={() => onToggleEnlarge(fullscreenPage.id)}
        />
      ) : null}

      {overview && overviewModel ? (
        <div className="overview-layer" role="dialog" aria-label="Map overview" data-overview-tree="true">
          <div className="overview-head">
            <div className="overview-head-text">
              <span className="eyebrow">Overview</span>
              <span className="overview-title">
                {pages.length} {pages.length === 1 ? 'page' : 'pages'} · tree view
              </span>
            </div>
            <button type="button" className="overview-close" onClick={() => onSetOverview(false)}>
              <Icon name="close" size={14} />
              <span>Back to map</span>
            </button>
          </div>
          <div
            className={`overview-stage${overviewDragging ? ' is-dragging' : ''}`}
            ref={overviewStageRef}
            onPointerDown={onOverviewPointerDown}
            onPointerMove={onOverviewPointerMove}
            onPointerUp={endOverviewDrag}
            onPointerCancel={endOverviewDrag}
          >
            <div
              className="overview-content"
              style={{
                width: overviewModel.stageW,
                height: overviewModel.stageH,
                transform: `translate(${fmt(overviewView.x)}px, ${fmt(overviewView.y)}px) scale(${fmt(overviewView.scale)})`,
              }}
            >
            <svg
              className="overview-lines"
              width={overviewModel.stageW}
              height={overviewModel.stageH}
              viewBox={`0 0 ${fmt(overviewModel.stageW)} ${fmt(overviewModel.stageH)}`}
              data-overview-connector-count={overviewModel.connectorCount}
              aria-hidden="true"
              focusable="false"
            >
              {overviewModel.trees.map((tree) => {
                const treeFamily = familyActive && familySet.has(tree.parentId);
                return (
                  <g
                    key={`ov-tree-${tree.parentId}`}
                    className={`overview-connector-group${familyActive ? (treeFamily ? ' has-family' : ' is-dim') : ''}`}
                    data-overview-parent={tree.parentId}
                    data-overview-family={
                      familyActive ? (treeFamily ? 'family' : 'dim') : undefined
                    }
                    data-overview-lane-y={fmt(tree.laneY)}
                  >
                    <path
                      className="overview-connector overview-trunk"
                      data-overview-parent={tree.parentId}
                      data-overview-trunk="true"
                      d={tree.trunk}
                    />
                    <path
                      className="overview-connector overview-spine"
                      data-overview-parent={tree.parentId}
                      data-overview-spine="true"
                      d={tree.spine}
                    />
                    {tree.branches.map((branch) => {
                      const branchDim =
                        familyActive && !(treeFamily && familySet.has(branch.childId));
                      return (
                        <g
                          key={`ov-branch-${branch.key}`}
                          className={`overview-connector-branch${branchDim ? ' is-dim' : ''}`}
                          data-overview-parent={tree.parentId}
                          data-overview-child={branch.childId}
                          data-overview-link={branch.key}
                          data-overview-connector="true"
                          data-overview-kind="tree"
                        >
                          <path
                            className="overview-connector overview-branch"
                            data-overview-parent={tree.parentId}
                            data-overview-child={branch.childId}
                            d={branch.d}
                          />
                          <path className="overview-connector-head" d={branch.head} />
                        </g>
                      );
                    })}
                  </g>
                );
              })}
              {familyActive
                ? overviewModel.trees.flatMap((tree) =>
                    familySet.has(tree.parentId)
                      ? tree.branches
                          .filter((branch) => familySet.has(branch.childId))
                          .map((branch) => (
                            <g
                              key={`ov-family-${branch.key}`}
                              className="overview-family-edge"
                              data-overview-family-from={tree.parentId}
                              data-overview-family-to={branch.childId}
                            >
                              <path
                                className="overview-connector overview-highlight"
                                d={branch.fullD}
                              />
                              <path
                                className="overview-connector-head overview-highlight-head"
                                d={branch.head}
                              />
                            </g>
                          ))
                      : [],
                  )
                : null}
            </svg>
            {overviewModel.items.map(({ page }) => {
              const rect = overviewModel.rects.get(page.id);
              if (!rect) return null;
              const running = page.aliases.some((alias) => fetchingUrls.has(alias));
              const path = pagePathOf(page);
              const host = hostOf(page.url);
              const emptyPage = page.status === 'ok' && Boolean(page.data) && pageHasNoText(page.data);
              const openCard = () => {
                setFamilyPageId(null);
                onSetOverview(false);
                onSelectPageQuiet(page.id);
                window.setTimeout(() => focusPageAt100(page.id), 80);
              };
              const inFamily = familySet.has(page.id);
              const focusFamily = () => setFamilyPageId(page.id);
              const clearFamily = () =>
                setFamilyPageId((current) => (current === page.id ? null : current));
              return (
                <button
                  key={`ov-${page.id}`}
                  type="button"
                  className={`overview-card${
                    page.id === selectedId ? ' is-selected' : ''
                  }${running ? ' is-running' : ''}${
                    page.status === 'error' ? ' is-error' : ''
                  }${emptyPage ? ' is-empty' : ''}${
                    familyActive ? (inFamily ? ' is-family' : ' is-dim') : ''
                  }${overviewModel.tinyCells ? ' is-tiny' : ''}`}
                  style={{
                    left: rect.x,
                    top: rect.y,
                    width: rect.w,
                    height: rect.h,
                  }}
                  data-overview-card={page.id}
                  data-card-number={page.order + 1}
                  data-overview-running={running ? 'true' : undefined}
                  data-family-highlight={
                    familyActive ? (inFamily ? 'family' : 'dim') : undefined
                  }
                  aria-label={`Card ${page.order + 1}: ${host}${path}${
                    emptyPage ? '. No text on this page' : ''
                  }${running ? '. Current crawler card' : ''}. Open at full size.`}
                  title={`Card ${page.order + 1} · ${host}${path}${
                    emptyPage ? ' · no text on this page' : ''
                  }${running ? ' · running' : ''}`}
                  onMouseEnter={focusFamily}
                  onMouseLeave={clearFamily}
                  onFocus={focusFamily}
                  onBlur={clearFamily}
                  onClick={openCard}
                >
                  <span className="overview-rect" aria-hidden="true" />
                  {running ? <span className="overview-run-dot" aria-hidden="true" /> : null}
                  {running && overviewModel.cellW >= 96 ? (
                    <span className="overview-running-tag" aria-hidden="true">
                      running
                    </span>
                  ) : null}
                  {emptyPage ? (
                    <span
                      className="overview-empty-dot"
                      data-overview-empty="true"
                      aria-hidden="true"
                    />
                  ) : null}
                  <span className="overview-num">{page.order + 1}</span>
                  {overviewModel.showHost ? (
                    <>
                      <span className="overview-host">{host}</span>
                      {overviewModel.showPath ? (
                        <span className="overview-path" data-overview-path={path}>
                          {path}
                        </span>
                      ) : null}
                    </>
                  ) : null}
                </button>
              );
            })}
            </div>
          </div>
          <div className="overview-foot">
            Arrows pan · + / − zoom · O toggles overview · Esc leaves overview
          </div>
        </div>
      ) : null}

    </div>
  );
}
