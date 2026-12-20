import { useEffect, useRef, useState } from 'react';
import type { PageSnapshot } from '../../shared/types';
import { frameShellUrl, injectCapturedResources, requestFramePack } from '../lib/snapshot';
import { workerFetch } from '../lib/worker';
import {
  fetchLiveMedia,
  relayWebSocketRequest,
  startLiveEventStream,
  stopLiveEventStream,
  type LiveMediaPayload,
} from '../lib/liveMedia';
import type { CapturedResources } from '../lib/snapshot';
import { FULL_PAGE_FRAME_SOURCE, withSnapshotScrollBridge } from '../lib/scrollHtml';
import { Spinner } from './Icons';

interface SnapshotScrollViewProps {
  snapshot: PageSnapshot;
  title: string;
  frameNonce: number;
  onReady?: () => void;
  onError?: () => void;
  onRuntimeError?: (payload: { message?: string; heading?: string }) => void;
  onScrollState?: (state: { canScroll: boolean; atBottom: boolean }) => void;
}

/**
 * Run a packed snapshot in a sandboxed frame with the snapshot CSP, then lock
 * it to Interact's "Just scroll" mode: scripts draw the page, but clicks and
 * other controls do nothing and no live request can leave the frame.
 */
export function SnapshotScrollView({
  snapshot,
  title,
  frameNonce,
  onReady,
  onError,
  onRuntimeError,
  onScrollState,
}: SnapshotScrollViewProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const capturedRef = useRef<CapturedResources>({ assets: {}, scripts: {} });
  const missingQueueRef = useRef<Map<string, string>>(new Map());
  const missingCacheRef = useRef<Map<string, string>>(new Map());
  const missingTriedRef = useRef<Set<string>>(new Set());
  const missingTimerRef = useRef<number | null>(null);
  const readyCallbackRef = useRef(onReady);
  const errorCallbackRef = useRef(onError);
  const runtimeErrorCallbackRef = useRef(onRuntimeError);
  const scrollCallbackRef = useRef(onScrollState);
  const lastBeatRef = useRef(Date.now());
  const readyRef = useRef(false);
  const crashedRef = useRef(false);
  const siteCookiesRef = useRef<Map<string, Map<string, string>>>(new Map());
  readyCallbackRef.current = onReady;
  errorCallbackRef.current = onError;
  runtimeErrorCallbackRef.current = onRuntimeError;
  scrollCallbackRef.current = onScrollState;
  const [ready, setReady] = useState(false);
  const frameBoxRef = useRef<HTMLDivElement>(null);
  const [frameBox, setFrameBox] = useState({ width: 0, height: 0 });

  // Match the window layout width that Interact gives the same page. Map's
  // panel is narrower, so render the frame at window size and scale it to fit.
  useEffect(() => {
    const el = frameBoxRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setFrameBox((prev) =>
        Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const layoutWidth = typeof window === 'undefined' ? 1280 : Math.max(320, window.innerWidth);
  const layoutHeight = typeof window === 'undefined' ? 857 : Math.max(400, window.innerHeight - 43);
  const frameScale =
    frameBox.width > 0 && frameBox.height > 0
      ? Math.min(1, frameBox.width / layoutWidth, frameBox.height / layoutHeight)
      : 1;

  useEffect(() => {
    setReady(false);
    readyRef.current = false;
    crashedRef.current = false;
    lastBeatRef.current = Date.now();
    capturedRef.current = { assets: {}, scripts: {} };
    missingQueueRef.current.clear();
    missingCacheRef.current.clear();
    missingTriedRef.current.clear();
    if (missingTimerRef.current !== null) {
      window.clearTimeout(missingTimerRef.current);
      missingTimerRef.current = null;
    }

    const recordCaptured = (assetUrl: string, kind: string, dataUrl: string) => {
      const current = capturedRef.current;
      current.assets[assetUrl] = dataUrl;
      if (kind === 'js' || kind === 'worker' || /\.m?js(?:[?#]|$)/i.test(assetUrl)) {
        current.scripts[assetUrl] = dataUrl;
      }
      return dataUrl;
    };

    const replyCapture = (payload: Record<string, unknown>) => {
      try {
        frameRef.current?.contentWindow?.postMessage(
          { source: 'webmapper-host', type: 'capture-result', ...payload },
          '*',
        );
      } catch {
        // The runtime keeps waiting until its own timeout.
      }
    };

    const queueMissing = (url: string, kind: string) => {
      if (!url || snapshot.packMode !== 'advanced') return;
      const cachedMissing = missingCacheRef.current.get(url);
      if (cachedMissing) {
        try {
          frameRef.current?.contentWindow?.postMessage(
            { source: 'webmapper-host', type: 'provide-assets', assets: { [url]: cachedMissing } },
            '*',
          );
        } catch {
          // The frame has moved on.
        }
        return;
      }
      if (missingTriedRef.current.has(url)) return;
      const queue = missingQueueRef.current;
      if (queue.size >= 160 || queue.has(url)) return;
      queue.set(url, kind);
      if (missingTimerRef.current !== null) return;
      missingTimerRef.current = window.setTimeout(() => {
        missingTimerRef.current = null;
        const entries = [...queue.entries()];
        queue.clear();
        void (async () => {
          for (let index = 0; index < entries.length; index += 4) {
            const batch = entries.slice(index, index + 4);
            try {
              const response = await workerFetch('/api/fetch-assets', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                cache: 'no-store',
                body: JSON.stringify({
                  pageUrl: snapshot.url,
                  items: batch.map(([url, itemKind]) => ({ url, kind: itemKind })),
                }),
              });
              const result = (await response.json()) as {
                ok?: boolean;
                results?: Array<{ url?: string; dataUrl?: string }>;
              };
              const assets: Record<string, string> = {};
              if (result && Array.isArray(result.results)) {
                for (const item of result.results) {
                  if (item && typeof item.url === 'string' && typeof item.dataUrl === 'string') {
                    assets[item.url] = item.dataUrl;
                  }
                }
              }
              for (const [url, itemKind] of batch) {
                missingTriedRef.current.add(url);
                if (assets[url]) {
                  missingCacheRef.current.set(url, assets[url]);
                  recordCaptured(url, itemKind, assets[url]);
                }
              }
              if (Object.keys(assets).length > 0) {
                frameRef.current?.contentWindow?.postMessage(
                  { source: 'webmapper-host', type: 'provide-assets', assets },
                  '*',
                );
              }
            } catch {
              // Missing side assets stay as placeholders; the frame cannot use the live network.
            }
          }
        })();
      }, 80);
    };

    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data) return;
      if (data.source === 'webmapper-snapshot-frame') lastBeatRef.current = Date.now();

      if (data.source === 'webmapper-snapshot-shell' && data.type === 'shell-ready') {
        lastBeatRef.current = Date.now();
        try {
          const html = withSnapshotScrollBridge(
            injectCapturedResources(snapshot.html, capturedRef.current),
          );
          frame.contentWindow?.postMessage({ source: 'webmapper-host', type: 'init', html }, '*');
        } catch {
          errorCallbackRef.current?.();
        }
        return;
      }

      if (data.source === FULL_PAGE_FRAME_SOURCE && data.type === 'metrics') {
        scrollCallbackRef.current?.({
          canScroll: data.canScroll === true,
          atBottom: data.atBottom === true,
        });
        return;
      }

      if (data.source !== 'webmapper-snapshot-frame') return;

      if (data.type === 'ready') {
        readyRef.current = true;
        lastBeatRef.current = Date.now();
        setReady(true);
        readyCallbackRef.current?.();
        try {
          frame.contentWindow?.postMessage(
            { source: 'webmapper-host', type: 'set-mode', mode: 'scroll' },
            '*',
          );
        } catch {
          // The runtime stays non-interactive without pointer locks only if it cannot start.
        }
        return;
      }

      if (data.type === 'shell-error') {
        errorCallbackRef.current?.();
        return;
      }

      if (data.type === 'site-error') {
        runtimeErrorCallbackRef.current?.({
          ...(typeof data.message === 'string' ? { message: data.message } : {}),
          ...(typeof data.heading === 'string' ? { heading: data.heading } : {}),
        });
        return;
      }

      if (data.type === 'frame-request') {
        const id = data.id;
        const frameUrl = typeof data.url === 'string' ? data.url : '';
        const reply = (payload: Record<string, unknown>) => {
          try {
            frame.contentWindow?.postMessage(
              { source: 'webmapper-host', type: 'frame-result', id, ...payload },
              '*',
            );
          } catch {
            // The runtime timeout shows the plain error card.
          }
        };
        if ((typeof id !== 'number' && typeof id !== 'string') || !frameUrl) {
          reply({ ok: false, reason: 'invalid' });
          return;
        }
        void requestFramePack(snapshot.url, frameUrl, snapshot.packMode === 'advanced').then((result) => {
          reply(result.ok ? { ok: true, html: result.html } : { ok: false, reason: result.reason || 'fetch-error' });
        });
        return;
      }

      if (data.type === 'ws-request') {
        const id = typeof data.id === 'number' || typeof data.id === 'string' ? data.id : 0;
        const rawUrl = typeof data.url === 'string' ? data.url : '';
        const reply = (payload: Record<string, unknown>) => {
          try {
            frame.contentWindow?.postMessage(
              { source: 'webmapper-host', type: 'ws-result', id, ...payload },
              '*',
            );
          } catch {
            // The runtime timeout handles a closed frame.
          }
        };
        if (!id || !rawUrl || snapshot.packMode !== 'advanced' || !/^wss?:/i.test(rawUrl)) {
          reply({ ok: false });
          return;
        }
        let origin = '';
        try {
          origin = new URL(snapshot.url).origin;
        } catch {
          // Keep the empty origin.
        }
        const message = typeof data.message === 'string' ? data.message : undefined;
        const messageBase64 = typeof data.messageBase64 === 'string' ? data.messageBase64 : undefined;
        if ((message && message.length > 200_000) || (messageBase64 && messageBase64.length > 1_400_000)) {
          reply({ ok: false });
          return;
        }
        void relayWebSocketRequest(rawUrl, origin, message, messageBase64, data.binary === true).then((result) => {
          reply(result ? { ...result } : { ok: false });
        });
        return;
      }
      if (data.type === 'event-source') {
        const id = typeof data.id === 'number' || typeof data.id === 'string' ? data.id : 0;
        const rawUrl = typeof data.url === 'string' ? data.url : '';
        const reply = (payload: Record<string, unknown>) => {
          try {
            frame.contentWindow?.postMessage(
              { source: 'webmapper-host', id, ...payload },
              '*',
            );
          } catch {
            // The stream helper ignores a closed frame.
          }
        };
        if (!id || !rawUrl || snapshot.packMode !== 'advanced' || !/^https?:/i.test(rawUrl)) {
          reply({ type: 'event-source-error' });
          return;
        }
        startLiveEventStream(String(id), snapshot.url, rawUrl, reply);
        return;
      }
      if (data.type === 'event-source-close') {
        if (data.id !== undefined) stopLiveEventStream(String(data.id));
        return;
      }

      if (data.type === 'live-request') {
        // Scripts that build extra page sections call live API endpoints. Use
        // the same Worker path as Interact so Map shows the same content.
        const id = typeof data.id === 'number' || typeof data.id === 'string' ? data.id : 0;
        const rawUrl = typeof data.url === 'string' ? data.url : '';
        const method = typeof data.method === 'string' ? data.method.toUpperCase() : 'GET';
        const reply = (payload: Record<string, unknown>) => {
          try {
            frameRef.current?.contentWindow?.postMessage(
              { source: 'webmapper-host', type: 'live-result', id, ...payload },
              '*',
            );
          } catch {
            // The runtime request timeout handles a closed frame.
          }
        };
        if (
          !id ||
          !rawUrl ||
          snapshot.packMode !== 'advanced' ||
          !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
        ) {
          reply({ ok: false });
          return;
        }
        const rawHeaders =
          data.headers && typeof data.headers === 'object'
            ? (data.headers as Record<string, unknown>)
            : {};
        const headers: Record<string, string> = {};
        let headerCount = 0;
        for (const [key, value] of Object.entries(rawHeaders)) {
          if (headerCount >= 20) break;
          if (typeof value !== 'string' || key.length > 64 || value.length > 1024) continue;
          headers[key.toLowerCase()] = value;
          headerCount += 1;
        }
        const bodyBase64 = typeof data.bodyBase64 === 'string' ? data.bodyBase64 : undefined;
        if (bodyBase64 && bodyBase64.length > 1_400_000) {
          reply({ ok: false });
          return;
        }
        const pageUrl = snapshot.url;
        let originKey = pageUrl;
        try {
          originKey = new URL(pageUrl).origin;
        } catch {
          // Keep the raw page URL as the isolation key.
        }
        let host = '';
        try {
          host = new URL(rawUrl).hostname.toLowerCase();
        } catch {
          // Keep the empty host.
        }
        const isMediaRequest =
          method === 'GET' && (typeof headers.range === 'string' || /(?:^|\.)googlevideo\.com$/.test(host));
        void (async () => {
          let payload: Record<string, unknown> = { ok: false };
          try {
            const controller = new AbortController();
            const timer = window.setTimeout(() => controller.abort(), 28_000);
            try {
              const jar = siteCookiesRef.current.get(originKey);
              let result: LiveMediaPayload | null = null;
              if (isMediaRequest) {
                result = await fetchLiveMedia(pageUrl, rawUrl, headers, controller.signal);
              } else {
                const requestHeaders: Record<string, string> = { ...headers };
                if (jar && jar.size > 0 && !requestHeaders.cookie) {
                  requestHeaders.cookie = [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
                }
                const response = await workerFetch('/api/live-api', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                  cache: 'no-store',
                  body: JSON.stringify({
                    pageUrl,
                    url: rawUrl,
                    method,
                    headers: requestHeaders,
                    ...(bodyBase64 ? { bodyBase64 } : {}),
                  }),
                  signal: controller.signal,
                });
                result = (await response.json()) as LiveMediaPayload;
              }
              if (result && Array.isArray(result.setCookies)) {
                const nextJar = new Map(jar ?? []);
                for (const rawCookie of result.setCookies) {
                  if (typeof rawCookie !== 'string') continue;
                  const pair = rawCookie.split(';')[0] ?? '';
                  const eq = pair.indexOf('=');
                  if (eq <= 0) continue;
                  const name = pair.slice(0, eq).trim();
                  const value = pair.slice(eq + 1).trim();
                  if (!name || name.length > 120) continue;
                  if (!value || /max-age=0\b|expires=thu, 01 jan 1970/i.test(rawCookie)) nextJar.delete(name);
                  else nextJar.set(name, value.slice(0, 900));
                }
                if (nextJar.size > 0) siteCookiesRef.current.set(originKey, nextJar);
                else siteCookiesRef.current.delete(originKey);
              }
              if (result && result.ok === true) {
                payload = {
                  ok: true,
                  status: Number(result.status) || 200,
                  statusText: typeof result.statusText === 'string' ? result.statusText : '',
                  mime: typeof result.mime === 'string' ? result.mime : 'application/octet-stream',
                  url: typeof result.url === 'string' ? result.url : rawUrl,
                  bodyBase64: typeof result.bodyBase64 === 'string' ? result.bodyBase64 : '',
                  ...(typeof result.contentRange === 'string' ? { contentRange: result.contentRange } : {}),
                  ...(typeof result.acceptRanges === 'string' ? { acceptRanges: result.acceptRanges } : {}),
                  ...(typeof result.contentLength === 'string' ? { contentLength: result.contentLength } : {}),
                  redirected: result.redirected === true,
                  finalMethod: typeof result.finalMethod === 'string' ? result.finalMethod : '',
                };
              }
            } finally {
              window.clearTimeout(timer);
            }
          } catch {
            payload = { ok: false };
          }
          reply(payload);
        })();
        return;
      }

      if (data.type === 'capture-request') {
        const id = typeof data.id === 'number' ? data.id : 0;
        const rawUrl = typeof data.url === 'string' ? data.url : '';
        const kind = typeof data.kind === 'string' ? data.kind : 'data';
        if (!id || !rawUrl || snapshot.packMode !== 'advanced') {
          replyCapture({ id, ok: false });
          return;
        }
        const existing = capturedRef.current.assets[rawUrl];
        if (existing) {
          replyCapture({ id, ok: true, url: rawUrl, kind, dataUrl: existing });
          return;
        }
        void (async () => {
          let dataUrl: string | undefined;
          try {
            const response = await workerFetch('/api/fetch-assets', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              cache: 'no-store',
              body: JSON.stringify({
                pageUrl: snapshot.url,
                items: [{ url: rawUrl, kind: kind === 'worker' ? 'js' : kind }],
              }),
            });
            const result = (await response.json()) as {
              ok?: boolean;
              results?: Array<{ url?: string; dataUrl?: string }>;
            };
            const found =
              result && Array.isArray(result.results) ? result.results[0]?.dataUrl : undefined;
            if (typeof found === 'string' && found.length > 0) {
              dataUrl = recordCaptured(rawUrl, kind, found);
            }
          } catch {
            dataUrl = undefined;
          }
          if (dataUrl) replyCapture({ id, ok: true, url: rawUrl, kind, dataUrl });
          else replyCapture({ id, ok: false });
        })();
        return;
      }

      if (data.type === 'missing-asset') {
        const url = typeof data.url === 'string' ? data.url : '';
        const kind = typeof data.kind === 'string' ? data.kind : 'image';
        if (url) queueMissing(url, kind);
      }
    };

    window.addEventListener('message', onMessage);
    // A crashed renderer stops the frame heartbeat but the parent page stays
    // alive. Show a clean card instead of a dead or blank frame.
    const beatTimer = window.setInterval(() => {
      if (crashedRef.current) return;
      const gap = Date.now() - lastBeatRef.current;
      if (gap < (readyRef.current ? 20_000 : 30_000)) return;
      crashedRef.current = true;
      runtimeErrorCallbackRef.current?.({
        heading: 'This page crashed offline',
        message:
          'The page scripts crashed the offline frame. Webmapper closed it to keep your browser safe. Open the live page instead.',
      });
    }, 500);
    return () => {
      window.removeEventListener('message', onMessage);
      window.clearInterval(beatTimer);
      if (missingTimerRef.current !== null) {
        window.clearTimeout(missingTimerRef.current);
        missingTimerRef.current = null;
      }
      missingQueueRef.current.clear();
    };
  }, [snapshot]);

  return (
    <div
      ref={frameBoxRef}
      className="full-page-snapshot-frame"
      data-full-page-snapshot-frame="true"
      data-full-page-frame-ready={ready ? 'true' : 'false'}
    >
      <iframe
        ref={frameRef}
        className="full-page-snapshot-iframe"
        title={`Full page: ${title}`}
        sandbox="allow-scripts allow-same-origin allow-forms"
        referrerPolicy="no-referrer"
        src={frameShellUrl(snapshot.url, frameNonce)}
        data-full-page-frame="true"
        style={{
          width: layoutWidth,
          height: layoutHeight,
          transform: `scale(${frameScale})`,
          transformOrigin: 'top left',
        }}
      />
      {!ready ? (
        <div className="interact-frame-wait" role="status" aria-live="polite">
          <Spinner size={18} />
          <span>Starting the packed page…</span>
        </div>
      ) : null}
    </div>
  );
}
