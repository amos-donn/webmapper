import { lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type {
  CrawlSpeed,
  FetchOutcome,
  MappedPage,
  PageData,
  PageLink,
  PagePosition,
  PageResponse,
  QueueLinkSeed,
} from '../shared/types';
import {
  CRAWL_WAVE_SIZE,
  DEFAULT_CARD_DISPLAY,
  DEFAULT_PAGE_TARGET,
  MAX_PAGES,
  MAX_PAGE_TARGET,
  PAGE_TARGET_STEP,
  SITEMAP_CONCURRENCY,
  SITEMAP_PAGE_LIMIT,
  SITEMAP_WAVE_DELAY_MS,
  SPEED_MS,
  UNLIMITED_PAGE_TARGET,
  type CardDisplay,
} from '../shared/types';
import { canonicalUrlKey, formatNumber, hostOf, normalizeInputUrl, siteDomain } from '../shared/url';
import { Canvas } from './components/Canvas';
import { BrandMark, Icon, InteractCardMark, MapCardMark } from './components/Icons';
import { MapBar } from './components/MapBar';
import { SidePanel } from './components/SidePanel';
import { TopBar } from './components/TopBar';
import { requestPage } from './lib/api';
import { getSessionCalls } from './lib/callCounter';
import { normalizeCardDisplay } from './lib/cardDisplay';
import {
  DEFAULT_CRAWL_SCOPE,
  filterQueueSeedsForCrawlScope,
  hasCrawlRestriction,
  normalizeCrawlScope,
  pageDepthMap,
  type CrawlScope,
} from './lib/crawlScope';
import { findCrossSiteSources } from './lib/crossLinks';
import { pageHasNoText } from './lib/pageText';
import type { ScriptFrameContent } from './lib/scriptFrame';
import {
  filterDraftWithExclusions,
  makeExclusionRule,
  matchesExclusions,
  normalizeExclusionInput,
  pruneMapWithExclusions,
  type ExclusionRule,
} from './lib/exclusions';
import { boundsOfPositions, layoutPages, layoutSignature } from './lib/layout';
import { buildLinkHealth } from './lib/linkHealth';
import {
  clearSavedMap,
  listSavedScrapes,
  readSavedMap,
  saveMapToStorage,
  saveNamedScrape,
  type RestoredMap,
  type SaveScrapeResult,
} from './lib/savedMap';
import {
  ALL_SITES,
  eligibleQueueForScope,
  largestScopedSiteCount,
  pageCountsBySite,
  pageSite,
  queueForScope,
  removeSiteFromMap,
  scopePages,
  siteEntryPage,
  siteScopeLabel,
  siteSummaries,
} from './lib/sites';
import {
  applyTheme,
  resolveInitialTheme,
  saveThemePreference,
  watchSystemTheme,
  type Theme,
} from './lib/theme';
import {
  applyCustomTheme,
  readCustomTheme,
  saveCustomTheme,
  type ThemeSettings,
} from './lib/customTheme';
import {
  buildSearchIndex,
  flattenSearchRows,
  runSearch,
  type SearchItem,
} from './lib/search';
import {
  EMPTY_MAP,
  findPageByUrl,
  mapReducer,
  nextExternalLink,
  nextInternalLink,
  rebuildQueueFromSavedPages,
  type PageDraft,
  type TargetLookup,
} from './lib/mapState';
import {
  normalizeSettings,
  readSettings,
  saveSettings,
  type AppSettings,
} from './lib/settings';

function newPageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function draftFromResponse(
  response: PageResponse,
  requestedUrl: string,
  id: string,
  parent: MappedPage | null,
  linkId: number | null,
  viaExternal: boolean,
  callsUsed: number,
): { draft: PageDraft; internalQueue: QueueLinkSeed[] } {
  const requestedKey = canonicalUrlKey(requestedUrl);
  const now = new Date().toISOString();
  const base = {
    id,
    requestedUrl: requestedKey,
    parentId: parent?.id ?? null,
    parentLinkId: linkId,
    viaExternal,
    fetchedAt: now,
    callsUsed,
  };

  if (response.ok) {
    const data = response.page;
    const aliases = Array.from(new Set([requestedKey, canonicalUrlKey(data.url)]));
    return {
      draft: {
        ...base,
        url: data.url,
        aliases,
        status: 'ok',
        data,
      },
      // Queue seeds keep their external flag. App filters external seeds
      // against the fetch-external setting when the page is committed.
      internalQueue: [...data.links]
        .sort((a, b) => a.number - b.number || a.id - b.id)
        .map((link) => ({
          url: canonicalUrlKey(link.url),
          linkId: link.id,
          ...(link.external ? { external: true } : {}),
        })),
    };
  }

  const finalKey = response.finalUrl ? canonicalUrlKey(response.finalUrl) : null;
  const aliases = Array.from(new Set([requestedKey, ...(finalKey ? [finalKey] : [])]));
  return {
    draft: {
      ...base,
      url: finalKey ?? requestedKey,
      aliases,
      status: 'error',
      error: {
        code: response.code,
        message: response.message,
        status: response.status,
      },
    },
    internalQueue: [],
  };
}

interface FetchMeta {
  linkId: number | null;
  viaExternal: boolean;
  selectSheet: boolean | null;
  kind: FetchOutcome['kind'];
}

interface ActiveFetch {
  id: number;
  url: string;
  root: boolean;
}

interface FetchedDraft {
  draft: PageDraft;
  internalQueue: QueueLinkSeed[];
  response: PageResponse;
  targetUrl: string;
}

const CompactView = lazy(() =>
  import('./components/CompactView').then((module) => ({ default: module.CompactView })),
);
const Presentation = lazy(() =>
  import('./components/Presentation').then((module) => ({ default: module.Presentation })),
);
const SearchPanel = lazy(() =>
  import('./components/SearchPanel').then((module) => ({ default: module.SearchPanel })),
);
const FullPageViewer = lazy(() =>
  import('./components/FullPageViewer').then((module) => ({ default: module.FullPageViewer })),
);
const InteractView = lazy(() =>
  import('./components/InteractView').then((module) => ({ default: module.InteractView })),
);

const SHOW_ALL_ARROWS_KEY = 'webmapper.showAllArrows';
const COMPACT_LINKS_KEY = 'webmapper.compactLinks';

function readCompactLinks(): boolean {
  try {
    return window.localStorage.getItem(COMPACT_LINKS_KEY) !== 'false';
  } catch {
    return true;
  }
}

function failureReason(code: string, message?: string): string {
  switch (code) {
    case 'robots':
      return 'Blocked by robots.txt';
    case 'timeout':
      return 'Timed out after 25 s';
    case 'not_html':
      return 'Not HTML';
    case 'redirects':
      return 'Too many redirects';
    case 'blocked':
      return 'Blocked by the site';
    case 'site_error':
      return 'Site returned an error page';
    case 'not_found':
      return 'Page not found';
    case 'too_large':
      return 'Page too large';
    case 'invalid_url':
      return 'Address not supported';
    case 'parse':
      return 'HTML could not be read';
    case 'network':
      return message?.toLowerCase().includes('redirect') ? 'Too many redirects' : 'Site unreachable';
    case 'worker':
      return "Webmapper's Worker had a problem";
    case 'offline':
      return 'Not saved (Offline is on)';
    case 'http_error':
      return message?.toLowerCase().includes('redirect') ? 'Too many redirects' : 'Site returned an error';
    default:
      return 'Could not read the page';
  }
}

function crawlLimitNote(target: number): string {
  return `Crawl stopped at ${formatNumber(target)} pages per site, your card limit. Select Load ${PAGE_TARGET_STEP} more or raise Stop at to keep going.`;
}

function readShowAllArrows(): boolean {
  try {
    return window.localStorage.getItem(SHOW_ALL_ARROWS_KEY) === 'true';
  } catch {
    return false;
  }
}

function shareValueForUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const path = `${parsed.pathname}${parsed.search}`;
    const bare = `${parsed.host}${path === '/' ? '' : path}`;
    return parsed.protocol === 'https:' ? bare : `${parsed.protocol}//${bare}`;
  } catch {
    return url;
  }
}

function writeShareUrl(url: string): void {
  try {
    const share = shareValueForUrl(url);
    const next = new URL(window.location.href);
    next.searchParams.set('u', share);
    next.hash = '';
    window.history.replaceState(
      { webmapperU: share },
      '',
      `${next.pathname}${next.search}`,
    );
  } catch {
    // Address bar updates are best effort.
  }
}

function clearShareUrl(): void {
  try {
    const next = new URL(window.location.href);
    next.searchParams.delete('u');
    next.hash = '';
    window.history.replaceState(null, '', `${next.pathname}${next.search}`);
  } catch {
    // Address bar updates are best effort.
  }
}

interface BootInfo {
  pages: MappedPage[] | null;
  input: string;
  sharedUrl: string | null;
  restored: boolean;
  pageTarget?: number;
  exclusions?: ExclusionRule[];
  cardDisplay?: CardDisplay;
  crawlScope?: CrawlScope;
}

interface BatchLoadItem {
  url: string;
  linkId: number;
  parent: MappedPage;
  kind: FetchOutcome['kind'];
  viaExternal?: boolean;
}

function prepareBoot(): BootInfo {
  let rawParam: string | null = null;
  try {
    rawParam = new URLSearchParams(window.location.search).get('u');
  } catch {
    rawParam = null;
  }
  const sharedRaw = rawParam && rawParam.trim() ? rawParam.trim() : null;

  if (sharedRaw) {
    let ownReload = false;
    try {
      const state = window.history.state as { webmapperU?: unknown } | null;
      ownReload = Boolean(state && state.webmapperU === sharedRaw);
    } catch {
      ownReload = false;
    }
    if (ownReload) {
      const restored = readSavedMap();
      if (restored) {
        return {
          pages: restored.pages,
          input: restored.rootUrls && restored.rootUrls.length > 1 ? '' : shareValueForUrl(restored.rootUrl),
          sharedUrl: null,
          restored: true,
          pageTarget: restored.pageTarget,
          exclusions: restored.exclusions,
          cardDisplay: restored.cardDisplay,
          crawlScope: restored.crawlScope,
        };
      }
    }
    const normalized = normalizeInputUrl(sharedRaw);
    if (normalized) {
      return {
        pages: null,
        input: sharedRaw,
        sharedUrl: normalized,
        restored: false,
      };
    }
    return { pages: null, input: sharedRaw, sharedUrl: null, restored: false };
  }

  const restored = readSavedMap();
  if (restored) {
    return {
      pages: restored.pages,
      input: restored.rootUrls && restored.rootUrls.length > 1 ? '' : shareValueForUrl(restored.rootUrl),
      sharedUrl: null,
      restored: true,
      pageTarget: restored.pageTarget,
      exclusions: restored.exclusions,
      cardDisplay: restored.cardDisplay,
      crawlScope: restored.crawlScope,
    };
  }
  return { pages: null, input: '', sharedUrl: null, restored: false };
}

