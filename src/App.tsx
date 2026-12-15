import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type {
  CrawlSpeed,
  MappedPage,
  PageLink,
  PageResponse,
  QueueItem,
} from '../shared/types';
import { MAX_PAGES, SPEED_MS } from '../shared/types';
import { canonicalUrlKey, normalizeInputUrl } from '../shared/url';
import { Canvas } from './components/Canvas';
import { SidePanel } from './components/SidePanel';
import { TopBar } from './components/TopBar';
import { requestPage } from './lib/api';
import { layoutPages } from './lib/layout';
import {
  EMPTY_MAP,
  findPageByUrl,
  mapReducer,
  nextInternalLink,
  type PageDraft,
  type TargetLookup,
} from './lib/mapState';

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
): { draft: PageDraft; internalQueue: Array<{ url: string; linkId: number }> } {
  const requestedKey = canonicalUrlKey(requestedUrl);
  const now = new Date().toISOString();
  const base = {
    id,
    requestedUrl: requestedKey,
    parentId: parent?.id ?? null,
    parentLinkId: linkId,
    viaExternal,
    fetchedAt: now,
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
      internalQueue: data.links
        .filter((link) => !link.external)
        .map((link) => ({ url: canonicalUrlKey(link.url), linkId: link.id })),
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
}

export default function App() {
  const [map, dispatch] = useReducer(mapReducer, EMPTY_MAP);
  const mapRef = useRef(map);
  useEffect(() => {
    mapRef.current = map;
  }, [map]);

  const [input, setInput] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const playingRef = useRef(playing);
  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

  const [speed, setSpeed] = useState<CrawlSpeed>('normal');
  const [busy, setBusy] = useState<{ url: string; root: boolean } | null>(null);
  const busyRef = useRef(false);
  const runIdRef = useRef(0);
  const limitNotifiedRef = useRef(false);
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [sheetOpen, setSheetOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ pageId: string; nonce: number } | null>(null);
  const focusNonceRef = useRef(0);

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

  const updatePanelHeight = useCallback((id: string, height: number) => {
    setHeights((prev) => {
      const current = prev[id];
      if (current !== undefined && Math.abs(current - height) < 1) return prev;
      return { ...prev, [id]: height };
    });
  }, []);

  const loadPage = useCallback(
    async (
      targetUrl: string,
      parent: MappedPage | null,
      meta: FetchMeta,
      runId: number,
      select: boolean,
    ): Promise<PageDraft | null> => {
      busyRef.current = true;
      setBusy({ url: canonicalUrlKey(targetUrl), root: parent === null });

      let response: PageResponse;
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

      if (runIdRef.current !== runId) return null;

      busyRef.current = false;
      setBusy(null);

      const id = newPageId();
      const { draft, internalQueue } = draftFromResponse(
        response,
        targetUrl,
        id,
        parent,
        meta.linkId,
        meta.viaExternal,
      );

      dispatch({ type: 'pageLoaded', draft, internalQueue, select });
      if (meta.selectSheet !== null) setSheetOpen(meta.selectSheet);
      return draft;
    },
    [],
  );

  // Auto crawl: one page at a time, with the speed setting as the pause between
  // fetches. External links are never added to this queue.
  useEffect(() => {
    if (!playing) return;
    if (busy) return;

    if (map.pages.length >= MAX_PAGES) {
      setPlaying(false);
      if (!limitNotifiedRef.current) {
        limitNotifiedRef.current = true;
        showNotice(`Page limit reached (${MAX_PAGES}). Start a new map to keep exploring.`);
      }
      return;
    }

    if (map.queue.length === 0) {
      setPlaying(false);
      return;
    }

    const runId = runIdRef.current;
    const timer = window.setTimeout(() => {
      if (!playingRef.current || runIdRef.current !== runId || busyRef.current) return;
      const current = mapRef.current;
      if (current.pages.length >= MAX_PAGES) return;
      const item: QueueItem | undefined = current.queue[0];
      if (!item) return;
      const parent = current.pages.find((page) => page.id === item.fromPageId) ?? null;
      void loadPage(item.url, parent, { linkId: item.linkId, viaExternal: false, selectSheet: null }, runId, true);
    }, SPEED_MS[speed]);

    return () => window.clearTimeout(timer);
  }, [playing, busy, map.pages.length, map.queue, speed, loadPage, showNotice]);

  const handleMap = async () => {
    const normalized = normalizeInputUrl(input);
    if (!normalized) {
      setInputError('Enter a valid web address, like example.com or https://example.org/docs.');
      return;
    }

    setInputError(null);
    setNotice(null);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setPlaying(false);
    limitNotifiedRef.current = false;
    runIdRef.current += 1;
    const runId = runIdRef.current;

    busyRef.current = true;
    setBusy({ url: canonicalUrlKey(normalized), root: true });
    dispatch({ type: 'reset' });
    setHeights({});
    setSheetOpen(false);

    const draft = await loadPage(
      normalized,
      null,
      { linkId: null, viaExternal: false, selectSheet: false },
      runId,
      true,
    );
    if (runIdRef.current !== runId || !draft) return;
    if (draft.status === 'ok' && draft.data?.links.some((link) => !link.external)) {
      setPlaying(true);
    }
  };

  const canCrawl = map.pages.length > 0 && map.pages.length < MAX_PAGES && map.queue.length > 0;

  const handleToggleCrawl = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (!canCrawl) return;
    setPlaying(true);
  };

  const focusPage = useCallback((pageId: string) => {
    focusNonceRef.current += 1;
    setFocusRequest({ pageId, nonce: focusNonceRef.current });
  }, []);

  const handleSelectPage = useCallback((id: string) => {
    dispatch({ type: 'select', id });
    setSheetOpen(true);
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

      if (current.pages.length >= MAX_PAGES) {
        showNotice(`Page limit reached (${MAX_PAGES}). Start a new map to keep exploring.`);
        return;
      }
      if (busyRef.current) {
        showNotice('One page at a time. Wait for the current fetch to finish.');
        return;
      }

      setPlaying(false);
      void loadPage(
        link.url,
        source,
        { linkId: link.id, viaExternal: link.external, selectSheet: true },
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
      const next = nextInternalLink(page, current.pages);
      if (!next) {
        showNotice('Every internal link on this page is already mapped.');
        return;
      }
      if (current.pages.length >= MAX_PAGES) {
        showNotice(`Page limit reached (${MAX_PAGES}). Start a new map to keep exploring.`);
        return;
      }
      if (busyRef.current) {
        showNotice('One page at a time. Wait for the current fetch to finish.');
        return;
      }

      setPlaying(false);
      void loadPage(
        next.url,
        page,
        { linkId: next.id, viaExternal: false, selectSheet: true },
        runIdRef.current,
        true,
      );
    },
    [loadPage, showNotice],
  );

  const handleFindOnCanvas = (pageId: string) => {
    dispatch({ type: 'select', id: pageId });
    setSheetOpen(false);
    focusPage(pageId);
  };

  const positions = useMemo(() => layoutPages(map.pages, heights), [map.pages, heights]);

  const targets = useMemo<TargetLookup>(() => {
    const mapped = new Map<string, { pageId: string; status: 'ok' | 'error' }>();
    for (const page of map.pages) {
      for (const alias of page.aliases) {
        mapped.set(alias, { pageId: page.id, status: page.status });
      }
    }
    return {
      mapped,
      queued: new Set(map.queue.map((item) => item.url)),
      fetchingUrl: busy?.url ?? null,
    };
  }, [map.pages, map.queue, busy]);

  const pagesMapped = map.pages.reduce((count, page) => count + (page.status === 'ok' ? 1 : 0), 0);
  const errorCount = map.pages.length - pagesMapped;
  const linksFound = map.pages.reduce((count, page) => count + (page.data?.counts.total ?? 0), 0);
  const selectedPage = map.pages.find((page) => page.id === map.selectedId) ?? null;
  const nextLink = selectedPage ? nextInternalLink(selectedPage, map.pages) : null;
  const limitReached = map.pages.length >= MAX_PAGES;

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
        mappingRoot={Boolean(busy?.root)}
        playing={playing}
        canCrawl={canCrawl}
        onToggleCrawl={handleToggleCrawl}
        speed={speed}
        onSpeedChange={setSpeed}
        pagesMapped={pagesMapped}
        linksFound={linksFound}
        errorCount={errorCount}
      />

      <div className="workspace">
        <Canvas
          pages={map.pages}
          positions={positions}
          selectedId={map.selectedId}
          targets={targets}
          focusRequest={focusRequest}
          rootBusyUrl={busy?.root ? busy.url : null}
          notice={notice}
          onDismissNotice={dismissNotice}
          onSelectPage={handleSelectPage}
          onOpenLink={handleOpenLink}
          onPanelHeight={updatePanelHeight}
        />
        <SidePanel
          page={selectedPage}
          isOpen={sheetOpen}
          nextLink={nextLink}
          limitReached={limitReached}
          busy={busy !== null}
          playing={playing}
          onExpand={() => handleExpandNext(selectedPage)}
          onClose={() => setSheetOpen(false)}
          onFindOnCanvas={handleFindOnCanvas}
        />
      </div>
    </div>
  );
}
