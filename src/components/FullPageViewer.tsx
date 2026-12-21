import { useCallback, useEffect, useRef, useState } from 'react';
import type { PageData, PageSnapshot, SnapshotErrorCode } from '../../shared/types';
import { chromeUrlParts, formatNumber, hostOf } from '../../shared/url';
import { requestPage } from '../lib/api';
import { getSessionCalls } from '../lib/callCounter';
import { readTime } from '../lib/format';
import { findSavedPageData } from '../lib/savedMap';
import { readSettings, type AppSettings } from '../lib/settings';
import { requestSnapshot } from '../lib/snapshot';
import { Icon, Spinner } from './Icons';
import { SavingCallsSettings } from './SavingCallsSettings';
import { ScrollingPage } from './ScrollingPage';
import { SnapshotScrollView } from './SnapshotScrollView';

interface FullPageViewerProps {
  url: string;
  title?: string;
  note?: string;
  pageMode?: boolean;
  /** Map full-page view: pack the page and run its scripts read-only offline. */
  snapshotRender?: boolean;
  backLabel?: string;
  onClose: () => void;
  onInteract?: (url: string, title?: string) => void;
  /** Interact reader: show the same Settings panel as the Interact bar. */
  settings?: AppSettings;
  onSettingsChange?: (patch: Partial<AppSettings>) => void;
}

const ERROR_HEADINGS: Record<SnapshotErrorCode, string> = {
  invalid_url: 'That web address is not valid',
  robots: 'This page is off limits to automated readers',
  redirects: 'This address redirects too many times',
  blocked: 'This site blocked the reader',
  rate_limited: 'This site is limiting automated readers (HTTP 429)',
  site_error: 'This site returned an error page',
  not_found: 'This page was not found',
  http_error: 'Webmapper could not read this page',
  not_html: 'This address is not a web page',
  too_large: 'This page is too large to render',
  timeout: 'This page took too long',
  network: 'Webmapper could not reach this site',
  worker: "Webmapper's Worker had a problem",
  offline: 'Not saved on this device',
  parse: 'Webmapper could not read this page',
  unpackable: 'Webmapper could not render this page',
};

const ERROR_FALLBACKS: Partial<Record<SnapshotErrorCode, string>> = {
  rate_limited:
    'This site is limiting automated readers right now (HTTP 429). Webmapper stopped instead of retrying. Try again later or open the live page.',
  blocked:
    "This site refused Webmapper's reader or showed a browser check. Webmapper does not try to get around bot checks. Open the live page in your browser instead.",
  site_error:
    "This site returned its own error or maintenance page instead of the page. Webmapper stopped instead of showing it. Try again later or open the live page.",
  robots:
    "This site's robots.txt file asks automated tools not to read this page. Webmapper respects that rule and did not fetch the page. You can open the live page in your browser.",
  unpackable:
    'Webmapper could not build an offline view for this page. Try again or open the live page in a new tab.',
  too_large: 'This page is too big for Webmapper to render. Open the live page in a new tab instead.',
  timeout: 'This page took too long to pack. Try again or open the live page in a new tab.',
  network: 'Webmapper could not reach this site. Check your connection and try again.',
  worker:
    'The Webmapper Worker had a problem with this page. This is not the site. Try again in a moment or open the live page.',
  offline:
    'Offline is on. This page is not saved in this browser. Turn Offline off in Settings to load it.',
};

function pathLabel(url: string): string {
  const parts = chromeUrlParts(url);
  return `${parts.host}${parts.path || '/'}`;
}

function headingForError(code: SnapshotErrorCode | null, message?: string): string {
  if (!code) return 'Webmapper could not read this page';
  if (code === 'robots' && /not available right now/i.test(message ?? '')) {
    return "This site's robots.txt is unavailable right now";
  }
  return ERROR_HEADINGS[code] ?? 'Webmapper could not read this page';
}