export default function App() {
  const bootRef = useRef<BootInfo | null>(null);
  if (bootRef.current === null) bootRef.current = prepareBoot();
  const boot = bootRef.current;
  const initialScope = normalizeCrawlScope(boot.crawlScope ?? DEFAULT_CRAWL_SCOPE);
  const initialMap = boot.pages
    ? {
        pages: boot.pages,
        queue: boot.restored
          ? rebuildQueueFromSavedPages(boot.pages, readSettings().fetchExternal, initialScope)
          : [],
        selectedId: boot.pages[0]?.id ?? null,
      }
    : EMPTY_MAP;
  const [map, dispatch] = useReducer(mapReducer, initialMap);
  const mapRef = useRef(map);
  const [unloadNonce, setUnloadNonce] = useState(0);
  useEffect(() => {
    mapRef.current = map;
  }, [map]);

  const [settings, setSettings] = useState<AppSettings>(() => readSettings());
  const settingsRef = useRef(settings);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  const [toolsOpenNonce, setToolsOpenNonce] = useState(0);
  const openTools = useCallback(() => setToolsOpenNonce((nonce) => nonce + 1), []);

  const [theme, setTheme] = useState<Theme>(() => resolveInitialTheme());
  const [customTheme, setCustomTheme] = useState<ThemeSettings | null>(() => readCustomTheme());
  const customThemeRef = useRef(customTheme);
  customThemeRef.current = customTheme;
  useEffect(() => {
    const active = customThemeRef.current;
    if (active) {
      // Re-apply through the tracked path so later switches back to a built-in
      // theme also clear the variables the inline head script set before paint.
      applyCustomTheme(active);
      return;
    }
    applyTheme(theme);
  }, [theme]);
  useEffect(() => {
    const stop = watchSystemTheme((next) => {
      if (customThemeRef.current) return;
      applyTheme(next);
      setTheme(next);
    });
    const onStorage = (event: StorageEvent) => {
      if (event.key !== 'webmapper.theme') return;
      if (customThemeRef.current) return;
      const next: Theme = event.newValue === 'dark' ? 'dark' : 'light';
      applyTheme(next);
      setTheme(next);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      stop();
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  const toggleTheme = useCallback(() => {
    const hadCustom = customThemeRef.current !== null;
    if (hadCustom) {
      customThemeRef.current = null;
      setCustomTheme(null);
      applyCustomTheme(null);
      saveCustomTheme(null);
    }
    setTheme((prev) => {
      const next: Theme = prev === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      saveThemePreference(next);
      return next;
    });
  }, []);
  const handleThemeSettingsChange = useCallback((next: ThemeSettings) => {
    customThemeRef.current = next;
    setCustomTheme(next);
    applyCustomTheme(next);
    saveCustomTheme(next);
    if (next.mode !== theme) setTheme(next.mode);
    saveThemePreference(next.mode);
  }, [theme]);
  const handleBuiltInTheme = useCallback((mode: Theme) => {
    customThemeRef.current = null;
    setCustomTheme(null);
    applyCustomTheme(null);
    saveCustomTheme(null);
    setTheme(mode);
    applyTheme(mode);
    saveThemePreference(mode);
  }, []);

  const [input, setInput] = useState(boot.input);
  const [inputError, setInputError] = useState<string | null>(null);
  const [activeSite, setActiveSite] = useState<string>(ALL_SITES);
  const activeSiteRef = useRef(activeSite);
  useEffect(() => {
    activeSiteRef.current = activeSite;
  }, [activeSite]);
  const [exclusions, setExclusions] = useState<ExclusionRule[]>(() => boot.exclusions ?? []);
  const exclusionsRef = useRef(exclusions);
  useEffect(() => {
    exclusionsRef.current = exclusions;
  }, [exclusions]);
  const [cardDisplay, setCardDisplay] = useState<CardDisplay>(() =>
    normalizeCardDisplay(boot.cardDisplay ?? DEFAULT_CARD_DISPLAY),
  );
  const [crawlScope, setCrawlScope] = useState<CrawlScope>(() => initialScope);
  const crawlScopeRef = useRef(crawlScope);
  useEffect(() => {
    crawlScopeRef.current = crawlScope;
  }, [crawlScope]);
  const [fitNonce, setFitNonce] = useState(0);
  const [playing, setPlaying] = useState(false);
  const playingRef = useRef(playing);
  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);
  const [sitemapRunning, setSitemapRunning] = useState(false);
  const sitemapRunningRef = useRef(sitemapRunning);
  useEffect(() => {
    sitemapRunningRef.current = sitemapRunning;
  }, [sitemapRunning]);
  const [pageTarget, setPageTargetState] = useState(
    boot.pageTarget ?? DEFAULT_PAGE_TARGET,
  );
  const pageTargetRef = useRef(pageTarget);
  const lastFiniteTargetRef = useRef(
    Number.isFinite(boot.pageTarget) ? (boot.pageTarget as number) : DEFAULT_PAGE_TARGET,
  );
  useEffect(() => {
    pageTargetRef.current = pageTarget;
  }, [pageTarget]);

  const [speed, setSpeed] = useState<CrawlSpeed>('normal');
  const [activeFetches, setActiveFetches] = useState<ActiveFetch[]>([]);
  const [lastOutcome, setLastOutcome] = useState<FetchOutcome | null>(null);
  const [crawlNote, setCrawlNote] = useState<string | null>(null);
  const activeFetchIdsRef = useRef<Set<number>>(new Set());
  const activeFetchIdRef = useRef(0);
  const firstPassDoneRef = useRef(false);
  const busy = activeFetches.length > 0;
  const runIdRef = useRef(0);
  const limitNotifiedRef = useRef(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [enlargedIds, setEnlargedIds] = useState<Set<string>>(() => new Set());
  const [showAllArrows, setShowAllArrows] = useState<boolean>(readShowAllArrows);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [viewMode, setViewMode] = useState<'map' | 'compact'>('map');
  const [compactLinks, setCompactLinks] = useState<boolean>(readCompactLinks);
  const [presenting, setPresenting] = useState(false);
  const [showStart, setShowStart] = useState(() => !boot.sharedUrl);
  const [fullPageView, setFullPageView] = useState<{
    url: string;
    title: string;
    nonce: number;
  } | null>(null);
  const [interactView, setInteractView] = useState<{
    url: string | null;
    title: string;
    origin: 'start' | 'map';
    nonce: number;
  } | null>(null);
  const fullPageNonceRef = useRef(0);
  const interactNonceRef = useRef(0);
  const interactOriginRef = useRef<'start' | 'map' | null>(null);
  const [overview, setOverview] = useState(false);
  const [overviewOffer, setOverviewOffer] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const [focusRequest, setFocusRequest] = useState<{
    pageId: string;
    nonce: number;
    at100?: boolean;
  } | null>(null);
  const focusNonceRef = useRef(0);
  const [windowWidth, setWindowWidth] = useState(() => (typeof window === 'undefined' ? 1440 : window.innerWidth));
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchActive, setSearchActive] = useState(0);
  const [searchFocusNonce, setSearchFocusNonce] = useState(0);
  const [inspectorHighlight, setInspectorHighlight] = useState<{
    pageId: string;
    linkId: number;
    nonce: number;
  } | null>(null);
  const inspectorHighlightNonceRef = useRef(0);
  const desktopSearchRef = useRef<HTMLInputElement>(null);
  const sheetSearchRef = useRef<HTMLInputElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const saveIdleRef = useRef<number | null>(null);
  const saveDirtyRef = useRef(false);
  const skipInitialSaveRef = useRef(true);
  const saveLatestRef = useRef({ pages: map.pages, pageTarget, exclusions, cardDisplay, crawlScope });
  const cancelSaveWork = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (saveIdleRef.current !== null) {
      if (typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(saveIdleRef.current);
      }
      saveIdleRef.current = null;
    }
  }, []);
  const cancelPendingSave = useCallback(() => {
    cancelSaveWork();
    saveDirtyRef.current = false;
  }, [cancelSaveWork]);
  const writeLatestMap = useCallback(() => {
    const latest = saveLatestRef.current;
    if (latest.pages.length === 0) return;
    saveMapToStorage(latest.pages, latest.pageTarget, {
      exclusions: latest.exclusions,
      cardDisplay: latest.cardDisplay,
      crawlScope: latest.crawlScope,
    });
  }, []);
  const scheduleSave = useCallback(
    (delay: number) => {
      cancelSaveWork();
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        const run = () => {
          saveIdleRef.current = null;
          if (!saveDirtyRef.current) return;
          saveDirtyRef.current = false;
          writeLatestMap();
        };
        if (typeof window.requestIdleCallback === 'function') {
          saveIdleRef.current = window.requestIdleCallback(run, { timeout: 1200 });
        } else {
          window.setTimeout(run, 0);
        }
      }, delay);
    },
    [cancelSaveWork, writeLatestMap],
  );

  useEffect(() => {
    let raf = 0;
    const onResize = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        setWindowWidth(window.innerWidth);
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, []);

  // Warm the lazy views after the first map arrives so opening them is instant.
  const hasAnyPages = map.pages.length > 0;
  useEffect(() => {
    if (!hasAnyPages) return;
    const prefetch = () => {
      void import('./components/Presentation');
      void import('./components/CompactView');
    };
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(prefetch, { timeout: 3000 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(prefetch, 1500);
    return () => window.clearTimeout(timer);
  }, [hasAnyPages]);


  const showNotice = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(null);
    }, 5400);
  }, []);

  const dismissNotice = useCallback(() => {
    setNotice(null);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    },
    [],
  );

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleEnlarge = useCallback(
    (id: string) => {
      if (enlargedIds.has(id)) {
        setEnlargedIds(new Set());
        return;
      }
      setEnlargedIds(new Set([id]));
      setSheetOpen(false);
      setOverview(false);
    },
    [enlargedIds],
  );

  const toggleShowAllArrows = useCallback(() => {
    setShowAllArrows((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SHOW_ALL_ARROWS_KEY, next ? 'true' : 'false');
      } catch {
        // Storage can be unavailable in private modes; the toggle still works.
      }
      return next;
    });
  }, []);

  const toggleCompactLinks = useCallback(() => {
    setCompactLinks((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(COMPACT_LINKS_KEY, next ? 'true' : 'false');
      } catch {
        // Storage can be unavailable; the toggle still works for this visit.
      }
      return next;
    });
  }, []);

  // Saving is debounced and runs in idle time. Writing a large map to
  // localStorage is synchronous, so it waits while a crawl is fetching and
  // flushes when the tab is hidden or closed so nothing is lost.
  const crawlBusy = busy || playing || sitemapRunning;
  useEffect(() => {
    saveLatestRef.current = { pages: map.pages, pageTarget, exclusions, cardDisplay, crawlScope };
    if (map.pages.length === 0) {
      cancelPendingSave();
      return;
    }
    if (skipInitialSaveRef.current) {
      skipInitialSaveRef.current = false;
      return;
    }
    saveDirtyRef.current = true;
    if (crawlBusy) {
      cancelSaveWork();
      return;
    }
    scheduleSave(500);
  }, [
    map.pages,
    pageTarget,
    exclusions,
    cardDisplay,
    crawlScope,
    crawlBusy,
    cancelPendingSave,
    cancelSaveWork,
    scheduleSave,
  ]);
  useEffect(() => {
    const flush = () => {
      if (!saveDirtyRef.current) return;
      cancelSaveWork();
      saveDirtyRef.current = false;
      writeLatestMap();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      flush();
    };
  }, [cancelSaveWork, writeLatestMap]);

  const handleSettingsChange = useCallback((patch: Partial<AppSettings>) => {
    const previous = settingsRef.current;
    const next = normalizeSettings({ ...previous, ...patch });
    settingsRef.current = next;
    setSettings(next);
    saveSettings(next);
    if (next.fetchExternal !== previous.fetchExternal) {
      const current = mapRef.current;
      if (current.pages.length > 0) {
        if (next.fetchExternal) {
          const rebuilt = rebuildQueueFromSavedPages(
            current.pages,
            true,
            crawlScopeRef.current,
          ).filter((item) => !item.external || !matchesExclusions(item.url, exclusionsRef.current));
          dispatch({ type: 'replaceData', pages: current.pages, queue: rebuilt });
        } else {
          dispatch({
            type: 'replaceData',
            pages: current.pages,
            queue: current.queue.filter((item) => !item.external),
          });
        }
      }
    }
  }, []);

  const handleCrawlScopeChange = useCallback(
    (raw: CrawlScope) => {
      const next = normalizeCrawlScope(raw);
      const previous = crawlScopeRef.current;
      if (
        next.pathPrefix === previous.pathPrefix &&
        next.maxDepth === previous.maxDepth
      ) {
        return;
      }
      crawlScopeRef.current = next;
      setCrawlScope(next);
      limitNotifiedRef.current = false;
      const current = mapRef.current;
      if (current.pages.length > 0) {
        const rebuilt = rebuildQueueFromSavedPages(
          current.pages,
          settingsRef.current.fetchExternal,
          next,
        ).filter((item) => !matchesExclusions(item.url, exclusionsRef.current));
        dispatch({ type: 'replaceData', pages: current.pages, queue: rebuilt });
      }
      const parts: string[] = [];
      if (next.pathPrefix) parts.push(`path ${next.pathPrefix}`);
      if (next.maxDepth !== null) parts.push(`depth ${next.maxDepth}`);
      showNotice(
        parts.length > 0 ? `Crawl scope set: ${parts.join(', ')}.` : 'Crawl scope cleared.',
      );
    },
    [showNotice],
  );

  const beginFetch = useCallback((url: string, root: boolean): number => {
    activeFetchIdRef.current += 1;
    const id = activeFetchIdRef.current;
    activeFetchIdsRef.current.add(id);
    setActiveFetches((prev) => [...prev, { id, url: canonicalUrlKey(url), root }]);
    return id;
  }, []);

  const endFetch = useCallback((id: number) => {
    if (!activeFetchIdsRef.current.delete(id)) return;
    setActiveFetches((prev) => prev.filter((fetch) => fetch.id !== id));
  }, []);

  const clearFetches = useCallback(() => {
    activeFetchIdsRef.current.clear();
    setActiveFetches([]);
  }, []);

  const fetchDraft = useCallback(
    async (
      targetUrl: string,
      parent: MappedPage | null,
      meta: FetchMeta,
      runId: number,
      forcedId?: string,
    ): Promise<FetchedDraft | null> => {
      let response: PageResponse;
      const callsBefore = getSessionCalls();
      try {
        response = await requestPage(targetUrl);
      } catch {
        response = {
          ok: false,
          code: 'network',
          message: 'Webmapper could not reach its page reader. Check your connection and try again.',
          url: targetUrl,
        };
      }
      const callsUsed = Math.max(0, getSessionCalls() - callsBefore);

      if (runIdRef.current !== runId) return null;

      const id = forcedId ?? newPageId();
      const { draft, internalQueue } = draftFromResponse(
        response,
        targetUrl,
        id,
        parent,
        meta.linkId,
        meta.viaExternal,
        callsUsed,
      );
      return { draft, internalQueue, response, targetUrl };
    },
    [],
  );

  const commitDraft = useCallback(
    (
      fetched: FetchedDraft,
      parent: MappedPage | null,
      meta: FetchMeta,
      select: boolean,
    ): boolean => {
      const { draft: rawDraft, internalQueue: rawQueue, response, targetUrl } = fetched;
      const queueSeeds = rawQueue.filter(
        (link) => !link.external || settingsRef.current.fetchExternal,
      );
      const filtered = filterDraftWithExclusions(rawDraft, queueSeeds, exclusionsRef.current);
      if (!filtered) {
        showNotice(`Skipped ${hostOf(targetUrl)} because it matches an active exclusion.`);
        return false;
      }
      const { draft, internalQueue } = filtered;
      if (parent === null && mapRef.current.pages.length === 0) {
        writeShareUrl(canonicalUrlKey(targetUrl));
      }
      const parentDepth = parent
        ? (pageDepthMap(mapRef.current.pages).get(parent.id) ?? 0)
        : -1;
      const scopedQueue = filterQueueSeedsForCrawlScope(
        internalQueue,
        parentDepth + 1,
        crawlScopeRef.current,
      );
      const alreadyMapped = findPageByUrl(mapRef.current.pages, draft.url);
      dispatch({ type: 'pageLoaded', draft, internalQueue: scopedQueue, select });
      if (meta.selectSheet !== null) setSheetOpen(meta.selectSheet);
      if (response.ok) {
        setLastOutcome({
          status: 'ok',
          kind: meta.kind,
          url: canonicalUrlKey(targetUrl),
          pageId: alreadyMapped?.id ?? draft.id,
          title: response.page.title,
          linksFound: response.page.counts.total,
          at: Date.now(),
        });
      } else {
        setLastOutcome({
          status: 'error',
          kind: meta.kind,
          url: canonicalUrlKey(targetUrl),
          pageId: draft.id,
          reason: failureReason(response.code, response.message),
          message: response.message,
          at: Date.now(),
        });
      }
      return true;
    },
    [showNotice],
  );

  const loadPage = useCallback(
    async (
      targetUrl: string,
      parent: MappedPage | null,
      meta: FetchMeta,
      runId: number,
      select: boolean,
    ): Promise<PageDraft | null> => {
      const fetchId = beginFetch(targetUrl, parent === null);
      try {
        const fetched = await fetchDraft(targetUrl, parent, meta, runId);
        if (!fetched || runIdRef.current !== runId) return null;
        const committed = commitDraft(fetched, parent, meta, select);
        return committed ? fetched.draft : null;
      } finally {
        endFetch(fetchId);
      }
    },
    [beginFetch, endFetch, fetchDraft, commitDraft],
  );

  // A batch opens queued internal links together. Results are added in queue
  // reading order once they all arrive, so the map layout and queue order stay
  // the same as a one-by-one pass.
  const loadBatch = useCallback(
    async (items: BatchLoadItem[], runId: number) => {
      const entries = items.map((item) => {
        const meta: FetchMeta = {
          linkId: item.linkId,
          viaExternal: item.viaExternal ?? false,
          selectSheet: null,
          kind: item.kind,
        };
        return { item, meta, fetchId: beginFetch(item.url, false) };
      });
      try {
        const results = await Promise.all(
          entries.map(async (entry) => {
            const fetched = await fetchDraft(entry.item.url, entry.item.parent, entry.meta, runId);
            return fetched ? { fetched, parent: entry.item.parent, meta: entry.meta } : null;
          }),
        );
        if (runIdRef.current !== runId) return;
        for (const result of results) {
          if (!result || runIdRef.current !== runId) continue;
          commitDraft(result.fetched, result.parent, result.meta, true);
        }
      } finally {
        for (const entry of entries) endFetch(entry.fetchId);
      }
    },
    [beginFetch, endFetch, fetchDraft, commitDraft],
  );

  const startRootMap = useCallback(
    async (normalized: string) => {
      setInputError(null);
      setNotice(null);
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
      setPlaying(false);
      sitemapRunningRef.current = false;
      setSitemapRunning(false);
      setCrawlNote(null);
      setLastOutcome(null);
      limitNotifiedRef.current = false;
      firstPassDoneRef.current = false;
      pageTargetRef.current = DEFAULT_PAGE_TARGET;
      lastFiniteTargetRef.current = DEFAULT_PAGE_TARGET;
      setPageTargetState(DEFAULT_PAGE_TARGET);
      runIdRef.current += 1;
      const runId = runIdRef.current;

      clearFetches();
      dispatch({ type: 'reset' });
      setExpandedIds(new Set());
      setEnlargedIds(new Set());
      setSheetOpen(false);
      setOverview(false);
      setOverviewOffer(false);
      setActiveSite(ALL_SITES);
      activeSiteRef.current = ALL_SITES;

      await loadPage(
        normalized,
        null,
        { linkId: null, viaExternal: false, selectSheet: false, kind: 'root' },
        runId,
        true,
      );
    },
    [loadPage, clearFetches],
  );

  const addRootMap = useCallback(
    async (normalized: string): Promise<boolean> => {
      setInputError(null);
      setNotice(null);
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
      if (activeFetchIdsRef.current.size > 0) {
        showNotice('Wait for the current page to finish, then map this page.');
        return false;
      }
      if (playingRef.current) setPlaying(false);
      if (sitemapRunningRef.current) {
        sitemapRunningRef.current = false;
        setSitemapRunning(false);
      }
      setActiveSite(ALL_SITES);
      activeSiteRef.current = ALL_SITES;
      firstPassDoneRef.current = false;
      limitNotifiedRef.current = false;
      setCrawlNote(null);
      setOverview(false);
      setOverviewOffer(false);
      const current = mapRef.current;
      const targetHost = hostOf(normalized);
      const targetSite = siteDomain(normalized);
      const siteWasKnown = current.pages.some((page) => pageSite(page) === targetSite);
      const key = canonicalUrlKey(normalized);
      const pendingId = newPageId();
      const pending: MappedPage = {
        id: pendingId,
        requestedUrl: key,
        url: key,
        aliases: [key],
        parentId: null,
        parentLinkId: null,
        viaExternal: false,
        col: 0,
        order: current.pages.length,
        status: 'loading',
        fetchedAt: new Date().toISOString(),
      };
      // Show the new cluster and its loading card at once, then swap in the
      // fetched page or the normal error card when the request finishes.
      dispatch({ type: 'addPending', page: pending, select: true });
      const runId = runIdRef.current;
      const fetchId = beginFetch(normalized, true);
      try {
        const fetched = await fetchDraft(
          normalized,
          null,
          { linkId: null, viaExternal: false, selectSheet: null, kind: 'root' },
          runId,
          pendingId,
        );
        if (!fetched || runIdRef.current !== runId) {
          dispatch({ type: 'removePending', pageId: pendingId });
          return false;
        }
        if (runIdRef.current !== runId) {
          dispatch({ type: 'removePending', pageId: pendingId });
          return false;
        }
        const queueSeeds = fetched.internalQueue.filter(
          (link) => !link.external || settingsRef.current.fetchExternal,
        );
        const filtered = filterDraftWithExclusions(fetched.draft, queueSeeds, exclusionsRef.current);
        if (!filtered) {
          dispatch({ type: 'removePending', pageId: pendingId });
          showNotice(`Skipped ${targetHost} because it matches an active exclusion.`);
          return false;
        }
        const scopedQueue = filterQueueSeedsForCrawlScope(
          filtered.internalQueue,
          0,
          crawlScopeRef.current,
        );
        dispatch({
          type: 'resolvePending',
          pageId: pendingId,
          draft: filtered.draft,
          internalQueue: scopedQueue,
          select: true,
        });
        if (fetched.response.ok) {
          setLastOutcome({
            status: 'ok',
            kind: 'root',
            url: canonicalUrlKey(fetched.targetUrl),
            pageId: pendingId,
            title: fetched.response.page.title,
            linksFound: fetched.response.page.counts.total,
            at: Date.now(),
          });
          showNotice(
            siteWasKnown
              ? `Mapped ${targetHost}.`
              : `Mapped ${targetHost} and added its site cluster.`,
          );
        } else {
          setLastOutcome({
            status: 'error',
            kind: 'root',
            url: canonicalUrlKey(fetched.targetUrl),
            pageId: pendingId,
            reason: failureReason(fetched.response.code, fetched.response.message),
            message: fetched.response.message,
            at: Date.now(),
          });
          showNotice(
            `Could not map ${targetHost}: ${failureReason(fetched.response.code, fetched.response.message)}.`,
          );
        }
        return true;
      } finally {
        endFetch(fetchId);
      }
    },
    [beginFetch, endFetch, fetchDraft, showNotice],
  );

  const sharedStartedRef = useRef(false);
  useEffect(() => {
    if (sharedStartedRef.current || !boot.sharedUrl) return;
    sharedStartedRef.current = true;
    void startRootMap(boot.sharedUrl);
  }, [boot.sharedUrl, startRootMap]);

  // Auto crawl works in the active scope. The first pass opens queued internal
  // links from that scope together, up to the 30-card batch. Later passes fetch
  // one page at a time, including queued external links when the external
  // setting is on, into their own site clusters. Each target site keeps its own
  // card limit.
  useEffect(() => {
    if (!playing || sitemapRunning) return;
    if (busy || activeFetchIdsRef.current.size > 0) return;

    const scope = activeSite;
    const target = Math.max(1, pageTargetRef.current);
    const current = mapRef.current;
    const scopedNow = scopePages(current.pages, scope);
    const scopedQueue = queueForScope(current.pages, current.queue, scope);
    const eligible = eligibleQueueForScope(current.pages, current.queue, scope, target);

    if (eligible.length === 0) {
      setPlaying(false);
      if (!limitNotifiedRef.current) {
        const summaries = siteSummaries(scopedNow);
        const allAtLimit =
          Number.isFinite(target) &&
          summaries.length > 0 &&
          summaries.every((summary) => summary.count >= target);
        if (allAtLimit) {
          limitNotifiedRef.current = true;
          const note = crawlLimitNote(target);
          setCrawlNote(note);
          showNotice(note);
        }
      }
      return;
    }

    const runId = runIdRef.current;
    const pagesById = new Map(current.pages.map((page) => [page.id, page]));

    if (!firstPassDoneRef.current) {
      firstPassDoneRef.current = true;
      const rootPages = current.pages.filter(
        (page) =>
          page.parentId === null && (scope === ALL_SITES || pageSite(page) === scope),
      );
      const rootIds = new Set(rootPages.map((page) => page.id));
      const firstPassCap = Math.min(target, MAX_PAGES);
      const remaining = Math.max(0, firstPassCap - rootPages.length);
      if (remaining > 0) {
        const planned = pageCountsBySite(current.pages);
        const batch: BatchLoadItem[] = [];
        for (const item of eligible) {
          if (batch.length >= remaining) break;
          if (item.external) continue;
          if (!rootIds.has(item.fromPageId)) continue;
          const parent = pagesById.get(item.fromPageId);
          if (!parent) continue;
          const site = pageSite(parent);
          const used = planned.get(site) ?? 0;
          if (Number.isFinite(target) && used >= target) continue;
          planned.set(site, used + 1);
          batch.push({ url: item.url, linkId: item.linkId, parent, kind: 'crawl' });
        }
        if (batch.length > 0) {
          void loadBatch(batch, runId);
          return;
        }
      }
    }

    if (scopedQueue.length === 0) {
      setPlaying(false);
      return;
    }

    const timer = window.setTimeout(() => {
      if (
        !playingRef.current ||
        runIdRef.current !== runId ||
        activeFetchIdsRef.current.size > 0
      ) {
        return;
      }
      const latest = mapRef.current;
      const latestScope = activeSiteRef.current;
      const latestTarget = pageTargetRef.current;
      const latestEligible = eligibleQueueForScope(
        latest.pages,
        latest.queue,
        latestScope,
        latestTarget,
      );
      // Prefer an external link whose target site already has a cluster so
      // its linked page appears as its own card and the cross-site arrow has
      // a real destination. Other external links still follow in queue order.
      const pagesById = new Map(latest.pages.map((page) => [page.id, page]));
      const mappedSites = new Set(latest.pages.map((page) => pageSite(page)));
      const preferred = latestEligible.find((candidate) => {
        if (!candidate.external) return false;
        const parent = pagesById.get(candidate.fromPageId);
        if (!parent) return false;
        const targetSite = siteDomain(candidate.url);
        return targetSite !== pageSite(parent) && mappedSites.has(targetSite);
      });
      const waveSize = CRAWL_WAVE_SIZE[speed] ?? 1;
      const ordered = preferred
        ? [preferred, ...latestEligible.filter((candidate) => candidate !== preferred)]
        : latestEligible;
      const planned = pageCountsBySite(latest.pages);
      const items: BatchLoadItem[] = [];
      for (const candidate of ordered) {
        if (items.length >= waveSize) break;
        const parent = pagesById.get(candidate.fromPageId);
        if (!parent) continue;
        const site = pageSite(parent);
        const used = planned.get(site) ?? 0;
        if (Number.isFinite(latestTarget) && used >= latestTarget) continue;
        planned.set(site, used + 1);
        items.push({
          url: candidate.url,
          linkId: candidate.linkId,
          parent,
          kind: 'crawl',
          viaExternal: Boolean(candidate.external),
        });
      }
      if (items.length === 0) return;
      void loadBatch(items, runId);
    }, SPEED_MS[speed]);

    return () => window.clearTimeout(timer);
  }, [
    playing,
    sitemapRunning,
    busy,
    map.pages,
    map.queue,
    activeSite,
    speed,
    pageTarget,
    loadPage,
    loadBatch,
    showNotice,
  ]);

  // Sitemap crawl follows internal links in the active scope wave by wave
  // until the queue is empty, the per-site limit is reached, or the safety
  // limit is reached. A short pause between four-page waves keeps it polite.
  useEffect(() => {
    if (!sitemapRunning) return;
    if (busy || activeFetchIdsRef.current.size > 0) return;
    const current = mapRef.current;
    const scope = activeSite;
    const target = pageTargetRef.current;
    const unlimited = target === UNLIMITED_PAGE_TARGET;
    const scopedNow = scopePages(current.pages, scope);
    const scopedQueue = queueForScope(current.pages, current.queue, scope).filter(
      (item) => !item.external,
    );
    const doneNote = `Sitemap complete: ${formatNumber(scopedNow.length)} pages mapped for ${siteScopeLabel(scope)}; ${
      hasCrawlRestriction(crawlScopeRef.current)
        ? 'no internal links in the crawl scope are left.'
        : 'no internal links are left.'
    }`;

    if (!unlimited && scopedNow.length >= SITEMAP_PAGE_LIMIT) {
      sitemapRunningRef.current = false;
      setSitemapRunning(false);
      if (scopedQueue.length > 0) {
        setCrawlNote(
          `Sitemap stopped at its ${SITEMAP_PAGE_LIMIT}-page safety limit for ${siteScopeLabel(scope)}. ${formatNumber(scopedQueue.length)} internal links are still queued. Select Load ${PAGE_TARGET_STEP} more to continue.`,
        );
      } else {
        setCrawlNote(doneNote);
      }
      return;
    }

    if (scopedQueue.length === 0) {
      sitemapRunningRef.current = false;
      setSitemapRunning(false);
      setCrawlNote(doneNote);
      return;
    }

    const eligible = eligibleQueueForScope(current.pages, current.queue, scope, target).filter(
      (item) => !item.external,
    );
    if (eligible.length === 0) {
      sitemapRunningRef.current = false;
      setSitemapRunning(false);
      setCrawlNote(
        `Sitemap reached the card limit for ${siteScopeLabel(scope)}. ${formatNumber(scopedQueue.length)} internal links are still queued.`,
      );
      return;
    }

    const pagesById = new Map(current.pages.map((page) => [page.id, page]));
    const remaining = unlimited
      ? SITEMAP_CONCURRENCY
      : Math.min(SITEMAP_CONCURRENCY, SITEMAP_PAGE_LIMIT - scopedNow.length);
    const planned = pageCountsBySite(current.pages);
    const items: BatchLoadItem[] = [];
    for (const item of eligible) {
      if (items.length >= remaining) break;
      const parent = pagesById.get(item.fromPageId);
      if (!parent) continue;
      const site = pageSite(parent);
      const used = planned.get(site) ?? 0;
      if (Number.isFinite(target) && used >= target) continue;
      planned.set(site, used + 1);
      items.push({ url: item.url, linkId: item.linkId, parent, kind: 'crawl' });
    }
    if (items.length === 0) {
      sitemapRunningRef.current = false;
      setSitemapRunning(false);
      setCrawlNote('Sitemap stopped: no reachable internal links were left in the queue.');
      return;
    }
    const runId = runIdRef.current;
    const timer = window.setTimeout(() => {
      if (
        !sitemapRunningRef.current ||
        runIdRef.current !== runId ||
        activeFetchIdsRef.current.size > 0
      ) {
        return;
      }
      void loadBatch(items, runId);
    }, SITEMAP_WAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [sitemapRunning, busy, map.pages, map.queue, activeSite, pageTarget, loadBatch]);

  const handleMap = async () => {
    const normalized = normalizeInputUrl(input);
    if (!normalized) {
      setInputError('Enter a valid web address, like example.com or https://example.org/docs.');
      return;
    }
    if (matchesExclusions(normalized, exclusionsRef.current)) {
      setInputError('This address matches an active exclusion. Remove that rule in Settings first.');
      return;
    }

    const current = mapRef.current;
    const existing = findPageByUrl(current.pages, normalized);
    if (existing && current.pages.length > 0) {
      setInputError(null);
      setActiveSite(ALL_SITES);
      activeSiteRef.current = ALL_SITES;
      dispatch({ type: 'select', id: existing.id });
      if (existing.status === 'loading') {
        showNotice('That page is already loading.');
        setInput('');
        return;
      }
      setFitNonce((nonce) => nonce + 1);
      focusNonceRef.current += 1;
      setFocusRequest({ pageId: existing.id, nonce: focusNonceRef.current, at100: true });
      setSheetOpen(true);
      showNotice('That page is already on the map. It is selected now.');
      setInput('');
      return;
    }

    if (current.pages.length === 0) {
      // Only map the page the user asked for. Crawling starts only when the
      // user selects Crawl, never as a side effect of Map.
      await startRootMap(normalized);
      return;
    }

    const site = siteDomain(normalized);
    const siteCount = current.pages.filter((page) => pageSite(page) === site).length;
    const target = pageTargetRef.current;
    if (Number.isFinite(target) && siteCount >= target) {
      setInputError(
        `${site} already has ${formatNumber(target)} pages, its card limit. Raise Stop at or select Load ${PAGE_TARGET_STEP} more first.`,
      );
      return;
    }
    if (activeFetchIdsRef.current.size > 0) {
      setInputError('Wait for the current page to finish, then map this page.');
      return;
    }
    const added = await addRootMap(normalized);
    if (added) {
      setInput('');
      setInputError(null);
    } else {
      setInputError('Could not map this page. Check the address and try again.');
    }
  };

  const activePages = useMemo(
    () => scopePages(map.pages, activeSite),
    [map.pages, activeSite],
  );
  const activeQueue = useMemo(
    () => queueForScope(map.pages, map.queue, activeSite),
    [map.pages, map.queue, activeSite],
  );
  const activeEligibleQueue = useMemo(
    () => eligibleQueueForScope(map.pages, map.queue, activeSite, pageTarget),
    [map.pages, map.queue, activeSite, pageTarget],
  );
  const activeInternalQueue = useMemo(
    () => activeQueue.filter((item) => !item.external),
    [activeQueue],
  );
  const scopeRestricted = hasCrawlRestriction(crawlScope);
  const hasScopedOutInternal = useMemo(() => {
    if (!scopeRestricted) return false;
    return activePages.some(
      (page) =>
        page.status === 'ok' &&
        Boolean(
          page.data?.links.some(
            (link) =>
              !link.external &&
              !findPageByUrl(map.pages, link.url) &&
              !matchesExclusions(link.url, exclusions),
          ),
        ),
    );
  }, [scopeRestricted, activePages, map.pages, exclusions]);
  const activeSummaries = useMemo(() => siteSummaries(activePages), [activePages]);
  const unlimitedTarget = pageTarget === UNLIMITED_PAGE_TARGET;
  const canCrawl =
    map.pages.length > 0 && activeEligibleQueue.length > 0 && !sitemapRunning;
  const canLoadMore =
    map.pages.length > 0 &&
    !playing &&
    !sitemapRunning &&
    !busy &&
    activeEligibleQueue.length > 0 &&
    (unlimitedTarget ||
      pageTarget < MAX_PAGE_TARGET ||
      activeSummaries.some((summary) => summary.count < MAX_PAGE_TARGET));
  const canSitemap =
    map.pages.length > 0 &&
    !playing &&
    !sitemapRunning &&
    !busy &&
    (unlimitedTarget || activePages.length < SITEMAP_PAGE_LIMIT) &&
    activeInternalQueue.length > 0;

  const loadingPages = useMemo(
    () => map.pages.filter((page) => page.status === 'loading'),
    [map.pages],
  );
  const loadingHost = loadingPages.length > 0 ? hostOf(loadingPages[0].url) : null;
  const scopeName = siteScopeLabel(activeSite);
  const scopeSuffix = scopeName === 'All sites' ? 'across all sites' : `for ${scopeName}`;

  // Disabled controls explain exactly what is missing and, where useful, the
  // action that unlocks them.
  let crawlHint: string;
  if (playing) crawlHint = `Pause the crawl ${scopeSuffix}`;
  else if (canCrawl) crawlHint = `Crawl same-site links ${scopeSuffix}`;
  else if (loadingHost) crawlHint = `Wait for ${loadingHost} to finish mapping, then crawl its same-site links.`;
  else if (map.pages.length === 0) crawlHint = 'Map a page first: Crawl follows its same-site links.';
  else if (activePages.length === 0) crawlHint = `No pages mapped for ${scopeName}. Map a page in this scope first.`;
  else if (sitemapRunning) crawlHint = 'Sitemap is running. Stop Sitemap first, then start Crawl.';
  else if (activeEligibleQueue.length === 0 && activeQueue.length > 0 && !unlimitedTarget)
    crawlHint = `Card limit reached for ${scopeName}. Raise Stop at or select Load ${PAGE_TARGET_STEP} more to keep crawling.`;
  else if (activeQueue.length === 0 && hasScopedOutInternal)
    crawlHint = 'No same-site links match the crawl scope. Change or clear Crawl scope in Settings.';
  else if (activeQueue.length === 0) {
    crawlHint = activePages.some((page) => page.status === 'ok' && (page.data?.counts.internal ?? 0) > 0)
      ? 'No same-site links are waiting to crawl. Every internal link in this scope is already mapped.'
      : 'Map a page with same-site links first: no mapped page has internal links yet.';
  } else crawlHint = `No same-site pages are waiting to crawl ${scopeSuffix}. Map a page with internal links first.`;

  let sitemapHint: string;
  if (sitemapRunning) sitemapHint = `Stop Sitemap ${scopeSuffix}`;
  else if (canSitemap)
    sitemapHint = unlimitedTarget
      ? `Map every internal link ${scopeSuffix}, with no page limit`
      : `Map every internal link ${scopeSuffix}, up to a ${SITEMAP_PAGE_LIMIT}-page safety limit`;
  else if (loadingHost) sitemapHint = `Wait for ${loadingHost} to finish mapping, then start Sitemap.`;
  else if (map.pages.length === 0) sitemapHint = 'Map a page first: Sitemap follows its internal links.';
  else if (activePages.length === 0) sitemapHint = `No pages mapped for ${scopeName}. Map a page in this scope first.`;
  else if (playing) sitemapHint = 'Crawl is running. Pause Crawl first, then start Sitemap.';
  else if (busy) sitemapHint = 'Wait for the current page to finish, then start Sitemap.';
  else if (!unlimitedTarget && activePages.length >= SITEMAP_PAGE_LIMIT)
    sitemapHint = `Sitemap reached its ${SITEMAP_PAGE_LIMIT}-page safety limit for ${scopeName}. Raise Stop at or switch to Unlimited to map more.`;
  else if (activeInternalQueue.length === 0 && activeQueue.length > 0)
    sitemapHint = 'No internal links are waiting. External links can be mapped with Crawl.';
  else if (activeInternalQueue.length === 0 && hasScopedOutInternal)
    sitemapHint = 'No internal links match the crawl scope. Change or clear Crawl scope in Settings.';
  else sitemapHint = 'Map a page with internal links first: no internal links are waiting in this scope.';

  let loadMoreHint: string;
  if (canLoadMore) loadMoreHint = `Load up to ${PAGE_TARGET_STEP} more queued internal links ${scopeSuffix}`;
  else if (loadingHost) loadMoreHint = `Wait for ${loadingHost} to finish mapping, then load more pages.`;
  else if (map.pages.length === 0) loadMoreHint = `Map a page first: Load ${PAGE_TARGET_STEP} more follows its internal links.`;
  else if (activePages.length === 0) loadMoreHint = `No pages mapped for ${scopeName}. Map a page in this scope first.`;
  else if (playing) loadMoreHint = 'Crawl is running. Pause Crawl first, then load more pages.';
  else if (sitemapRunning) loadMoreHint = 'Sitemap is running. Stop Sitemap first, then load more pages.';
  else if (busy) loadMoreHint = 'Wait for the current page to finish, then load more pages.';
  else if (activeEligibleQueue.length === 0 && activeQueue.length > 0 && !unlimitedTarget)
    loadMoreHint = `Card limit reached for ${scopeName}. Raise Stop at or select Load ${PAGE_TARGET_STEP} more.`;
  else if (activeQueue.length === 0 && hasScopedOutInternal)
    loadMoreHint = 'No internal links match the crawl scope. Change or clear Crawl scope in Settings.';
  else if (activeQueue.length === 0)
    loadMoreHint = 'No internal links are waiting to map. Map a page with internal links first.';
  else if (!unlimitedTarget && pageTarget >= MAX_PAGE_TARGET && !activeSummaries.some((summary) => summary.count < MAX_PAGE_TARGET))
    loadMoreHint = `The card limit per site is capped at ${MAX_PAGE_TARGET}. Raise Stop at or map a new site to add more pages.`;
  else loadMoreHint = `No internal links can load now. Map a page with internal links first, or raise Stop at to make room.`;

  const handleToggleCrawl = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (!canCrawl) return;
    setCrawlNote(null);
    limitNotifiedRef.current = false;
    setPlaying(true);
  };

  const handlePageTargetChange = useCallback((value: number) => {
    if (!Number.isFinite(value)) return;
    const next = Math.min(MAX_PAGE_TARGET, Math.max(1, Math.trunc(value)));
    lastFiniteTargetRef.current = next;
    pageTargetRef.current = next;
    setPageTargetState(next);
    limitNotifiedRef.current = false;
    setCrawlNote((note) => (note && note.startsWith('Crawl stopped at') ? null : note));
  }, []);

  const handleUnlimitedChange = useCallback((unlimited: boolean) => {
    const next = unlimited
      ? UNLIMITED_PAGE_TARGET
      : Math.max(1, lastFiniteTargetRef.current || DEFAULT_PAGE_TARGET);
    pageTargetRef.current = next;
    setPageTargetState(next);
    limitNotifiedRef.current = false;
    setCrawlNote((note) => (note && note.startsWith('Crawl stopped at') ? null : note));
  }, []);

  const handleLoadMore = useCallback(() => {
    const current = mapRef.current;
    if (current.pages.length === 0) return;
    if (playing || sitemapRunning || activeFetchIdsRef.current.size > 0) return;
    const scope = activeSite;
    const currentUnlimited = pageTargetRef.current === UNLIMITED_PAGE_TARGET;
    const base = largestScopedSiteCount(current.pages, scope);
    const nextTarget = currentUnlimited
      ? base + PAGE_TARGET_STEP
      : Math.min(MAX_PAGE_TARGET, base + PAGE_TARGET_STEP);
    if (!currentUnlimited && nextTarget <= base) {
      showNotice(`The card limit per site is capped at ${MAX_PAGE_TARGET}.`);
      return;
    }
    const queue = eligibleQueueForScope(current.pages, current.queue, scope, nextTarget).filter(
      (item) => !item.external,
    );
    if (queue.length === 0) {
      showNotice('No internal links are waiting to map.');
      return;
    }
    const pagesById = new Map(current.pages.map((page) => [page.id, page]));
    const planned = pageCountsBySite(current.pages);
    const items: BatchLoadItem[] = [];
    for (const item of queue) {
      if (items.length >= PAGE_TARGET_STEP) break;
      const parent = pagesById.get(item.fromPageId);
      if (!parent) continue;
      const site = pageSite(parent);
      const used = planned.get(site) ?? 0;
      if (Number.isFinite(nextTarget) && used >= nextTarget) continue;
      planned.set(site, used + 1);
      items.push({ url: item.url, linkId: item.linkId, parent, kind: 'crawl' });
    }
    if (items.length === 0) {
      showNotice('No internal links are waiting to map.');
      return;
    }
    lastFiniteTargetRef.current = Number.isFinite(nextTarget) ? nextTarget : DEFAULT_PAGE_TARGET;
    pageTargetRef.current = nextTarget;
    setPageTargetState(nextTarget);
    limitNotifiedRef.current = false;
    firstPassDoneRef.current = true;
    setCrawlNote(null);
    setPlaying(true);
    void loadBatch(items, runIdRef.current);
  }, [activeSite, playing, sitemapRunning, loadBatch, showNotice]);

  const stopSitemap = useCallback(() => {
    if (!sitemapRunningRef.current) return;
    sitemapRunningRef.current = false;
    setSitemapRunning(false);
    runIdRef.current += 1;
    clearFetches();
    const current = mapRef.current;
    const scopedNow = scopePages(current.pages, activeSite);
    const scopedQueue = queueForScope(current.pages, current.queue, activeSite).filter(
      (item) => !item.external,
    );
    setCrawlNote(
      `Sitemap stopped. ${formatNumber(scopedNow.length)} pages mapped; ${formatNumber(scopedQueue.length)} internal links are still queued.`,
    );
  }, [activeSite, clearFetches]);

  const handleToggleSitemap = useCallback(() => {
    if (sitemapRunningRef.current) {
      stopSitemap();
      return;
    }
    const current = mapRef.current;
    if (current.pages.length === 0) return;
    if (playing || activeFetchIdsRef.current.size > 0) {
      showNotice('Wait for the current crawl to pause or finish first.');
      return;
    }
    const scope = activeSite;
    const scopedNow = scopePages(current.pages, scope);
    const scopedQueue = queueForScope(current.pages, current.queue, scope).filter(
      (item) => !item.external,
    );
    const unlimited = pageTargetRef.current === UNLIMITED_PAGE_TARGET;
    if (!unlimited && scopedNow.length >= SITEMAP_PAGE_LIMIT) {
      setCrawlNote(
        `Sitemap stopped at its ${SITEMAP_PAGE_LIMIT}-page safety limit for ${siteScopeLabel(scope)}.`,
      );
      return;
    }
    if (scopedQueue.length === 0) {
      showNotice(`No internal links are waiting to map for ${siteScopeLabel(scope)}.`);
      return;
    }
    setPlaying(false);
    firstPassDoneRef.current = true;
    if (!unlimited) {
      lastFiniteTargetRef.current = SITEMAP_PAGE_LIMIT;
      pageTargetRef.current = SITEMAP_PAGE_LIMIT;
      setPageTargetState(SITEMAP_PAGE_LIMIT);
    }
    limitNotifiedRef.current = false;
    setCrawlNote(null);
    sitemapRunningRef.current = true;
    setSitemapRunning(true);
  }, [activeSite, playing, showNotice, stopSitemap]);

  const focusPage = useCallback((pageId: string, at100 = false) => {
    focusNonceRef.current += 1;
    setFocusRequest({ pageId, nonce: focusNonceRef.current, at100 });
  }, []);

  const focusCanvasSoon = useCallback(() => {
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.canvas-host')?.focus({ preventScroll: true });
    });
  }, []);

  const openFullPage = useCallback((url: string, title?: string) => {
    setSearchOpen(false);
    setOverview(false);
    setOverviewOffer(false);
    setSheetOpen(false);
    setInteractView(null);
    fullPageNonceRef.current += 1;
    setFullPageView({
      url,
      title: title || hostOf(url),
      nonce: fullPageNonceRef.current,
    });
  }, []);

  const registerViewHistory = useCallback(() => {
    try {
      const raw = window.history.state;
      const current =
        raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const next = { ...current, webmapperView: 'interact' };
      if (current.webmapperView === 'interact') {
        window.history.replaceState(next, '', window.location.href);
      } else {
        window.history.pushState(next, '', window.location.href);
      }
    } catch {
      // History can be restricted in some contexts; the views still open.
    }
  }, []);

  const openInteract = useCallback(
    (url?: string | null, title?: string, origin: 'start' | 'map' = 'map') => {
      setSearchOpen(false);
      setOverview(false);
      setOverviewOffer(false);
      setSheetOpen(false);
      setFullPageView(null);
      interactOriginRef.current = origin;
      interactNonceRef.current += 1;
      setInteractView({
        url: url ?? null,
        title: title || (url ? hostOf(url) : 'Interact'),
        origin,
        nonce: interactNonceRef.current,
      });
      registerViewHistory();
    },
    [registerViewHistory],
  );

  const closeInteract = useCallback(() => {
    const origin = interactOriginRef.current;
    interactOriginRef.current = null;
    setInteractView(null);
    if (origin === 'start') setShowStart(true);
    try {
      const raw = window.history.state;
      const state = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      if (state?.webmapperView === 'interact') {
        const depth =
          typeof state.webmapperInteractDepth === 'number' ? state.webmapperInteractDepth : 0;
        window.history.go(-(depth + 1));
      }
    } catch {
      // Ignore history restrictions.
    }
  }, []);

  useEffect(() => {
    const onPopState = () => {
      if (!interactView) return;
      const raw = window.history.state;
      const state = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      if (state?.webmapperView === 'interact') return;
      interactOriginRef.current = null;
      setInteractView(null);
      if (interactView.origin === 'start') setShowStart(true);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [interactView]);

  const handleChooseMap = useCallback(() => {
    setShowStart(false);
  }, []);

  const handleChooseInteract = useCallback(() => {
    setShowStart(false);
    openInteract(null, '', 'start');
  }, [openInteract]);

  const handleGoHome = useCallback(() => {
    setShowStart(true);
    setPresenting(false);
    interactOriginRef.current = null;
    setFullPageView(null);
    setInteractView(null);
    setSheetOpen(false);
    setSearchOpen(false);
    setOverview(false);
    setOverviewOffer(false);
  }, []);

  const handleSelectPage = useCallback(
    (id: string) => {
      dispatch({ type: 'select', id });
      if (settingsRef.current.fullPage) {
        const page = mapRef.current.pages.find((candidate) => candidate.id === id);
        if (page && page.status !== 'loading') {
          openFullPage(page.url, page.data?.title);
          return;
        }
      }
      setSheetOpen(true);
    },
    [openFullPage],
  );

  const handleSelectPageQuiet = useCallback((id: string) => {
    dispatch({ type: 'select', id });
  }, []);

  const handleOpenInspectorList = useCallback((id: string) => {
    dispatch({ type: 'select', id });
    setSheetOpen(true);
    window.setTimeout(() => {
      document.querySelector('.side-link-list')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }, 180);
  }, []);

  const handleOpenLink = useCallback(
    (source: MappedPage, link: PageLink) => {
      const current = mapRef.current;
      const existing = findPageByUrl(current.pages, link.url);
      if (existing) {
        dispatch({ type: 'select', id: existing.id });
        setSheetOpen(true);
        focusPage(existing.id);
        return;
      }

      if (sitemapRunningRef.current) {
        showNotice('Stop the sitemap first, then select a link.');
        return;
      }
      const target = pageTargetRef.current;
      const targetSite = siteDomain(link.url);
      const siteCount = current.pages.filter((page) => pageSite(page) === targetSite).length;
      if (Number.isFinite(target) && siteCount >= target) {
        const note = `Crawl stopped at ${formatNumber(target)} pages per site, the card limit for ${targetSite}. Select Load ${PAGE_TARGET_STEP} more or raise Stop at to keep going.`;
        setCrawlNote(note);
        showNotice(note);
        return;
      }
      if (activeFetchIdsRef.current.size > 0) {
        showNotice('Pages are still loading. Wait for them to finish.');
        return;
      }

      setPlaying(false);
      void loadPage(
        link.url,
        source,
        { linkId: link.id, viaExternal: link.external, selectSheet: true, kind: 'link' },
        runIdRef.current,
        true,
      );
    },
    [focusPage, loadPage, showNotice],
  );

  const handleExpandNext = useCallback(
    (page: MappedPage | null) => {
      if (!page || page.status !== 'ok') return;
      const current = mapRef.current;
      const nextInternal = nextInternalLink(page, current.pages);
      let next: PageLink | null = nextInternal;
      let externalTarget = false;
      if (!next) {
        const nextExternal = nextExternalLink(page, current.pages);
        if (!nextExternal) {
          showNotice('Every link on this page is already mapped.');
          return;
        }
        if (!settingsRef.current.fetchExternal) {
          showNotice(
            'All internal links are mapped. Turn on “Fetch external links too” in Settings to fetch this page’s external links.',
          );
          return;
        }
        next = nextExternal;
        externalTarget = true;
      }
      if (sitemapRunningRef.current) {
        showNotice('Stop the sitemap first, then expand a page.');
        return;
      }
      const target = pageTargetRef.current;
      const targetSite = externalTarget ? siteDomain(next.url) : pageSite(page);
      const siteCount = current.pages.filter(
        (candidate) => pageSite(candidate) === targetSite,
      ).length;
      if (Number.isFinite(target) && siteCount >= target) {
        limitNotifiedRef.current = true;
        const note = `Crawl stopped at ${formatNumber(target)} pages per site, the card limit for ${targetSite}. Select Load ${PAGE_TARGET_STEP} more or raise Stop at to keep going.`;
        setCrawlNote(note);
        showNotice(note);
        return;
      }
      if (activeFetchIdsRef.current.size > 0) {
        showNotice('Pages are still loading. Wait for them to finish.');
        return;
      }

      setPlaying(false);
      void loadPage(
        next.url,
        page,
        {
          linkId: next.id,
          viaExternal: externalTarget || next.external,
          selectSheet: true,
          kind: 'expand',
        },
        runIdRef.current,
        true,
      );
    },
    [loadPage, showNotice],
  );

  const handleSelectSource = useCallback(
    (pageId: string) => {
      const current = mapRef.current;
      if (!current.pages.some((page) => page.id === pageId)) return;
      const scope = activeSiteRef.current;
      if (
        scope !== ALL_SITES &&
        !current.pages.some((page) => page.id === pageId && pageSite(page) === scope)
      ) {
        setActiveSite(ALL_SITES);
        activeSiteRef.current = ALL_SITES;
      }
      dispatch({ type: 'select', id: pageId });
      setSheetOpen(true);
      focusPage(pageId);
    },
    [focusPage],
  );

  const retryPage = useCallback(
    async (pageId: string, quiet = false): Promise<boolean> => {
      const current = mapRef.current;
      const page = current.pages.find((candidate) => candidate.id === pageId);
      if (!page) return false;
      if (sitemapRunningRef.current) {
        if (!quiet) showNotice('Stop the sitemap first, then try again.');
        return false;
      }
      if (activeFetchIdsRef.current.size > 0) {
        if (!quiet) showNotice('Pages are still loading. Wait for them to finish.');
        return false;
      }
      const fetchId = beginFetch(page.url, false);
      try {
        const fetched = await fetchDraft(
          page.url,
          null,
          {
            linkId: page.parentLinkId,
            viaExternal: page.viaExternal,
            selectSheet: null,
            kind: 'link',
          },
          runIdRef.current,
        );
        if (!fetched) return false;
        const latest = mapRef.current;
        const existing = latest.pages.find((candidate) => candidate.id === pageId);
        if (!existing) return false;
        if (!fetched.response.ok) {
          const reason = failureReason(fetched.response.code, fetched.response.message);
          if (existing.status === 'error') {
            const updated: MappedPage = {
              ...existing,
              status: 'error',
              data: undefined,
              error: {
                code: fetched.response.code,
                message: fetched.response.message,
                ...(fetched.response.status != null ? { status: fetched.response.status } : {}),
              },
              fetchedAt: fetched.draft.fetchedAt,
              restored: false,
            };
            dispatch({
              type: 'replaceData',
              pages: latest.pages.map((candidate) =>
                candidate.id === pageId ? updated : candidate,
              ),
              queue: latest.queue,
            });
          }
          setLastOutcome({
            status: 'error',
            kind: 'link',
            url: canonicalUrlKey(page.url),
            pageId,
            reason,
            message: fetched.response.message,
            at: Date.now(),
          });
          if (!quiet) {
            showNotice(`Could not fetch ${hostOf(page.url)} again: ${reason}.`);
          }
          return false;
        }
        const filtered = filterDraftWithExclusions(
          fetched.draft,
          fetched.internalQueue,
          exclusionsRef.current,
        );
        if (!filtered) {
          if (!quiet) {
            showNotice(`Skipped ${hostOf(page.url)} because it matches an active exclusion.`);
          }
          return false;
        }
        const updated: MappedPage = {
          ...existing,
          url: filtered.draft.url,
          aliases: filtered.draft.aliases,
          status: 'ok',
          data: filtered.draft.data,
          error: undefined,
          fetchedAt: filtered.draft.fetchedAt,
          restored: false,
        };
        const aliases = new Set(updated.aliases);
        const known = new Set<string>();
        for (const candidate of latest.pages) {
          for (const alias of candidate.aliases) known.add(alias);
        }
        for (const alias of aliases) known.add(alias);
        const queue = latest.queue.filter((item) => !aliases.has(item.url));
        const queued = new Set(queue.map((item) => item.url));
        const pageDepth = pageDepthMap(latest.pages).get(pageId) ?? 0;
        const seeds = filterQueueSeedsForCrawlScope(
          filtered.internalQueue.filter(
            (link) => !link.external || settingsRef.current.fetchExternal,
          ),
          pageDepth,
          crawlScopeRef.current,
        );
        for (const link of seeds) {
          const url = canonicalUrlKey(link.url);
          if (!url || known.has(url) || queued.has(url)) continue;
          queued.add(url);
          queue.push({
            url,
            fromPageId: pageId,
            linkId: link.linkId,
            ...(link.external ? { external: true } : {}),
          });
        }
        dispatch({
          type: 'replaceData',
          pages: latest.pages.map((candidate) =>
            candidate.id === pageId ? updated : candidate,
          ),
          queue,
        });
        setLastOutcome({
          status: 'ok',
          kind: 'link',
          url: canonicalUrlKey(fetched.targetUrl),
          pageId,
          title: fetched.response.page.title,
          linksFound: fetched.response.page.counts.total,
          at: Date.now(),
        });
        if (!quiet) showNotice(`Loaded ${hostOf(updated.url)}.`);
        return true;
      } finally {
        endFetch(fetchId);
      }
    },
    [beginFetch, endFetch, fetchDraft, showNotice],
  );

  const handleRetryPage = useCallback(
    (pageId: string) => {
      void retryPage(pageId);
    },
    [retryPage],
  );

  const handleRetryFailed = useCallback(async () => {
    if (sitemapRunningRef.current) {
      showNotice('Stop the sitemap first, then try again.');
      return;
    }
    if (activeFetchIdsRef.current.size > 0) {
      showNotice('Pages are still loading. Wait for them to finish.');
      return;
    }
    const failed = mapRef.current.pages.filter((page) => page.status === 'error');
    if (failed.length === 0) {
      showNotice('No failed pages to retry.');
      return;
    }
    const label = failed.length === 1 ? 'page' : 'pages';
    showNotice(`Retrying ${failed.length} failed ${label}…`);
    let loaded = 0;
    let stillFailed = 0;
    for (const page of failed) {
      const current = mapRef.current.pages.find((candidate) => candidate.id === page.id);
      if (!current || current.status !== 'error') continue;
      const ok = await retryPage(page.id, true);
      if (ok) loaded += 1;
      else stillFailed += 1;
    }
    showNotice(
      `Retried ${failed.length} failed ${label}: ${loaded} loaded${
        stillFailed > 0 ? `, ${stillFailed} still failed` : ''
      }.`,
    );
  }, [retryPage, showNotice]);

  const handleFindOnCanvas = (pageId: string) => {
    dispatch({ type: 'select', id: pageId });
    setSheetOpen(false);
    focusPage(pageId);
  };

  const handleAssignNumbersBatch = useCallback(
    (changes: Record<string, Record<number, number>>) => {
      dispatch({ type: 'assignNumbersBatch', changes });
    },
    [],
  );

  const handleStartPresentation = useCallback((site: string) => {
    const current = mapRef.current;
    const page = siteEntryPage(current.pages, site);
    if (!page || page.status === 'loading') return;
    setActiveSite(site);
    activeSiteRef.current = site;
    dispatch({ type: 'select', id: page.id });
    setOverview(false);
    setSheetOpen(false);
    setSearchOpen(false);
    setExpandedIds(new Set());
    setEnlargedIds(new Set());
    setPresenting(true);
  }, []);

  const handleOpenSiteInteract = useCallback(
    (site: string) => {
      const page = siteEntryPage(mapRef.current.pages, site);
      if (!page) {
        showNotice(`There are no pages for ${site} to open.`);
        return;
      }
      openInteract(page.url, page.data?.title);
    },
    [openInteract, showNotice],
  );

  const handleDeleteSite = useCallback(
    (site: string) => {
      if (activeFetchIdsRef.current.size > 0 || playingRef.current || sitemapRunningRef.current) {
        showNotice('Wait for the current crawl to stop or finish, then delete this site.');
        return;
      }
      const current = mapRef.current;
      const result = removeSiteFromMap(current.pages, current.queue, site);
      if (result.removedCount === 0) {
        showNotice(`There are no pages for ${site} on the map.`);
        return;
      }
      const nextScope =
        activeSiteRef.current === ALL_SITES ||
        result.pages.some((page) => pageSite(page) === activeSiteRef.current)
          ? activeSiteRef.current
          : ALL_SITES;
      dispatch({ type: 'replaceData', pages: result.pages, queue: result.queue });
      if (nextScope !== activeSiteRef.current) {
        setActiveSite(nextScope);
        activeSiteRef.current = nextScope;
      }
      setExpandedIds((prev) => {
        const alive = new Set(result.pages.map((page) => page.id));
        const next = new Set([...prev].filter((id) => alive.has(id)));
        return next.size === prev.size ? prev : next;
      });
      setEnlargedIds((prev) => {
        const alive = new Set(result.pages.map((page) => page.id));
        const next = new Set([...prev].filter((id) => alive.has(id)));
        return next.size === prev.size ? prev : next;
      });
      if (current.selectedId && result.removedPageIds.has(current.selectedId)) {
        const scoped = scopePages(result.pages, nextScope);
        const root = scoped.find((page) => page.parentId === null) ?? scoped[0];
        setSheetOpen(false);
        if (root) dispatch({ type: 'select', id: root.id });
      }
      if (result.pages.length === 0) {
        setInput('');
        setInputError(null);
        clearSavedMap();
        clearShareUrl();
      }
      setFitNonce((nonce) => nonce + 1);
      showNotice(
        `Deleted ${site}. Removed ${formatNumber(result.removedCount)} ${result.removedCount === 1 ? 'page' : 'pages'}.`,
      );
    },
    [showNotice],
  );

  const handleUnloadRenders = useCallback(() => {
    setUnloadNonce((nonce) => nonce + 1);
    showNotice('Unloaded rendered cards. They render again when you select or move near a card.');
  }, [showNotice]);

  // A script-built page can report its links and readable text from the
  // sandboxed frame. Only plain text and http(s) URLs reach this handler.
  const handleScriptContent = useCallback((pageId: string, content: ScriptFrameContent) => {
    const current = mapRef.current;
    const page = current.pages.find((candidate) => candidate.id === pageId);
    if (!page || page.status !== 'ok' || !page.data) return;
    const data = page.data;
    let pageOrigin = '';
    try {
      pageOrigin = new URL(data.url).origin;
    } catch {
      pageOrigin = '';
    }
    const nextLinks: PageLink[] = [];
    const seen = new Set<string>();
    for (const raw of content.links) {
      if (nextLinks.length >= 64) break;
      let parsed: URL;
      try {
        parsed = new URL(raw.url);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      parsed.hash = '';
      const href = parsed.href;
      if (seen.has(href)) continue;
      seen.add(href);
      if (canonicalUrlKey(href) === canonicalUrlKey(data.url)) continue;
      const label = raw.label.replace(/\s+/g, ' ').trim().slice(0, 120) || parsed.hostname;
      const id = nextLinks.length;
      nextLinks.push({
        id,
        number: id + 1,
        url: href,
        label,
        nodeLabel: label,
        external: parsed.origin !== pageOrigin,
      });
    }
    const patch: Partial<PageData> = {};
    if (nextLinks.length > 0) {
      const previous = data.links.map((link) => `${link.url}\n${link.label}`).join('\n');
      const next = nextLinks.map((link) => `${link.url}\n${link.label}`).join('\n');
      if (previous !== next) {
        const internal = nextLinks.filter((link) => !link.external).length;
        const external = nextLinks.length - internal;
        patch.links = nextLinks;
        patch.counts = {
          internal,
          external,
          total: nextLinks.length,
          mapped: nextLinks.length,
          hidden: 0,
        };
      }
    }
    if (pageHasNoText(data) && content.text.length >= 40) {
      patch.blocks = [
        {
          type: 'paragraph',
          runs: [{ kind: 'text', text: content.text.replace(/\s+/g, ' ').trim().slice(0, 600) }],
          lead: true,
        },
      ];
    }
    if (Object.keys(patch).length === 0) return;
    dispatch({ type: 'patchPageData', pageId, patch });
  }, []);

  const handleSiteChange = useCallback((site: string) => {
    setActiveSite(site);
    activeSiteRef.current = site;
    setOverview(false);
    setSheetOpen(false);
    const current = mapRef.current;
    const scoped = scopePages(current.pages, site);
    const root = scoped.find((page) => page.parentId === null) ?? scoped[0];
    dispatch({ type: 'select', id: root?.id ?? null });
    setFitNonce((nonce) => nonce + 1);
  }, []);

  const handleAddExclusion = useCallback(
    (raw: string): boolean => {
      const parsed = normalizeExclusionInput(raw);
      if (!parsed) {
        showNotice('Enter a site like macrumors.com, or a URL pattern like /login or *.pdf.');
        return false;
      }
      if (
        exclusionsRef.current.some(
          (rule) =>
            rule.kind === parsed.kind && rule.value.toLowerCase() === parsed.value.toLowerCase(),
        )
      ) {
        showNotice('That exclusion is already active.');
        return false;
      }
      const rule = makeExclusionRule(parsed.kind, parsed.value);
      const next = [...exclusionsRef.current, rule];
      exclusionsRef.current = next;
      setExclusions(next);
      const current = mapRef.current;
      const pruned = pruneMapWithExclusions(current.pages, current.queue, next);
      dispatch({ type: 'replaceData', pages: pruned.pages, queue: pruned.queue });
      setExpandedIds((prev) => {
        const alive = new Set(pruned.pages.map((page) => page.id));
        const nextExpanded = new Set([...prev].filter((id) => alive.has(id)));
        return nextExpanded.size === prev.size ? prev : nextExpanded;
      });
      setEnlargedIds((prev) => {
        const alive = new Set(pruned.pages.map((page) => page.id));
        const nextEnlarged = new Set([...prev].filter((id) => alive.has(id)));
        return nextEnlarged.size === prev.size ? prev : nextEnlarged;
      });
      if (current.selectedId && !pruned.pages.some((page) => page.id === current.selectedId)) {
        setSheetOpen(false);
      }
      if (
        activeSiteRef.current !== ALL_SITES &&
        !pruned.pages.some((page) => pageSite(page) === activeSiteRef.current)
      ) {
        setActiveSite(ALL_SITES);
        activeSiteRef.current = ALL_SITES;
        setFitNonce((nonce) => nonce + 1);
      } else if (pruned.removedPages > 0 && pruned.pages.length > 0) {
        setFitNonce((nonce) => nonce + 1);
      }
      const label = rule.kind === 'site' ? rule.value : `pattern “${rule.value}”`;
      const bits: string[] = [];
      if (pruned.removedPages > 0) {
        bits.push(`${formatNumber(pruned.removedPages)} ${pruned.removedPages === 1 ? 'page' : 'pages'}`);
      }
      if (pruned.removedQueue > 0) {
        bits.push(
          `${formatNumber(pruned.removedQueue)} queued ${pruned.removedQueue === 1 ? 'URL' : 'URLs'}`,
        );
      }
      if (pruned.removedLinks > 0) {
        bits.push(
          `${formatNumber(pruned.removedLinks)} ${pruned.removedLinks === 1 ? 'link' : 'links'}`,
        );
      }
      showNotice(
        bits.length > 0
          ? `Excluded ${label}. Removed ${bits.join(', ')}. Future matching links will be skipped.`
          : `Excluded ${label}. Matching links will be skipped.`,
      );
      return true;
    },
    [showNotice],
  );

  const handleRemoveExclusion = useCallback(
    (id: string) => {
      const next = exclusionsRef.current.filter((rule) => rule.id !== id);
      exclusionsRef.current = next;
      setExclusions(next);
      showNotice('Exclusion removed. New links and crawls can use it again.');
    },
    [showNotice],
  );

  const handleCardDisplayChange = useCallback((display: CardDisplay) => {
    setCardDisplay(normalizeCardDisplay(display));
  }, []);

  const handleSaveScrape = useCallback(
    (name: string): SaveScrapeResult => {
      const current = mapRef.current;
      const result = saveNamedScrape(name, current.pages, pageTargetRef.current, {
        exclusions: exclusionsRef.current,
        cardDisplay,
        crawlScope: crawlScopeRef.current,
      });
      if (result.ok) {
        showNotice(
          result.overwritten
            ? `Updated “${name.trim()}”.`
            : `Saved “${name.trim()}”.`,
        );
      }
      return result;
    },
    [cardDisplay, showNotice],
  );

  const handleOpenScrape = useCallback(
    (restored: RestoredMap, name: string) => {
      setPlaying(false);
      playingRef.current = false;
      sitemapRunningRef.current = false;
      setSitemapRunning(false);
      runIdRef.current += 1;
      clearFetches();
      const nextExclusions = restored.exclusions;
      exclusionsRef.current = nextExclusions;
      setExclusions(nextExclusions);
      setCardDisplay(normalizeCardDisplay(restored.cardDisplay));
      const nextScope = normalizeCrawlScope(restored.crawlScope);
      crawlScopeRef.current = nextScope;
      setCrawlScope(nextScope);
      pageTargetRef.current = restored.pageTarget;
      if (Number.isFinite(restored.pageTarget)) {
        lastFiniteTargetRef.current = restored.pageTarget;
      }
      setPageTargetState(restored.pageTarget);
      limitNotifiedRef.current = false;
      firstPassDoneRef.current = false;
      setCrawlNote(null);
      setLastOutcome(null);
      setNotice(null);
      setExpandedIds(new Set());
      setEnlargedIds(new Set());
      setSheetOpen(false);
      setOverview(false);
      setOverviewOffer(false);
      setActiveSite(ALL_SITES);
      activeSiteRef.current = ALL_SITES;
      setInput('');
      setInputError(null);
      clearShareUrl();
      dispatch({
        type: 'replaceData',
        pages: restored.pages,
        queue: rebuildQueueFromSavedPages(
          restored.pages,
          settingsRef.current.fetchExternal,
          nextScope,
        ).filter((item) => !matchesExclusions(item.url, nextExclusions)),
      });
      const root = restored.pages.find((page) => page.parentId === null) ?? restored.pages[0];
      dispatch({ type: 'select', id: root?.id ?? null });
      setFitNonce((nonce) => nonce + 1);
      showNotice(`Opened “${name}”.`);
    },
    [clearFetches, showNotice],
  );

  // Positions depend on card sizes and order, not on link numbers. Keep the
  // same Map while only reading-order numbers or script text change.
  const layoutKey = useMemo(
    () => layoutSignature(activePages, expandedIds, undefined, windowWidth),
    [activePages, expandedIds, windowWidth],
  );
  const activePagesRef = useRef(activePages);
  activePagesRef.current = activePages;
  const positionsRefCache = useRef<{ key: string; positions: Map<string, PagePosition> } | null>(null);
  const positions = useMemo(() => {
    if (positionsRefCache.current && positionsRefCache.current.key === layoutKey) {
      return positionsRefCache.current.positions;
    }
    const next = layoutPages(activePagesRef.current, expandedIds, undefined, windowWidth);
    positionsRefCache.current = { key: layoutKey, positions: next };
    return next;
  }, [layoutKey, expandedIds, windowWidth]);

  const searchIndex = useMemo(
    () =>
      searchOpen || searchQuery
        ? buildSearchIndex(activePages)
        : { pages: [], links: [], totalLinks: 0 },
    [activePages, searchOpen, searchQuery],
  );
  const searchResults = useMemo(
    () => runSearch(searchIndex, searchQuery),
    [searchIndex, searchQuery],
  );
  const searchRows = useMemo(() => flattenSearchRows(searchResults), [searchResults]);
  const activeSearchRow = searchRows.length > 0 ? Math.min(searchActive, searchRows.length - 1) : -1;

  const closeSearch = useCallback(
    (returnToCanvas = false) => {
      setSearchOpen(false);
      setSearchQuery('');
      setSearchActive(0);
      if (returnToCanvas) {
        window.requestAnimationFrame(() => {
          document.querySelector<HTMLElement>('.canvas-host')?.focus({ preventScroll: true });
        });
      }
    },
    [],
  );

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    setSearchFocusNonce((nonce) => nonce + 1);
  }, []);

  const handleSearchQueryChange = useCallback((value: string) => {
    setSearchQuery(value);
    setSearchActive(0);
    setSearchOpen(true);
  }, []);

  const handleSearchSelect = useCallback(
    (item: SearchItem) => {
      setSearchOpen(false);
      setSearchQuery('');
      setSearchActive(0);
      if (item.kind === 'page') {
        setOverview(false);
        setSheetOpen(false);
        dispatch({ type: 'select', id: item.page.id });
        focusPage(item.page.id, true);
      } else {
        setOverview(false);
        dispatch({ type: 'select', id: item.page.id });
        setSheetOpen(true);
        inspectorHighlightNonceRef.current += 1;
        setInspectorHighlight({
          pageId: item.page.id,
          linkId: item.link.id,
          nonce: inspectorHighlightNonceRef.current,
        });
      }
      focusCanvasSoon();
    },
    [focusCanvasSoon, focusPage],
  );

  const handleSearchKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (searchRows.length > 0) {
          setSearchActive((activeSearchRow + 1) % searchRows.length);
        }
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (searchRows.length > 0) {
          setSearchActive((activeSearchRow - 1 + searchRows.length) % searchRows.length);
        }
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (activeSearchRow >= 0) handleSearchSelect(searchRows[activeSearchRow]);
      }
    },
    [activeSearchRow, handleSearchSelect, searchRows],
  );

  useEffect(() => {
    if (!searchOpen) return;
    let cancelled = false;
    const focusInput = () => {
      if (cancelled) return;
      const el = window.innerWidth >= 900 ? desktopSearchRef.current : sheetSearchRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.select();
    };
    const raf = window.requestAnimationFrame(focusInput);
    const timer = window.setTimeout(() => {
      const el = window.innerWidth >= 900 ? desktopSearchRef.current : sheetSearchRef.current;
      if (el && document.activeElement !== el) focusInput();
    }, 60);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [searchOpen, searchFocusNonce, windowWidth]);

  useEffect(() => {
    if (fullPageView || interactView) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey && key === 'k') {
        event.preventDefault();
        event.stopPropagation();
        openSearch();
        return;
      }
      if (event.key === 'Escape' && searchOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeSearch(true);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [searchOpen, openSearch, closeSearch, fullPageView, interactView]);

  // The overview invitation appears in the top bar only after a crawl ends.
  // When the map is larger than one screen, offer it once with a highlight.
  const crawlingNow = playing || sitemapRunning;
  const prevPlayingRef = useRef(crawlingNow);
  useEffect(() => {
    const wasPlaying = prevPlayingRef.current;
    prevPlayingRef.current = crawlingNow;
    if (crawlingNow) {
      setOverviewOffer(false);
      return;
    }
    if (!wasPlaying || map.pages.length <= 6) return;
    const bounds = boundsOfPositions(positions.values());
    const largerThanScreen = bounds
      ? bounds.width > Math.max(760, window.innerWidth - 360) ||
        bounds.height > Math.max(520, window.innerHeight - 150)
      : false;
    if (largerThanScreen) setOverviewOffer(true);
  }, [crawlingNow, map.pages.length, positions]);

  const handleSetOverview = useCallback((open: boolean) => {
    if (open) {
      setSheetOpen(false);
      setOverviewOffer(false);
      setEnlargedIds(new Set());
    }
    setOverview(open);
  }, []);

  const targets = useMemo<TargetLookup>(() => {
    const mapped = new Map<string, { pageId: string; status: 'ok' | 'error' }>();
    for (const page of map.pages) {
      if (page.status === 'loading') continue;
      for (const alias of page.aliases) {
        mapped.set(alias, { pageId: page.id, status: page.status });
      }
    }
    return {
      mapped,
      queued: new Set(map.queue.map((item) => item.url)),
      fetchingUrls: new Set(activeFetches.map((fetch) => fetch.url)),
    };
  }, [map.pages, map.queue, activeFetches]);

  const pagesMapped = useMemo(
    () => map.pages.reduce((count, page) => count + (page.status === 'ok' ? 1 : 0), 0),
    [map.pages],
  );
  const linkHealth = useMemo(() => buildLinkHealth(map.pages), [map.pages]);
  const retryingPageIds = useMemo(
    () =>
      new Set(
        map.pages
          .filter((page) => targets.fetchingUrls.has(canonicalUrlKey(page.url)))
          .map((page) => page.id),
      ),
    [map.pages, targets.fetchingUrls],
  );
  const retryingFailed = useMemo(
    () =>
      map.pages.some(
        (page) =>
          page.status === 'error' && targets.fetchingUrls.has(canonicalUrlKey(page.url)),
      ),
    [map.pages, targets.fetchingUrls],
  );
  const selectedPage = useMemo(
    () => activePages.find((page) => page.id === map.selectedId) ?? null,
    [activePages, map.selectedId],
  );
  const crossSources = useMemo(
    () => (selectedPage ? findCrossSiteSources(selectedPage, map.pages) : []),
    [selectedPage, map.pages],
  );
  const nextLink = useMemo(
    () => (selectedPage ? nextInternalLink(selectedPage, activePages) : null),
    [selectedPage, activePages],
  );
  const nextExternal = useMemo(
    () => (selectedPage ? nextExternalLink(selectedPage, map.pages) : null),
    [selectedPage, map.pages],
  );
  const selectedSiteCount = useMemo(
    () =>
      selectedPage
        ? map.pages.filter((page) => pageSite(page) === pageSite(selectedPage)).length
        : 0,
    [selectedPage, map.pages],
  );
  const limitReached = Boolean(
    selectedPage && Number.isFinite(pageTarget) && selectedSiteCount >= pageTarget,
  );
  const mapSites = useMemo(() => siteSummaries(map.pages), [map.pages]);
  const presentableSites = useMemo(
    () =>
      new Set(
        mapSites
          .filter((site) =>
            map.pages.some((page) => pageSite(page) === site.site && page.status !== 'loading'),
          )
          .map((site) => site.site),
      ),
    [map.pages, mapSites],
  );
  const defaultScrapeName = useMemo(() => {
    if (mapSites.length === 0) return 'Untitled scrape';
    if (mapSites.length === 1) return mapSites[0].site;
    if (mapSites.length === 2) return `${mapSites[0].site} + ${mapSites[1].site}`;
    return `${mapSites[0].site} + ${mapSites.length - 1} more`;
  }, [mapSites]);

  const handleViewModeChange = useCallback((mode: 'map' | 'compact') => {
    setViewMode(mode);
    if (mode === 'compact') {
      setOverview(false);
      setEnlargedIds(new Set());
    }
  }, []);

  if (interactView) {
    return (
      <Suspense fallback={<div className="interact-view" data-interact-loading="true" />}>
        <InteractView
          key={interactView.nonce}
          url={interactView.url}
          title={interactView.title}
          backLabel={interactView.origin === 'start' ? 'Back to start' : 'Back to map'}
          onClose={closeInteract}
          settings={settings}
          onSettingsChange={handleSettingsChange}
        />
      </Suspense>
    );
  }

  if (showStart) {
    return (
      <div className="start-screen" data-start-screen="true">
        <header className="start-head">
          <div className="start-brand" aria-label="Webmapper">
            <BrandMark size={28} />
            <span className="brand-name">Webmapper</span>
          </div>
          <button
            type="button"
            className="start-theme-toggle"
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            data-start-theme-toggle="true"
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
          </button>
        </header>
        <main className="start-main">
          <div className="start-intro">
            <span className="eyebrow">Webmapper</span>
            <h1>Choose a place to start</h1>
            <p>Map a site as connected cards, or run a packed page offline and follow its links in Interact.</p>
          </div>
          <div className="start-cards">
            <button
              type="button"
              className="start-card"
              onClick={handleChooseMap}
              data-start-card="map"
            >
              <span className="start-card-icon" aria-hidden="true">
                <MapCardMark size={30} />
              </span>
              <span className="start-card-title">Map</span>
              <span className="start-card-desc">
                Map a website as linked page cards. Crawl, inspect and save your map.
              </span>
              <span className="start-card-go">
                Open Map <Icon name="arrowRight" size={13} />
              </span>
            </button>
            <button
              type="button"
              className="start-card"
              onClick={handleChooseInteract}
              data-start-card="interact"
            >
              <span className="start-card-icon" aria-hidden="true">
                <InteractCardMark size={30} />
              </span>
              <span className="start-card-title">Interact</span>
              <span className="start-card-desc">
                Pack a page into an offline snapshot, follow links page by page, and browse with the live network blocked.
              </span>
              <span className="start-card-go">
                Open Interact <Icon name="arrowRight" size={13} />
              </span>
            </button>
          </div>
          {map.pages.length > 0 ? (
            <p className="start-note">
              <Icon name="info" size={13} />
              <span>
                Your saved map with {formatNumber(map.pages.length)}{' '}
                {map.pages.length === 1 ? 'page' : 'pages'} is still here. Open Map to continue.
              </span>
            </p>
          ) : null}
        </main>
      </div>
    );
  }

  if (presenting) {
    return (
      <Suspense fallback={<div className="presentation" data-presentation-loading="true" />}>
        <Presentation
          pages={activePages}
          initialPageId={map.selectedId}
          onSelectPage={handleSelectPageQuiet}
          onExit={() => setPresenting(false)}
        />
      </Suspense>
    );
  }

  return (
    <div className="app">
      <TopBar
        input={input}
        onInputChange={(value) => {
          setInput(value);
          if (inputError) setInputError(null);
        }}
        onSubmit={() => {
          void handleMap();
        }}
        inputError={inputError}
        mappingRoot={activeFetches.some((fetch) => fetch.root)}
        playing={playing}
        canCrawl={canCrawl}
        onToggleCrawl={handleToggleCrawl}
        speed={speed}
        onSpeedChange={setSpeed}
        pageTarget={pageTarget}
        onPageTargetChange={handlePageTargetChange}
        onUnlimitedChange={handleUnlimitedChange}
        canLoadMore={canLoadMore}
        onLoadMore={handleLoadMore}
        sitemapRunning={sitemapRunning}
        canSitemap={canSitemap}
        onToggleSitemap={handleToggleSitemap}
        hasMap={map.pages.length > 0}
        onHome={handleGoHome}
        scopeLabel={siteScopeLabel(activeSite)}
        showAllArrows={showAllArrows}
        onToggleShowAllArrows={toggleShowAllArrows}
        pagesMapped={pagesMapped}
        overviewAvailable={map.pages.length > 6 && !playing && !sitemapRunning}
        overviewOpen={overview}
        overviewOffered={overviewOffer}
        onOpenOverview={() => handleSetOverview(true)}
        searchQuery={searchQuery}
        searchOpen={searchOpen}
        searchInputRef={desktopSearchRef}
        onSearchOpen={openSearch}
        onSearchChange={handleSearchQueryChange}
        onSearchKeyDown={handleSearchKeyDown}
        crawlHint={crawlHint}
        sitemapHint={sitemapHint}
        loadMoreHint={loadMoreHint}
      />

      {map.pages.length > 0 || exclusions.length > 0 || listSavedScrapes().length > 0 ? (
        <MapBar
          sites={mapSites}
          totalPages={map.pages.length}
          activeSite={activeSite}
          onSiteChange={handleSiteChange}
          exclusions={exclusions}
          onAddExclusion={handleAddExclusion}
          onRemoveExclusion={handleRemoveExclusion}
          cardDisplay={cardDisplay}
          onCardDisplayChange={handleCardDisplayChange}
          crawlScope={crawlScope}
          onCrawlScopeChange={handleCrawlScopeChange}
          linkHealth={linkHealth}
          retryingPageIds={retryingPageIds}
          retryingFailed={retryingFailed}
          onRetryPage={handleRetryPage}
          onRetryFailed={handleRetryFailed}
          onShowPage={handleSelectSource}
          settings={settings}
          onSettingsChange={handleSettingsChange}
          onUnloadRenders={handleUnloadRenders}
          openToolsNonce={toolsOpenNonce}
          theme={theme}
          themeSettings={customTheme}
          onThemeSettingsChange={handleThemeSettingsChange}
          onBuiltInTheme={handleBuiltInTheme}
          pageTarget={pageTarget}
          defaultScrapeName={defaultScrapeName}
          onSaveScrape={handleSaveScrape}
          onOpenScrape={handleOpenScrape}
          onNotice={showNotice}
          viewMode={viewMode}
          onViewModeChange={handleViewModeChange}
          onStartPresentation={handleStartPresentation}
          presentableSites={presentableSites}
          onDeleteSite={handleDeleteSite}
          onOpenSiteInteract={handleOpenSiteInteract}
        />
      ) : null}

      <div className="workspace">
        {viewMode === 'compact' && activePages.length > 0 ? (
          <Suspense fallback={<div className="compact-view" data-compact-loading="true" />}>
            <CompactView
              pages={activePages}
              selectedId={map.selectedId}
              linksOn={compactLinks}
              onToggleLinks={toggleCompactLinks}
              onSelectPage={handleSelectPage}
              notice={notice}
              onDismissNotice={dismissNotice}
            />
          </Suspense>
        ) : (
          <Canvas
            pages={activePages}
            positions={positions}
            selectedId={map.selectedId}
            expandedIds={expandedIds}
            enlargedIds={enlargedIds}
            showAllArrows={showAllArrows}
            crawling={playing || sitemapRunning}
            fetchingUrls={targets.fetchingUrls}
            overview={overview}
            onSetOverview={handleSetOverview}
            targets={targets}
            focusRequest={focusRequest}
            rootBusyUrl={activeFetches.find((fetch) => fetch.root)?.url ?? null}
            sheetOpen={sheetOpen}
            suspended={Boolean(fullPageView)}
            cardDisplay={cardDisplay}
            crossLinksEnabled={settings.crossLinks}
            crossLinkMode={settings.crossLinkMode}
            fetchExternalEnabled={settings.fetchExternal}
            renderFallback={settings.renderFallback}
            scriptsOff={settings.lightMode || settings.scriptsOff}
            cloudMode={settings.cloudMode}
            unloadNonce={unloadNonce}
            onScriptContent={handleScriptContent}
            fitNonce={fitNonce}
            notice={notice}
            onDismissNotice={dismissNotice}
            onSelectPage={handleSelectPage}
            onSelectPageQuiet={handleSelectPageQuiet}
            onOpenLink={handleOpenLink}
            onToggleExpand={toggleExpanded}
            onToggleEnlarge={toggleEnlarge}
            onAssignNumbersBatch={handleAssignNumbersBatch}
            onOpenInspectorList={handleOpenInspectorList}
            onRetryPage={handleRetryPage}
          />
        )}
        <SidePanel
          page={selectedPage}
          isOpen={sheetOpen}
          sources={crossSources}
          onSelectSource={handleSelectSource}
          nextLink={nextLink}
          nextExternalLink={nextExternal}
          fetchExternal={settings.fetchExternal}
          limitReached={limitReached}
          pageTarget={pageTarget}
          pageCount={activePages.length}
          queueCount={activeQueue.length}
          busy={activeFetches[0] ?? null}
          busyCount={activeFetches.length}
          retrying={
            selectedPage
              ? targets.fetchingUrls.has(canonicalUrlKey(selectedPage.url))
              : false
          }
          onRetryPage={handleRetryPage}
          lastOutcome={lastOutcome}
          crawlNote={crawlNote}
          playing={playing}
          sitemapRunning={sitemapRunning}
          onStopSitemap={stopSitemap}
          onExpand={() => handleExpandNext(selectedPage)}
          onOpenLink={(link) => {
            if (selectedPage) handleOpenLink(selectedPage, link);
          }}
          onOpenTools={openTools}
          onClose={() => setSheetOpen(false)}
          onFindOnCanvas={handleFindOnCanvas}
          fullPage={settings.fullPage}
          scriptsOff={settings.lightMode || settings.scriptsOff}
          onOpenFullPage={(page) => openFullPage(page.url, page.data?.title)}
          onInteract={(page) => openInteract(page.url, page.data?.title)}
          searchHighlight={inspectorHighlight}
        />
        {searchOpen ? (
          <Suspense fallback={null}>
            <SearchPanel
              mode={windowWidth < 900 ? 'sheet' : 'popover'}
              query={searchQuery}
              results={searchResults}
              activeIndex={activeSearchRow}
              onQueryChange={handleSearchQueryChange}
              onKeyDown={handleSearchKeyDown}
              onActiveIndexChange={setSearchActive}
              onSelect={handleSearchSelect}
              onClose={() => closeSearch(true)}
              sheetInputRef={sheetSearchRef}
            />
          </Suspense>
        ) : null}
        {fullPageView ? (
          <Suspense fallback={<div className="full-page-view" data-full-page-loading="true" />}>
            <FullPageViewer
              key={fullPageView.nonce}
              url={fullPageView.url}
              title={fullPageView.title}
              snapshotRender
              onClose={() => setFullPageView(null)}
              onInteract={(url, title) => openInteract(url, title)}
            />
          </Suspense>
        ) : null}
      </div>
    </div>
  );
}
