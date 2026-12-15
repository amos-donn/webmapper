import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { MappedPage, PageLink, PagePosition } from '../../shared/types';
import {
  CHROME_HEIGHT,
  PAGE_WIDTH,
  RAIL_WIDTH,
} from '../../shared/types';
import { hostOf } from '../../shared/url';
import {
  boundsOfPositions,
  pageBounds,
  railTags,
  unionBounds,
  type Bounds,
} from '../lib/layout';
import type { TargetLookup } from '../lib/mapState';
import { Icon, Spinner } from './Icons';
import { PagePanel } from './PagePanel';

interface CanvasProps {
  pages: MappedPage[];
  positions: Map<string, PagePosition>;
  selectedId: string | null;
  targets: TargetLookup;
  focusRequest: { pageId: string; nonce: number } | null;
  rootBusyUrl: string | null;
  notice: string | null;
  onDismissNotice: () => void;
  onSelectPage: (id: string) => void;
  onOpenLink: (page: MappedPage, link: PageLink) => void;
  onPanelHeight: (id: string, height: number) => void;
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

const MIN_SCALE = 0.12;
const MAX_SCALE = 1.8;
const MINIMAP_W = 168;
const MINIMAP_H = 112;
const MINIMAP_PAD = 10;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isBoundsVisible(bounds: Bounds, cam: Camera, width: number, height: number, margin = 12): boolean {
  const left = bounds.x * cam.scale + cam.x;
  const top = bounds.y * cam.scale + cam.y;
  const right = (bounds.x + bounds.width) * cam.scale + cam.x;
  const bottom = (bounds.y + bounds.height) * cam.scale + cam.y;
  return left >= margin && top >= margin && right <= width - margin && bottom <= height - margin;
}

function EmptyState() {
  return (
    <div className="empty-state">
      <div className="empty-art" aria-hidden="true">
        <svg width="300" height="140" viewBox="0 0 300 140" fill="none">
          <rect x="70" y="14" width="160" height="112" rx="8" fill="#FFFEFB" stroke="#C6C1B5" />
          <path d="M70 34h160" stroke="#DAD5CA" />
          <rect x="70" y="14" width="160" height="20" rx="8" fill="#F3F0E9" />
          <rect x="70" y="26" width="160" height="8" fill="#F3F0E9" />
          <path d="M70 34h160" stroke="#DAD5CA" />
          <circle cx="82" cy="24" r="3" fill="#C6C1B5" />
          <rect x="91" y="22" width="34" height="4" rx="2" fill="#C6C1B5" />

          <rect x="84" y="48" width="74" height="8" rx="4" fill="#1E1F1B" />
          <rect x="84" y="63" width="126" height="4" rx="2" fill="#CEC9BD" />
          <rect x="84" y="72" width="104" height="4" rx="2" fill="#DCD7CC" />
          <rect x="84" y="96" width="38" height="11" rx="3.5" stroke="#1F5AD6" />
          <rect x="130" y="96" width="46" height="11" rx="3.5" stroke="#BC5328" />
          <circle cx="93" cy="90" r="2" fill="#BC5328" />
          <circle cx="177" cy="102" r="2" fill="#1F5AD6" />

          <path d="M93 90C66 90 64 52 53 52" stroke="#BC5328" strokeWidth="1.25" strokeLinecap="round" />
          <path d="M52 52l7-3.3v6.6L52 52Z" fill="#BC5328" />
          <rect x="4" y="44" width="48" height="16" rx="4.5" fill="#FBFAF7" stroke="#C6C1B5" />
          <circle cx="13" cy="52" r="2.2" fill="#BC5328" />
          <rect x="20" y="50" width="24" height="4" rx="2" fill="#8D897F" />

          <path d="M177 102C208 102 208 82 247 82" stroke="#1F5AD6" strokeWidth="1.25" strokeLinecap="round" />
          <path d="M248 82l-7-3.3v6.6l7-3.3Z" fill="#1F5AD6" />
          <rect x="248" y="74" width="48" height="16" rx="4.5" fill="#FBFAF7" stroke="#C6C1B5" />
          <circle cx="257" cy="82" r="2.2" fill="#1F5AD6" />
          <rect x="264" y="80" width="24" height="4" rx="2" fill="#8D897F" />
        </svg>
      </div>
      <h1 className="empty-title">Map the web, page by page.</h1>
      <p className="empty-line">
        Enter a web address above and select <strong>Map</strong> to see its links.
      </p>
      <div className="legend-list empty-legend-list">
        <span className="legend-item is-internal">
          <Icon name="internal" size={13} />
          Internal link
        </span>
        <span className="legend-item is-external">
          <Icon name="external" size={13} />
          External link
        </span>
      </div>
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

export function Canvas({
  pages,
  positions,
  selectedId,
  targets,
  focusRequest,
  rootBusyUrl,
  notice,
  onDismissNotice,
  onSelectPage,
  onOpenLink,
  onPanelHeight,
}: CanvasProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const miniRef = useRef<HTMLDivElement>(null);
  const cameraRef = useRef<Camera>({ x: 0, y: 0, scale: 1 });
  const [camera, setCamera] = useState<Camera>(cameraRef.current);
  const [dragging, setDragging] = useState(false);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const positionsRef = useRef(positions);
  const animRef = useRef<number | null>(null);
  const fitTimerRef = useRef<number | null>(null);
  const knownIdsRef = useRef<Set<string>>(new Set());
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragRef = useRef<DragState | null>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const miniGeomRef = useRef<{ scale: number; offsetX: number; offsetY: number; bounds: Bounds } | null>(null);
  const miniDragRef = useRef(false);

  const applyCamera = useCallback((next: Camera) => {
    cameraRef.current = next;
    setCamera(next);
  }, []);

  const stopAnim = useCallback(() => {
    if (animRef.current !== null) {
      cancelAnimationFrame(animRef.current);
      animRef.current = null;
    }
  }, []);

  const animateTo = useCallback(
    (target: Camera, duration = 340) => {
      stopAnim();
      const from = cameraRef.current;
      const started = performance.now();
      const tick = (now: number) => {
        const t = Math.min(1, (now - started) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        if (t >= 1) {
          animRef.current = null;
          applyCamera(target);
          return;
        }
        applyCamera({
          x: from.x + (target.x - from.x) * eased,
          y: from.y + (target.y - from.y) * eased,
          scale: from.scale + (target.scale - from.scale) * eased,
        });
        animRef.current = requestAnimationFrame(tick);
      };
      animRef.current = requestAnimationFrame(tick);
    },
    [applyCamera, stopAnim],
  );

  useEffect(
    () => () => {
      stopAnim();
      if (fitTimerRef.current !== null) window.clearTimeout(fitTimerRef.current);
    },
    [stopAnim],
  );

  const fitCameraFor = useCallback((bounds: Bounds, maxScale = 1): Camera => {
    const el = viewportRef.current;
    const width = el?.clientWidth || 1024;
    const height = el?.clientHeight || 700;
    const compact = width < 640;
    const sidePad = compact ? 16 : 44;
    // Reserve room for the legend above and the zoom controls, minimap, and
    // caption below so fitted pages are never hidden by canvas overlays.
    const topPad = compact ? 52 : 60;
    const bottomPad = compact ? 72 : 148;
    const usableW = Math.max(80, width - sidePad * 2);
    const usableH = Math.max(80, height - topPad - bottomPad);
    const scale = clamp(Math.min(usableW / bounds.width, usableH / bounds.height), MIN_SCALE, maxScale);
    return {
      scale,
      x: sidePad + (usableW - bounds.width * scale) / 2 - bounds.x * scale,
      y: topPad + (usableH - bounds.height * scale) / 2 - bounds.y * scale,
    };
  }, []);

  // Bring a single new page into view without shrinking it below preferredScale
  // (unless its width requires that). Tall pages show their header first.
  const followCameraFor = useCallback((pagePos: PagePosition, preferredScale: number): Camera => {
    const el = viewportRef.current;
    const width = el?.clientWidth || 1024;
    const height = el?.clientHeight || 700;
    const compact = width < 640;
    const sidePad = compact ? 16 : 44;
    const topPad = compact ? 52 : 60;
    const bottomPad = compact ? 72 : 148;
    const usableW = Math.max(80, width - sidePad * 2);
    const usableH = Math.max(80, height - topPad - bottomPad);
    const bounds = pageBounds(pagePos);
    const widthScale = usableW / bounds.width;
    const scale = clamp(Math.min(preferredScale, widthScale), 0.1, 1);
    const fullHeight = bounds.height * scale;
    return {
      scale,
      x: sidePad + (usableW - bounds.width * scale) / 2 - bounds.x * scale,
      y: (fullHeight <= usableH ? topPad + (usableH - fullHeight) / 2 : topPad) - bounds.y * scale,
    };
  }, []);

  // Viewport size (for minimap framing).
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => {
      setViewportSize((prev) =>
        prev.width === el.clientWidth && prev.height === el.clientHeight
          ? prev
          : { width: el.clientWidth, height: el.clientHeight },
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Wheel zoom. Ctrl + wheel is a trackpad pinch in Chromium-based browsers.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      stopAnim();

      const rect = el.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      let delta = event.deltaY;
      if (event.deltaMode === 1) delta *= 16;
      else if (event.deltaMode === 2) delta *= rect.height;
      if (!delta) return;
      delta = clamp(delta, -240, 240);

      const rate = event.ctrlKey && Math.abs(delta) < 40 ? 0.008 : 0.0018;
      const factor = clamp(Math.exp(-delta * rate), 0.72, 1.4);
      const cam = cameraRef.current;
      const scale = clamp(cam.scale * factor, MIN_SCALE, MAX_SCALE);
      if (Math.abs(scale - cam.scale) < 0.00001) return;

      const worldX = (px - cam.x) / cam.scale;
      const worldY = (py - cam.y) / cam.scale;
      applyCamera({
        scale,
        x: px - worldX * scale,
        y: py - worldY * scale,
      });
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [applyCamera, stopAnim]);

  useLayoutEffect(() => {
    positionsRef.current = positions;
  }, [positions]);

  // Fit the first page, then follow new pages as they are added.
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
    for (const page of pages) known.add(page.id);

    const isInitial = newPages.some((page) => page.parentId === null);
    if (isInitial) {
      const immediate = boundsOfPositions(positions.values());
      if (immediate) applyCamera(fitCameraFor(immediate, 1));
      scheduleFit(() => {
        const fresh = boundsOfPositions(positionsRef.current.values());
        if (!fresh) return;
        animateTo(fitCameraFor(fresh, 1), 260);
      }, 150);
      return;
    }

    scheduleFit(() => {
      const el = viewportRef.current;
      if (!el) return;
      const width = el.clientWidth;
      const height = el.clientHeight;
      const pos = positionsRef.current;
      const cam = cameraRef.current;
      let union: Bounds | null = null;
      let primaryPage: MappedPage | null = null;

      for (const page of newPages) {
        const pagePos = pos.get(page.id);
        if (!pagePos) continue;
        const bounds = pageBounds(pagePos);
        if (isBoundsVisible(bounds, cam, width, height, 12)) continue;
        primaryPage = page;
        union = union ? unionBounds(union, bounds) : bounds;
        if (page.parentId) {
          const parentPos = pos.get(page.parentId);
          if (parentPos) union = union ? unionBounds(union, pageBounds(parentPos)) : pageBounds(parentPos);
        }
      }

      if (!union || !primaryPage) return;
      const primaryPos = pos.get(primaryPage.id);
      if (!primaryPos) return;

      if (width < 640) {
        // On a phone, fitting parent and child side by side would shrink both
        // to noise. Keep the overview scale and move to the newest page
        // instead. Fit-all in the controls still shows the whole map.
        animateTo(fitCameraFor(pageBounds(primaryPos), 0.95), 380);
        return;
      }

      const unionTarget = fitCameraFor(union, 0.95);
      if (unionTarget.scale >= 0.6) {
        animateTo(unionTarget, 380);
        return;
      }

      // Parent and child do not fit at a readable zoom. In the normal zoomed-in
      // mode, open the new page at the current readable scale. If the user has
      // zoomed out to an overview, keep that overview and just pan to the new
      // page instead of zooming in or shrinking the map any further.
      animateTo(followCameraFor(primaryPos, cam.scale), 380);
    }, 130);
  }, [pages, positions, applyCamera, animateTo, fitCameraFor, followCameraFor, scheduleFit]);

  useEffect(() => {
    if (!focusRequest) return;
    const pagePos = positionsRef.current.get(focusRequest.pageId);
    if (!pagePos) return;
    animateTo(fitCameraFor(pageBounds(pagePos), 1), 420);
  }, [focusRequest, animateTo, fitCameraFor]);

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
      const scale = clamp(pinch.cam.scale * (dist / pinch.dist), MIN_SCALE, MAX_SCALE);
      const rect = event.currentTarget.getBoundingClientRect();
      const startPx = pinch.centerX - rect.left;
      const startPy = pinch.centerY - rect.top;
      const currentPx = centerX - rect.left;
      const currentPy = centerY - rect.top;
      const worldX = (startPx - pinch.cam.x) / pinch.cam.scale;
      const worldY = (startPy - pinch.cam.y) / pinch.cam.scale;
      applyCamera({
        scale,
        x: currentPx - worldX * scale,
        y: currentPy - worldY * scale,
      });
      return;
    }

    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      applyCamera({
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
    const scale = clamp(cam.scale * factor, MIN_SCALE, MAX_SCALE);
    if (Math.abs(scale - cam.scale) < 0.00001) return;
    const cx = el.clientWidth / 2;
    const cy = el.clientHeight / 2;
    const worldX = (cx - cam.x) / cam.scale;
    const worldY = (cy - cam.y) / cam.scale;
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
    animateTo({ scale: 1, x: cx - worldX, y: cy - worldY }, 220);
  };

  const fitAll = () => {
    const bounds = boundsOfPositions(positionsRef.current.values());
    if (!bounds) {
      animateTo({ x: 0, y: 0, scale: 1 }, 240);
      return;
    }
    animateTo(fitCameraFor(bounds, 1), 360);
  };

  // Minimap geometry.
  const allBounds = useMemo(() => boundsOfPositions(positions.values()), [positions]);

  const miniGeom = useMemo(() => {
    if (!allBounds) return null;
    const availW = MINIMAP_W - MINIMAP_PAD * 2;
    const availH = MINIMAP_H - MINIMAP_PAD * 2;
    const scale = Math.min(availW / allBounds.width, availH / allBounds.height);
    return {
      scale,
      offsetX: (MINIMAP_W - allBounds.width * scale) / 2,
      offsetY: (MINIMAP_H - allBounds.height * scale) / 2,
      bounds: allBounds,
    };
  }, [allBounds]);

  useEffect(() => {
    miniGeomRef.current = miniGeom;
  }, [miniGeom]);

  const miniViewport = useMemo(() => {
    if (!miniGeom || viewportSize.width === 0 || viewportSize.height === 0) return null;
    const vx = (0 - camera.x) / camera.scale;
    const vy = (0 - camera.y) / camera.scale;
    const vw = viewportSize.width / camera.scale;
    const vh = viewportSize.height / camera.scale;
    return {
      x: miniGeom.offsetX + (vx - miniGeom.bounds.x) * miniGeom.scale,
      y: miniGeom.offsetY + (vy - miniGeom.bounds.y) * miniGeom.scale,
      width: vw * miniGeom.scale,
      height: vh * miniGeom.scale,
    };
  }, [miniGeom, camera, viewportSize]);

  const jumpMini = (clientX: number, clientY: number) => {
    const geom = miniGeomRef.current;
    const mini = miniRef.current;
    const el = viewportRef.current;
    if (!geom || !mini || !el) return;
    const rect = mini.getBoundingClientRect();
    const mx = (clientX - rect.left) * (MINIMAP_W / rect.width);
    const my = (clientY - rect.top) * (MINIMAP_H / rect.height);
    const worldX = geom.bounds.x + (mx - geom.offsetX) / geom.scale;
    const worldY = geom.bounds.y + (my - geom.offsetY) / geom.scale;
    const cam = cameraRef.current;
    stopAnim();
    applyCamera({
      ...cam,
      x: el.clientWidth / 2 - worldX * cam.scale,
      y: el.clientHeight / 2 - worldY * cam.scale,
    });
  };

  const handleMiniDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Optional.
    }
    miniDragRef.current = true;
    jumpMini(event.clientX, event.clientY);
  };

  const handleMiniMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!miniDragRef.current) return;
    jumpMini(event.clientX, event.clientY);
  };

  const handleMiniUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    miniDragRef.current = false;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer capture may already be gone.
    }
  };

  // Parent -> child connectors. They start at the outer edge of the link tag
  // that was followed and arrive at the side of the child's header strip.
  const connectors: Array<{
    key: string;
    d: string;
    head: string;
    startX: number;
    startY: number;
    active: boolean;
  }> = [];

  for (const page of pages) {
    if (!page.parentId || page.parentLinkId == null) continue;
    const parent = pages.find((candidate) => candidate.id === page.parentId);
    const parentPos = positions.get(page.parentId);
    const childPos = positions.get(page.id);
    if (!parent || !parentPos || !childPos) continue;

    let startX: number | null = null;
    let startY: number | null = null;

    if (parent.status === 'ok' && parent.data) {
      const tags = railTags(parent.data, parentPos.height);
      const externalTag = tags.external.find((tag) => tag.link.id === page.parentLinkId);
      if (externalTag) {
        startX = parentPos.x - RAIL_WIDTH;
        startY = parentPos.y + externalTag.centerY;
      } else {
        const internalTag = tags.internal.find((tag) => tag.link.id === page.parentLinkId);
        if (internalTag) {
          startX = parentPos.x + PAGE_WIDTH + RAIL_WIDTH;
          startY = parentPos.y + internalTag.centerY;
        }
      }
    }

    const parentCenter = parentPos.x + PAGE_WIDTH / 2;
    const childCenter = childPos.x + PAGE_WIDTH / 2;
    const dir = childCenter >= parentCenter ? 1 : -1;

    if (startX == null || startY == null) {
      startX = parentCenter + dir * (PAGE_WIDTH / 2 + RAIL_WIDTH);
      startY = parentPos.y + CHROME_HEIGHT / 2;
    }

    const tipX = childPos.x + (dir === 1 ? 0 : PAGE_WIDTH);
    const endX = tipX - dir * 6;
    const endY = childPos.y + CHROME_HEIGHT / 2;
    const dx = Math.abs(endX - startX);
    const pull = Math.max(42, Math.min(170, dx * 0.42));
    const c1x = startX + dir * pull;
    const c2x = endX - dir * pull;

    connectors.push({
      key: `${parent.id}->${page.id}`,
      d: `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${c1x.toFixed(1)} ${startY.toFixed(1)}, ${c2x.toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`,
      head: `M ${tipX.toFixed(1)} ${endY.toFixed(1)} L ${(tipX - dir * 7).toFixed(1)} ${(endY - 3.4).toFixed(1)} L ${(tipX - dir * 7).toFixed(1)} ${(endY + 3.4).toFixed(1)} Z`,
      startX,
      startY,
      active: selectedId === page.id || selectedId === parent.id,
    });
  }

  const zoomPercent = Math.round(camera.scale * 100);

  return (
    <div className="canvas-host">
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
          className="world"
          style={{ transform: `translate3d(${camera.x}px, ${camera.y}px, 0) scale(${camera.scale})` }}
        >
          <svg className="world-connectors" width="1" height="1" aria-hidden="true" focusable="false">
            {connectors.map((connector) => (
              <g key={connector.key} className={`page-connector${connector.active ? ' is-active' : ''}`}>
                <path d={connector.d} />
                <path d={connector.head} className="connector-head" />
                <circle cx={connector.startX} cy={connector.startY} r="2.5" className="connector-dot" />
              </g>
            ))}
          </svg>

          {pages.map((page) => {
            const pos = positions.get(page.id);
            if (!pos) return null;
            return (
              <PagePanel
                key={page.id}
                page={page}
                position={pos}
                selected={page.id === selectedId}
                targets={targets}
                onSelect={onSelectPage}
                onOpenLink={onOpenLink}
                onPanelHeight={onPanelHeight}
              />
            );
          })}
        </div>
      </div>

      {pages.length === 0 && rootBusyUrl ? <CanvasLoading url={rootBusyUrl} /> : null}
      {pages.length === 0 && !rootBusyUrl ? <EmptyState /> : null}

      {pages.length > 0 ? (
        <div className="canvas-legend" aria-label="Link colors">
          <span className="legend-item is-internal">
            <Icon name="internal" size={13} />
            Internal
          </span>
          <span className="legend-item is-external">
            <Icon name="external" size={13} />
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
        <button type="button" className="ctrl-zoom" onClick={resetZoom} title="Reset zoom to 100%">
          {zoomPercent}%
        </button>
        <button type="button" className="ctrl-btn" onClick={() => zoomBy(1.25)} aria-label="Zoom in" title="Zoom in">
          <Icon name="plus" size={15} />
        </button>
        <span className="ctrl-divider" aria-hidden="true" />
        <button
          type="button"
          className="ctrl-btn ctrl-fit"
          onClick={fitAll}
          aria-label="Fit all pages in view"
          title="Fit all pages in view"
        >
          <Icon name="fit" size={15} />
        </button>
      </div>

      {allBounds && miniGeom ? (
        <>
          <div
            className="minimap"
            ref={miniRef}
            aria-hidden="true"
            onPointerDown={handleMiniDown}
            onPointerMove={handleMiniMove}
            onPointerUp={handleMiniUp}
            onPointerCancel={handleMiniUp}
          >
            <svg width={MINIMAP_W} height={MINIMAP_H} viewBox={`0 0 ${MINIMAP_W} ${MINIMAP_H}`}>
              <rect x="0" y="0" width={MINIMAP_W} height={MINIMAP_H} rx="7" className="mini-bg" />
              {pages.map((page) => {
                const pos = positions.get(page.id);
                if (!pos) return null;
                const x = miniGeom.offsetX + (pos.x - miniGeom.bounds.x) * miniGeom.scale;
                const y = miniGeom.offsetY + (pos.y - miniGeom.bounds.y) * miniGeom.scale;
                const width = Math.max(2, PAGE_WIDTH * miniGeom.scale);
                const height = Math.max(2, pos.height * miniGeom.scale);
                return (
                  <rect
                    key={page.id}
                    x={x}
                    y={y}
                    width={width}
                    height={height}
                    rx="1.5"
                    className={`mini-page${page.id === selectedId ? ' is-selected' : ''}${page.status === 'error' ? ' is-error' : ''}`}
                  />
                );
              })}
              {miniViewport ? (
                <rect
                  x={miniViewport.x}
                  y={miniViewport.y}
                  width={miniViewport.width}
                  height={miniViewport.height}
                  rx="2"
                  className="mini-view"
                />
              ) : null}
            </svg>
          </div>
          <div className="minimap-caption" aria-hidden="true">
            Overview
          </div>
        </>
      ) : null}
    </div>
  );
}