/** Only show a short plain Webmapper message, never raw HTML or site error text. */
function cleanErrorMessage(code: SnapshotErrorCode | null, message: string | undefined): string {
  const fallback =
    (code && ERROR_FALLBACKS[code]) ||
    'Webmapper could not read this page right now. Try again or open the live page.';
  if (typeof message !== 'string') return fallback;
  const text = message.trim();
  if (!text || text.length > 360 || /[<>]/.test(text) || /[\r\n]/.test(text)) return fallback;
  return text;
}

export function FullPageViewer({
  url,
  title: initialTitle,
  note,
  pageMode = false,
  snapshotRender = false,
  backLabel = 'Back to map',
  onClose,
  onInteract,
  settings,
  onSettingsChange,
}: FullPageViewerProps) {
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsLinkRef = useRef<HTMLButtonElement>(null);
  const settingsCloseRef = useRef<HTMLButtonElement>(null);
  const [data, setData] = useState<PageData | null>(null);
  const [snapshot, setSnapshot] = useState<PageSnapshot | null>(null);
  const [error, setError] = useState('');
  const [errorHeading, setErrorHeading] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<SnapshotErrorCode | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const [callsUsed, setCallsUsed] = useState<number | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [atBottom, setAtBottom] = useState(false);
  const [canScroll, setCanScroll] = useState(false);
  const [contentHeight, setContentHeight] = useState(640);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const requestSeqRef = useRef(0);
  const activeSettings = readSettings();
  const offlineMode = activeSettings.offline === true;
  // Scripts off and Offline use the reader view, never the script runner.
  const effectiveSnapshot =
    snapshotRender && !activeSettings.lightMode && !activeSettings.scriptsOff && !offlineMode;

  const activeTitle = effectiveSnapshot
    ? status === 'ok' && snapshot
      ? snapshot.title || initialTitle || hostOf(url)
      : initialTitle || hostOf(url)
    : status === 'ok' && data
      ? data.title || initialTitle || hostOf(url)
      : initialTitle || hostOf(url);
  const title = activeTitle;
  const shownUrl = effectiveSnapshot
    ? status === 'ok' && snapshot
      ? snapshot.url
      : url
    : status === 'ok' && data
      ? data.url
      : url;

  useEffect(() => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setStatus('loading');
    setData(null);
    setSnapshot(null);
    setError('');
    setErrorHeading(null);
    setErrorCode(null);
    setFrameReady(false);
    setAtBottom(false);
    setCanScroll(false);
    setCallsUsed(null);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;

    const settings = readSettings();
    const offline = settings.offline === true;
    const useSnapshot = snapshotRender && !settings.lightMode && !settings.scriptsOff && !offline;
    const baseline = getSessionCalls();

    if (offline) {
      // Offline makes zero API calls. Only a page saved in this browser opens.
      const saved = findSavedPageData(url);
      if (saved) {
        setData(saved);
        setStatus('ok');
      } else {
        setErrorCode('offline');
        setError(cleanErrorMessage('offline', ''));
        setStatus('error');
      }
      setCallsUsed(0);
      return;
    }

    if (useSnapshot) {
      void requestSnapshot(url, reloadKey > 0, 'advanced')
        .then((response) => {
          if (requestSeqRef.current !== seq) return;
          setCallsUsed(Math.max(0, getSessionCalls() - baseline));
          if (response.ok) {
            setSnapshot(response.snapshot);
            setStatus('ok');
          } else {
            setErrorCode(response.code);
            setError(cleanErrorMessage(response.code, response.message));
            setStatus('error');
          }
        })
        .catch(() => {
          if (requestSeqRef.current !== seq) return;
          setCallsUsed(Math.max(0, getSessionCalls() - baseline));
          setErrorCode('network');
          setError(cleanErrorMessage('network', ''));
          setStatus('error');
        });
      return;
    }

    void requestPage(url).then((response) => {
      if (requestSeqRef.current !== seq) return;
      setCallsUsed(Math.max(0, getSessionCalls() - baseline));
      if (response.ok) {
        setData(response.page);
        setStatus('ok');
      } else {
        setErrorCode(response.code);
        setError(cleanErrorMessage(response.code, response.message));
        setStatus('error');
      }
    });
  }, [url, reloadKey, snapshotRender]);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);

  const closeSettings = useCallback((returnFocus: boolean) => {
    setSettingsOpen(false);
    if (returnFocus) {
      window.requestAnimationFrame(() => {
        settingsLinkRef.current?.focus({ preventScroll: true });
      });
    }
  }, []);

  const toggleSettings = useCallback(() => {
    setSettingsOpen((open) => !open);
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target && target.closest('[data-interact-settings-wrap]')) return;
      setSettingsOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [settingsOpen]);

  useEffect(() => {
    if (!settingsOpen) return;
    const raf = window.requestAnimationFrame(() => {
      settingsCloseRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [settingsOpen]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (settingsOpen) {
        closeSettings(true);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, settingsOpen, closeSettings]);

  useEffect(() => {
    if (!effectiveSnapshot || status !== 'ok' || !snapshot || frameReady) return;
    const timer = window.setTimeout(() => {
      setErrorCode('unpackable');
      setErrorHeading(null);
      setError('Webmapper packed this page, but its scripts did not draw the offline view in time. Try again or open the live page.');
      setStatus('error');
    }, 20_000);
    return () => window.clearTimeout(timer);
  }, [effectiveSnapshot, status, snapshot, frameReady]);

  const measureScroll = useCallback(() => {
    if (effectiveSnapshot) return;
    const el = bodyRef.current;
    if (!el) return;
    const scrollable = el.scrollHeight > el.clientHeight + 8;
    setCanScroll(scrollable);
    setAtBottom(scrollable && el.scrollTop + el.clientHeight >= el.scrollHeight - 10);
  }, [effectiveSnapshot]);

  useEffect(() => {
    measureScroll();
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measureScroll);
    observer.observe(el);
    return () => observer.disconnect();
  }, [status, contentHeight, measureScroll]);

  const handleFrameError = useCallback(() => {
    setErrorCode('unpackable');
    setErrorHeading(null);
    setError('Webmapper could not start the offline page view. Try again or open the live page.');
    setStatus('error');
  }, []);

  const handleRuntimeError = useCallback((payload: { message?: string; heading?: string }) => {
    const cleanHeading =
      typeof payload.heading === 'string' &&
      payload.heading.trim() &&
      payload.heading.length <= 120 &&
      !/[<>\r\n]/.test(payload.heading)
        ? payload.heading.trim()
        : null;
    setFrameReady(false);
    setErrorCode('unpackable');
    setErrorHeading(cleanHeading);
    setError(cleanErrorMessage('unpackable', payload.message));
    setStatus('error');
  }, []);

  const handleFrameReady = useCallback(() => {
    setFrameReady(true);
  }, []);

  const handleFrameScroll = useCallback((state: { canScroll: boolean; atBottom: boolean }) => {
    setCanScroll(state.canScroll);
    setAtBottom(state.atBottom);
  }, []);

  const cueLabel = !canScroll ? 'Whole page' : atBottom ? 'End of page' : 'Scroll to read';
  const packedView = effectiveSnapshot && status === 'ok' && Boolean(snapshot);

  return (
    <div
      className={`full-page-view${pageMode ? ' is-page' : ''}`}
      data-full-page-view="true"
      data-full-page-status={status}
      data-full-page-render={effectiveSnapshot ? 'snapshot' : 'static'}
      data-full-page-offline={offlineMode ? 'true' : undefined}
      data-full-page-error-code={status === 'error' && errorCode ? errorCode : undefined}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div
        className={`full-page-panel${pageMode ? ' is-page' : ''}`}
        role={pageMode ? undefined : 'dialog'}
        aria-modal={pageMode ? undefined : true}
        aria-label={`Full page: ${title}`}
        data-full-page-panel="true"
      >
        <header className="full-page-head">
          <div className="full-page-titles">
            <span className="eyebrow">
              {effectiveSnapshot ? 'Full page · offline render' : 'Full page · on demand'}
            </span>
            <h2>{title}</h2>
            <span className="full-page-url" title={shownUrl}>
              {pathLabel(shownUrl)}
            </span>
          </div>
          <div className="full-page-actions">
            <span
              className={`full-page-cue${!canScroll ? ' is-whole' : atBottom ? ' is-end' : ''}`}
              data-full-page-cue="true"
            >
              <Icon name="scroll" size={13} />
              <span>{cueLabel}</span>
            </span>
            {onInteract ? (
              <button
                type="button"
                className="full-page-action"
                onClick={() => onInteract(shownUrl, title)}
                data-full-page-interact="true"
                title="Run an offline snapshot of this page in Interact"
              >
                <Icon name="play" size={13} />
                <span>Interact</span>
              </button>
            ) : null}
            <a
              className="full-page-action"
              href={shownUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-full-page-open="true"
            >
              <span>Open page</span>
              <Icon name="external" size={12} />
            </a>
            {settings && onSettingsChange ? (
              <button
                ref={settingsLinkRef}
                type="button"
                className={`interact-icon-btn interact-settings-toggle${settingsOpen ? ' is-active' : ''}`}
                onClick={toggleSettings}
                aria-expanded={settingsOpen}
                aria-controls="interact-reader-settings-panel"
                aria-label="Settings"
                title="Settings: Saving API calls"
                data-interact-settings-toggle="true"
                data-interact-settings-wrap="true"
              >
                <Icon name="sliders" size={15} />
              </button>
            ) : null}
            <button
              ref={closeRef}
              type="button"
              className="full-page-action is-primary"
              onClick={onClose}
              data-full-page-close="true"
              aria-label={
                backLabel === 'Back to start'
                  ? 'Back to the start screen'
                  : 'Close full page and return to map'
              }
              title="Back (Esc)"
            >
              <Icon name="arrowLeft" size={13} />
              <span>{backLabel}</span>
            </button>
          </div>
          {settings && onSettingsChange && settingsOpen ? (
            <div
              id="interact-reader-settings-panel"
              className="map-popover tools-popover interact-settings-popover"
              role="dialog"
              aria-label="Settings"
              data-interact-settings-panel="true"
              data-settings-panel="true"
              data-interact-settings-wrap="true"
            >
              <div className="popover-head">
                <span className="eyebrow">Settings</span>
                <button
                  ref={settingsCloseRef}
                  type="button"
                  className="popover-close"
                  onClick={() => closeSettings(true)}
                  aria-label="Close settings"
                  data-interact-settings-close="true"
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div className="popover-scroll">
                <SavingCallsSettings
                  settings={settings}
                  onSettingsChange={onSettingsChange}
                  showRepackNote
                />
              </div>
            </div>
          ) : null}
        </header>

        <div
          className={`full-page-body${packedView ? ' is-snapshot' : ''}`}
          ref={bodyRef}
          data-full-page-body="true"
          tabIndex={0}
          onScroll={measureScroll}
          aria-label={`Scrollable full page of ${title}`}
        >
          {note ? (
            <div className="full-page-note" role="note" data-full-page-note="true">
              <Icon name="info" size={13} />
              <span>{note}</span>
            </div>
          ) : null}
          {status === 'loading' ? (
            <div className="full-page-state is-loading" role="status" aria-live="polite">
              <Spinner size={22} />
              <h3>
                {effectiveSnapshot ? 'Packing the page to render its scripts' : 'Reading the whole page live'}
              </h3>
              <p>
                {effectiveSnapshot
                  ? `Webmapper packs ${hostOf(url)} and its files, runs its scripts, and shows the page in a read-only frame.`
                  : `Fetching and rendering ${hostOf(url)} in full. Only this page loads; the rest of the map keeps its top previews.`}
              </p>
            </div>
          ) : null}

          {status === 'error' ? (
            <div
              className="full-page-state is-error"
              role="alert"
              data-full-page-error="true"
              data-full-page-error-code={errorCode ?? undefined}
            >
              <span className="full-page-state-icon">
                <Icon name="alert" size={22} />
              </span>
              <span className="eyebrow">Webmapper · Full page</span>
              <h3>{errorHeading ?? headingForError(errorCode, error)}</h3>
              <p>{error}</p>
              {callsUsed !== null ? (
                <p className="full-page-calls" data-full-page-calls="true">
                  This page used {formatNumber(callsUsed)} {callsUsed === 1 ? 'call' : 'calls'}
                  {callsUsed > 0 ? ' before it stopped.' : '.'}
                </p>
              ) : null}
              <div className="full-page-state-actions">
                <button
                  type="button"
                  className="full-page-action is-primary"
                  onClick={() => setReloadKey((key) => key + 1)}
                  data-full-page-retry="true"
                >
                  <Icon name="retry" size={13} />
                  <span>Try again</span>
                </button>
                <a className="full-page-action" href={url} target="_blank" rel="noopener noreferrer">
                  <span>Open page</span>
                  <Icon name="external" size={12} />
                </a>
              </div>
            </div>
          ) : null}

          {packedView && snapshot ? (
            <>
              <div className="full-page-snapshot" data-full-page-snapshot="true">
                <SnapshotScrollView
                  key={`${snapshot.url}:${snapshot.packedAt}:${reloadKey}`}
                  snapshot={snapshot}
                  title={title}
                  frameNonce={reloadKey + 1}
                  onReady={handleFrameReady}
                  onError={handleFrameError}
                  onRuntimeError={handleRuntimeError}
                  onScrollState={handleFrameScroll}
                />
              </div>
              <p className="full-page-foot full-page-foot-snapshot">
                <span className="full-page-live">
                  <span className="full-page-live-dot" aria-hidden="true" />
                  Packed offline at {readTime(snapshot.packedAt)}
                </span>
                <span>Page scripts stay in the offline frame</span>
                <span className="full-page-calls" data-full-page-calls="true">
                  This page used {formatNumber(callsUsed ?? 0)} {callsUsed === 1 ? 'call' : 'calls'}
                </span>
                <button
                  type="button"
                  className="full-page-again"
                  onClick={() => setReloadKey((key) => key + 1)}
                  data-full-page-reload="true"
                >
                  Pack again
                </button>
              </p>
            </>
          ) : null}

          {status === 'ok' && !effectiveSnapshot && data ? (
            <>
              {data.needsScripts ? (
                <div className="full-page-note" role="note">
                  <Icon name="info" size={13} />
                  <span>
                    This page builds its content with scripts. Webmapper shows the page HTML it can
                    read; open the page in a new tab for the script-built version.
                  </span>
                </div>
              ) : null}
              <div className="full-page-sheet" data-full-page-sheet="true">
                {data.renderHtml ? (
                  <ScrollingPage
                    key={`${data.url}:${reloadKey}`}
                    html={data.renderHtml}
                    title={title}
                    onHeightChange={setContentHeight}
                  />
                ) : (
                  <div className="full-page-empty">
                    <h3>{data.title || title}</h3>
                    <p>No rendered layout is available for this page. Open the page to read it.</p>
                  </div>
                )}
              </div>
              <p className="full-page-foot">
                <span className="full-page-live">
                  <span className="full-page-live-dot" aria-hidden="true" />
                  Live read at {readTime(data.fetchedAt)}
                </span>
                <span>
                  {formatNumber(data.links.length)} {data.links.length === 1 ? 'link' : 'links'} on
                  this page
                </span>
                <span className="full-page-calls" data-full-page-calls="true">
                  This page used {formatNumber(callsUsed ?? 0)} {callsUsed === 1 ? 'call' : 'calls'}
                </span>
                <button
                  type="button"
                  className="full-page-again"
                  onClick={() => setReloadKey((key) => key + 1)}
                  data-full-page-reload="true"
                >
                  Read again
                </button>
              </p>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
