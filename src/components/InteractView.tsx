import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { PackMode, PackProgress, PackStage, PageSnapshot, SnapshotErrorCode } from '../../shared/types';
import { isOptionalLazyScript } from '../../shared/capture-policy';
import { formatNumber, hostOf, normalizeInputUrl } from '../../shared/url';
import { frameShellUrl, injectCapturedResources, requestFramePack, requestSnapshot } from '../lib/snapshot';
import { getSessionCalls, useCallCounts } from '../lib/callCounter';
import { hostnameOf, isScriptAsset, readSettings, type AppSettings } from '../lib/settings';
import { workerFetch } from '../lib/worker';
import {
  fetchLiveMedia,
  relayWebSocketRequest,
  startLiveEventStream,
  stopLiveEventStream,
  type LiveMediaPayload,
} from '../lib/liveMedia';
import type { CapturedResources } from '../lib/snapshot';
import { FullPageViewer } from './FullPageViewer';
import { Icon, Spinner } from './Icons';
import { SavingCallsSettings } from './SavingCallsSettings';

interface InteractViewProps {
  url: string | null;
  title?: string;
  backLabel?: string;
  onClose: () => void;
  settings: AppSettings;
  onSettingsChange: (patch: Partial<AppSettings>) => void;
}

type InteractPhase = 'idle' | 'packing' | 'player' | 'reader' | 'error';
type InteractMode = 'interactive' | 'scroll';

const PLAYER_START_TIMEOUT_MS = 15_000;
const MAX_OUTBOUND_LINKS = 2000;

const FRAME_REFUSING_HOSTS = [
  'github.com',
  'accounts.google.com',
  'accounts.youtube.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'auth0.com',
  'okta.com',
  'clerk.com',
  'challenges.cloudflare.com',
  'paypal.com',
  'stripe.com',
  'discord.com',
  'slack.com',
  'linkedin.com',
];

function refusesFraming(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return FRAME_REFUSING_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

interface LivePaneState {
  url: string;
  sourceUrl: string;
  opened: boolean;
  needsReload?: boolean;
}

interface BlockedAttempt {
  url: string;
  method: string;
  transport: string;
}

interface InteractPackError {
  code: SnapshotErrorCode;
  message: string;
  url: string;
  heading?: string;
  runtime?: boolean;
}

interface NavEntry {
  id: number;
  url: string;
  title: string;
  snapshot?: PageSnapshot;
}

interface OutboundLink {
  url: string;
  text: string;
}

interface PackProgressState {
  steps: Partial<Record<PackStage, { done?: number; total?: number }>>;
  active: PackStage | null;
}

interface LoadingStep {
  stage: PackStage;
  state: 'active' | 'done' | 'pending';
  label: string;
  display: string;
  count?: string;
  done?: number;
  total?: number;
}

const STAGE_ORDER: PackStage[] = ['page', 'styles', 'scripts', 'data', 'assets', 'starting'];
// Stage weights only scale the bar; counts and labels come from the packer.
const STAGE_WEIGHTS: Record<PackStage, number> = {
  page: 12,
  styles: 10,
  scripts: 28,
  data: 15,
  assets: 35,
  starting: 0,
};

function progressStageLabel(stage: PackStage, mode: PackMode): string {
  switch (stage) {
    case 'page':
      return 'Packing page';
    case 'styles':
      return 'Stylesheets';
    case 'scripts':
      return 'Scripts';
    case 'data':
      return 'Page data';
    case 'assets':
      return mode === 'advanced' ? 'Downloading game files' : 'Assets';
    case 'starting':
      return 'Starting page';
  }
}

function advancePackProgress(previous: PackProgressState, next: PackProgress): PackProgressState {
  const old = previous.steps[next.stage];
  const step = {
    ...(next.done !== undefined ? { done: next.done } : old?.done !== undefined ? { done: old.done } : {}),
    ...(next.total !== undefined ? { total: next.total } : old?.total !== undefined ? { total: old.total } : {}),
  };
  const steps = { ...previous.steps, [next.stage]: step };
  let active: PackStage | null = null;
  let latest: PackStage | null = null;
  for (const stage of STAGE_ORDER) {
    const current = steps[stage];
    if (!current) continue;
    latest = stage;
    if (
      active === null &&
      typeof current.total === 'number' &&
      current.total > 0 &&
      (current.done ?? 0) < current.total
    ) {
      active = stage;
    }
  }
  return { steps, active: active ?? latest };
}

function buildLoadingSteps(progress: PackProgressState, mode: PackMode): LoadingStep[] {
  const activeIndex = progress.active ? STAGE_ORDER.indexOf(progress.active) : -1;
  const steps: LoadingStep[] = [];
  for (const stage of STAGE_ORDER) {
    const step = progress.steps[stage];
    if (!step) continue;
    const index = STAGE_ORDER.indexOf(stage);
    const incomplete = typeof step.total === 'number' && step.total > 0 && (step.done ?? 0) < step.total;
    const state =
      stage === progress.active && index === activeIndex
        ? 'active'
        : incomplete || index > activeIndex
          ? 'pending'
          : 'done';
    const label = progressStageLabel(stage, mode);
    const total = typeof step.total === 'number' && step.total > 0 ? step.total : undefined;
    const done = total !== undefined ? Math.max(0, Math.min(step.done ?? 0, total)) : undefined;
    const count = total !== undefined && done !== undefined ? `${formatNumber(done)}/${formatNumber(total)}` : undefined;
    steps.push({
      stage,
      state,
      label,
      display: count ? `${label} ${count}` : label,
      ...(count !== undefined ? { count } : {}),
      ...(done !== undefined ? { done } : {}),
      ...(total !== undefined ? { total } : {}),
    });
  }
  return steps;
}

function loadingPercent(progress: PackProgressState): number {
  if (!progress.active) return 0;
  const activeIndex = STAGE_ORDER.indexOf(progress.active);
  let value = 0;
  for (const stage of STAGE_ORDER) {
    const index = STAGE_ORDER.indexOf(stage);
    const weight = STAGE_WEIGHTS[stage];
    const step = progress.steps[stage];
    if (step && step.total && step.total > 0) {
      value += weight * Math.min(1, Math.max(0, (step.done ?? 0) / step.total));
    } else if (index < activeIndex) {
      value += weight;
    }
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

const LOADING_UI_DELAY_MS = 300;
const MISSING_ASSET_MAX_DELAY_MS = 120;
const MISSING_ASSET_WINDOW_MS = 500;

function InteractLoadingScreen({
  packMode,
  starting,
  steps,
  percent,
  calls,
  url,
  onUseReader,
}: {
  packMode: PackMode;
  starting: boolean;
  steps: LoadingStep[];
  percent: number;
  calls: number;
  url: string;
  onUseReader: () => void;
}) {
  const active = steps.find((step) => step.state === 'active');
  const heading = starting
    ? 'Starting the packed page'
    : packMode === 'advanced'
      ? 'Packing the App Pack'
      : 'Packing an offline snapshot';
  const lead = starting
    ? 'The offline player is opening your packed copy with live network access blocked.'
    : packMode === 'advanced'
      ? 'Webmapper is packing the page and its app files: scripts, code chunks, JSON, sounds, workers, WASM, fonts and images. Missing runtime files are captured while the app runs.'
      : 'Webmapper is downloading the HTML, stylesheets, scripts, images, fonts and runtime data this page needs. The player runs that copy with live network access blocked.';
  return (
    <div
      className={`interact-loading${starting ? ' interact-loading-overlay' : ''}`}
      role="status"
      aria-live="polite"
      data-interact-loading="true"
      data-interact-loading-stage={starting ? 'starting' : 'packing'}
      data-interact-progress-percent={percent}
    >
      <div className="interact-loading-inner">
        <Spinner size={22} />
        <h3>{heading}</h3>
        <p>{lead}</p>
        <p className="interact-loading-url">{pathLabel(url)}</p>
        <div className="interact-progress" data-interact-progress="true">
          <div className="interact-progress-head">
            <span className="interact-progress-label" data-interact-progress-label="true">
              {active
                ? `${active.display}, ${formatNumber(calls)} ${calls === 1 ? 'call' : 'calls'}`
                : `${starting ? 'Starting page' : 'Packing page'}, ${formatNumber(calls)} ${calls === 1 ? 'call' : 'calls'}`}
            </span>
            <span className="interact-progress-value" data-interact-progress-value="true">{percent}%</span>
          </div>
          <div
            className="interact-progress-track"
            role="progressbar"
            aria-label="Interact loading progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            data-interact-progress-bar="true"
          >
            <span className="interact-progress-fill" style={{ width: `${percent}%` }} />
          </div>
        </div>
        {steps.length > 0 ? (
          <ol className="interact-steps" aria-label="Loading steps" data-interact-steps="true">
            {steps.map((step) => (
              <li
                key={step.stage}
                className={`interact-step is-${step.state}`}
                data-interact-step={step.stage}
                data-step-state={step.state}
                data-step-done={step.done}
                data-step-total={step.total}
              >
                <span className="interact-step-mark" aria-hidden="true">
                  {step.state === 'done' ? (
                    <Icon name="check" size={11} />
                  ) : step.state === 'active' ? (
                    <Spinner size={11} />
                  ) : (
                    <span className="interact-step-dot" />
                  )}
                </span>
                <span className="interact-step-label">{step.label}</span>
                {step.count ? <span className="interact-step-count">{step.count}</span> : null}
              </li>
            ))}
          </ol>
        ) : null}
        <div className="full-page-state-actions">
          <button
            type="button"
            className="full-page-action"
            onClick={onUseReader}
            data-interact-loading-reader="true"
          >
            <Icon name="scroll" size={13} />
            <span>Use static reader instead</span>
          </button>
          <a
            className="full-page-action"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            data-interact-loading-live="true"
          >
            <span>Open live page</span>
            <Icon name="external" size={12} />
          </a>
        </div>
      </div>
    </div>
  );
}

function errorHeading(code: SnapshotErrorCode): string {
  switch (code) {
    case 'blocked':
      return 'This site blocked the reader';
    case 'rate_limited':
      return 'This site is limiting automated readers (HTTP 429)';
    case 'site_error':
      return 'This site returned an error page';
    case 'robots':
      return 'This page is off limits to automated readers';
    case 'timeout':
      return 'This page took too long';
    case 'network':
      return 'Webmapper could not reach this site';
    case 'worker':
      return "Webmapper's Worker had a problem";
    case 'not_found':
      return 'This page was not found';
    case 'not_html':
      return 'This address is not a web page';
    case 'too_large':
      return 'This page is too large to pack';
    case 'invalid_url':
      return 'That web address is not valid';
    case 'redirects':
      return 'This address redirects too many times';
    case 'offline':
      return 'Not saved on this device';
    case 'parse':
    case 'http_error':
    case 'unpackable':
    default:
      return 'Webmapper could not pack this page';
  }
}

function canUseReaderAfterError(code: SnapshotErrorCode): boolean {
  return (
    code === 'unpackable' ||
    code === 'too_large' ||
    code === 'timeout' ||
    code === 'network' ||
    code === 'worker' ||
    code === 'parse'
  );
}

function pathLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname.replace(/^www\./, '')}${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function blockedAttemptFromMessage(raw: unknown): BlockedAttempt | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const rawUrl = typeof data.url === 'string' ? data.url.trim() : '';
  if (!rawUrl) return null;
  let url = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') url = rawUrl.slice(0, 240);
    else url = `${parsed.origin}${parsed.pathname}${parsed.search}`.slice(0, 300);
  } catch {
    url = rawUrl.slice(0, 240);
  }
  const method =
    typeof data.method === 'string' && /^[A-Za-z]{3,7}$/.test(data.method)
      ? data.method.toUpperCase()
      : 'GET';
  const rawTransport = typeof data.transport === 'string' ? data.transport : '';
  const transport = ['fetch', 'xhr', 'beacon', 'popup', 'link', 'websocket', 'frame'].includes(
    rawTransport,
  )
    ? rawTransport
    : 'fetch';
  return { url, method, transport };
}

function linkLabelFromAnchor(anchor: Element, fallback: string): string {
  const aria = anchor.getAttribute('aria-label') || anchor.getAttribute('title') || '';
  const text = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
  const image = anchor.querySelector('img[alt]')?.getAttribute('alt') || '';
  const label = (aria || text || image || '').replace(/\s+/g, ' ').trim();
  return (label || fallback).slice(0, 160);
}

function linksFromSnapshot(snapshot: PageSnapshot): OutboundLink[] {
  const out: OutboundLink[] = [];
  if (!snapshot.html) return out;
  try {
    const doc = new DOMParser().parseFromString(snapshot.html, 'text/html');
    const here = snapshot.url.split('#')[0];
    const seen = new Set<string>();
    for (const anchor of Array.from(doc.querySelectorAll('a[href]'))) {
      const raw = anchor.getAttribute('href') || '';
      if (!raw || raw.startsWith('#') || /^(?:javascript|mailto|tel):/i.test(raw)) continue;
      let resolved = '';
      try {
        const parsed = new URL(raw, snapshot.url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        parsed.hash = '';
        resolved = parsed.href;
      } catch {
        continue;
      }
      if (!resolved || resolved === here || seen.has(resolved)) continue;
      seen.add(resolved);
      out.push({ url: resolved, text: linkLabelFromAnchor(anchor, pathLabel(resolved)) });
      if (out.length >= MAX_OUTBOUND_LINKS) break;
    }
  } catch {
    // A malformed snapshot still leaves the sidebar empty instead of breaking the player.
  }
  return out;
}

function linksFromRuntime(raw: unknown): OutboundLink[] {
  if (!Array.isArray(raw)) return [];
  const out: OutboundLink[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const rawUrl = typeof record.url === 'string' ? record.url.trim() : '';
    if (!rawUrl) continue;
    let url = '';
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      parsed.hash = '';
      url = parsed.href;
    } catch {
      continue;
    }
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    out.push({ url, text: (text || pathLabel(url)).slice(0, 160) });
    if (out.length >= MAX_OUTBOUND_LINKS) break;
  }
  return out;
}

export function InteractView({
  url,
  title: initialTitle,
  backLabel = 'Back to map',
  onClose,
  settings,
  onSettingsChange,
}: InteractViewProps) {
  const initialEntryRef = useRef<NavEntry | null>(
    url ? { id: 1, url, title: initialTitle ?? '' } : null,
  );
  const nextEntryIdRef = useRef(initialEntryRef.current ? 2 : 1);
  const [entries, setEntries] = useState<NavEntry[]>(() =>
    initialEntryRef.current ? [initialEntryRef.current] : [],
  );
  const [historyIndex, setHistoryIndex] = useState(0);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const indexRef = useRef(historyIndex);
  indexRef.current = historyIndex;
  const currentIdRef = useRef<number | null>(initialEntryRef.current?.id ?? null);

  const [draft, setDraft] = useState(url ?? '');
  const [startError, setStartError] = useState<string | null>(null);
  const [packMode, setPackMode] = useState<PackMode>('advanced');
  const packModeRef = useRef<PackMode>(packMode);
  packModeRef.current = packMode;
  const [phase, setPhase] = useState<InteractPhase>(() => (url ? 'packing' : 'idle'));
  const [snapshot, setSnapshot] = useState<PageSnapshot | null>(null);
  const snapshotRef = useRef<PageSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const [capturedCount, setCapturedCount] = useState(0);
  const capturedMapRef = useRef<Map<string, CapturedResources>>(new Map());
  const captureInflightRef = useRef<Map<string, Promise<string | null>>>(new Map());
  const captureQueueRef = useRef<
    Map<string, { pageUrl: string; assetUrl: string; kind: string; key: string; resolve: (value: string | null) => void }>
  >(new Map());
  const captureTimerRef = useRef<number | null>(null);
  const captureFirstQueuedAtRef = useRef<number | null>(null);
  const [packError, setPackError] = useState<InteractPackError | null>(null);
  const [progress, setProgress] = useState<PackProgressState>({ steps: {}, active: null });
  const callState = useCallCounts();
  const loadBaselineRef = useRef(getSessionCalls());
  const pageCalls = Math.max(0, callState.sessionCalls - loadBaselineRef.current);
  const [readerNote, setReaderNote] = useState('');
  const [frameNonce, setFrameNonce] = useState(0);
  const [frameReady, setFrameReady] = useState(false);
  const [showLoadingUi, setShowLoadingUi] = useState(false);
  const loadingUiTimerRef = useRef<number | null>(null);
  const loadingUiShownRef = useRef(false);
  const percentFloorRef = useRef(0);
  const [blocked, setBlocked] = useState<BlockedAttempt[]>([]);
  const [actionNotice, setActionNotice] = useState('');
  const [helpOpen, setHelpOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsLinkRef = useRef<HTMLButtonElement>(null);
  const settingsCloseRef = useRef<HTMLButtonElement>(null);
  const [livePane, setLivePane] = useState<LivePaneState | null>(null);
  const [mode, setMode] = useState<InteractMode>('interactive');
  const [linksOpen, setLinksOpen] = useState(false);
  const [links, setLinks] = useState<OutboundLink[]>([]);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const requestSeqRef = useRef(0);
  const missingQueueRef = useRef<Map<string, string>>(new Map());
  const missingCacheRef = useRef<Map<string, string>>(new Map());
  const missingTriedRef = useRef<Set<string>>(new Set());
  const missingTimerRef = useRef<number | null>(null);
  const missingFirstQueuedAtRef = useRef<number | null>(null);
  const siteCookiesRef = useRef<Map<string, Map<string, string>>>(new Map());
  const wsFailuresRef = useRef<Map<string, { count: number; at: number }>>(new Map());
  const mediaForbiddenRef = useRef<Map<string, number>>(new Map());
  const lastBeatRef = useRef(Date.now());
  const frameReadyRef = useRef(false);
  frameReadyRef.current = frameReady;

  useEffect(
    () => () => {
      if (loadingUiTimerRef.current !== null) {
        window.clearTimeout(loadingUiTimerRef.current);
        loadingUiTimerRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    if (!actionNotice) return;
    const timer = window.setTimeout(() => setActionNotice(''), 9000);
    return () => window.clearTimeout(timer);
  }, [actionNotice]);

  useEffect(() => {
    if (!helpOpen) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target && target.closest('[data-interact-help-wrap]')) return;
      setHelpOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [helpOpen]);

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

  const currentEntry = entries[historyIndex] ?? null;
  const currentEntryRef = useRef<NavEntry | null>(currentEntry);
  currentEntryRef.current = currentEntry;

  const shownUrl =
    snapshot?.url ||
    currentEntry?.snapshot?.url ||
    (phase === 'error' && packError ? packError.url : currentEntry?.url || '');
  const [addressDraft, setAddressDraft] = useState(shownUrl);
  const [addressError, setAddressError] = useState<string | null>(null);

  useEffect(() => {
    setAddressDraft(shownUrl);
    setAddressError(null);
  }, [shownUrl]);

  const writeBrowserState = useCallback(
    (entry: NavEntry | null, depth: number, kind: 'push' | 'replace') => {
      try {
        const raw = window.history.state;
        const current =
          raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        const next: Record<string, unknown> = {
          ...current,
          webmapperView: 'interact',
          webmapperInteractDepth: depth,
        };
        if (entry) {
          next.webmapperInteractEntryId = entry.id;
          next.webmapperInteractUrl = entry.snapshot?.url || entry.url;
          next.webmapperInteractTitle = entry.snapshot?.title || entry.title || '';
        } else {
          delete next.webmapperInteractEntryId;
          delete next.webmapperInteractUrl;
          delete next.webmapperInteractTitle;
        }
        if (kind === 'push') window.history.pushState(next, '', window.location.href);
        else window.history.replaceState(next, '', window.location.href);
      } catch {
        // History can be restricted in some contexts; browsing still works in the page.
      }
    },
    [],
  );

  const scheduleLoadingUi = useCallback(() => {
    if (loadingUiTimerRef.current !== null) {
      window.clearTimeout(loadingUiTimerRef.current);
      loadingUiTimerRef.current = null;
    }
    loadingUiShownRef.current = false;
    loadingUiTimerRef.current = window.setTimeout(() => {
      loadingUiTimerRef.current = null;
      loadingUiShownRef.current = true;
      setShowLoadingUi(true);
    }, LOADING_UI_DELAY_MS);
  }, []);

  const loadEntry = useCallback((entry: NavEntry, force: boolean, modeOverride?: PackMode) => {
    const seq = ++requestSeqRef.current;
    const mode = modeOverride ?? packModeRef.current;
    loadBaselineRef.current = getSessionCalls();
    const loadSettings = readSettings();
    setReaderNote('');
    setPackError(null);
    setLivePane(null);
    setHelpOpen(false);
    setBlocked([]);
    setLinks([]);
    setFrameReady(false);
    percentFloorRef.current = 0;
    setShowLoadingUi(false);
    scheduleLoadingUi();
    if (force) capturedMapRef.current.delete(entry.url);

    // Offline and Scripts off skip the script packer and use the reader view.
    if (loadSettings.offline) {
      setProgress({ steps: { page: {} }, active: 'page' });
      setSnapshot(null);
      setCapturedCount(0);
      setReaderNote('Offline is on. Only pages saved in this browser open.');
      setPhase('reader');
      return;
    }
    if (loadSettings.lightMode || loadSettings.scriptsOff) {
      setProgress({ steps: { page: {} }, active: 'page' });
      setSnapshot(null);
      setCapturedCount(0);
      setReaderNote('Scripts are off. Showing the reader view from the page HTML and its own styles.');
      setPhase('reader');
      return;
    }

    let cookies = '';
    try {
      const jar = siteCookiesRef.current.get(new URL(entry.url).origin);
      if (jar && jar.size > 0) cookies = [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
    } catch {
      // Keep no cookies for an invalid address.
    }
    const cached = !cookies && entry.snapshot && (entry.snapshot.packMode ?? 'standard') === mode ? entry.snapshot : null;
    if (!force && cached) {
      const restored = cached;
      setProgress({ steps: { starting: {} }, active: 'starting' });
      setSnapshot(restored);
      setLinks(linksFromSnapshot(restored));
      setCapturedCount(Object.keys(capturedMapRef.current.get(restored.url)?.assets ?? {}).length);
      setFrameNonce((nonce) => nonce + 1);
      setPhase('player');
      return;
    }

    setPhase('packing');
    setProgress({ steps: { page: {} }, active: 'page' });
    setSnapshot(null);
    setCapturedCount(0);
    setLinks([]);
    void requestSnapshot(
      entry.url,
      force,
      mode,
      (update) => {
        if (requestSeqRef.current !== seq) return;
        setProgress((previous) => advancePackProgress(previous, update));
      },
      cookies,
    )
      .then((response) => {
        if (requestSeqRef.current !== seq) return;
        if (response.ok) {
          const nextSnapshot = response.snapshot;
          if (!loadingUiShownRef.current) scheduleLoadingUi();
          setProgress((previous) => advancePackProgress(previous, { stage: 'starting' }));
          if (force) capturedMapRef.current.delete(nextSnapshot.url);
          setCapturedCount(Object.keys(capturedMapRef.current.get(nextSnapshot.url)?.assets ?? {}).length);
          setSnapshot(nextSnapshot);
          setLinks(linksFromSnapshot(nextSnapshot));
          setFrameNonce((nonce) => nonce + 1);
          setFrameReady(false);
          setPhase('player');
          setEntries((previous) =>
            previous.map((item) =>
              item.id === entry.id
                ? {
                    ...item,
                    snapshot: nextSnapshot,
                    title: nextSnapshot.title || item.title,
                  }
                : item,
            ),
          );
          try {
            const raw = window.history.state;
            const state = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
            if (state?.webmapperView === 'interact' && state.webmapperInteractEntryId === entry.id) {
              window.history.replaceState(
                {
                  ...state,
                  webmapperInteractUrl: nextSnapshot.url || entry.url,
                  webmapperInteractTitle: nextSnapshot.title || entry.title || '',
                },
                '',
                window.location.href,
              );
            }
          } catch {
            // Address text in the header still shows the loaded URL.
          }
        } else {
          setLinks([]);
          setLinksOpen(false);
          setPackError({
            code: response.code,
            message: response.message,
            url: response.url || entry.url,
          });
          setPhase('error');
        }
      })
      .catch(() => {
        if (requestSeqRef.current !== seq) return;
        setLinks([]);
        setLinksOpen(false);
        setPackError({
          code: 'network',
          message: 'Webmapper could not reach its snapshot packer. Check your connection and try again.',
          url: entry.url,
        });
        setPhase('error');
      });
  }, [scheduleLoadingUi]);

  const openExternalTarget = useCallback((target: string, _title?: string) => {
    const sourceUrl = snapshotRef.current?.url || currentEntryRef.current?.url || '';
    let opened = false;
    try {
      const win = window.open(target, '_blank');
      if (win) {
        opened = true;
        try {
          win.opener = null;
        } catch {
          // The new tab is still top-level.
        }
      }
    } catch {
      opened = false;
    }
    setLivePane({ url: target, sourceUrl, opened });
    // The live pane carries the message; no toast over its Back button on small screens.
    setActionNotice('');
  }, []);

  const moveLivePaneBack = useCallback(() => {
    const pane = livePane;
    setLivePane(null);
    setActionNotice('');
    if (pane?.needsReload) {
      const entry = currentEntryRef.current;
      if (entry) loadEntry(entry, false);
    }
  }, [livePane, loadEntry]);

  const navigate = useCallback(
    (rawUrl: string, title?: string, options?: { replace?: boolean; reload?: boolean }) => {
      const normalized = normalizeInputUrl(rawUrl);
      if (!normalized) return;
      const list = entriesRef.current;
      const currentIndex = indexRef.current;
      const active = list[currentIndex];
      if (active && active.url === normalized && !options?.replace) {
        if (options?.reload) loadEntry(active, true);
        return;
      }
      const entry: NavEntry = {
        id: nextEntryIdRef.current++,
        url: normalized,
        title: title || '',
      };
      let nextEntries: NavEntry[];
      let nextIndex: number;
      if (options?.replace || list.length === 0) {
        nextEntries = [entry];
        nextIndex = 0;
        writeBrowserState(entry, 0, 'replace');
      } else {
        nextEntries = [...list.slice(0, currentIndex + 1), entry];
        nextIndex = nextEntries.length - 1;
        writeBrowserState(entry, nextIndex, 'push');
      }
      entriesRef.current = nextEntries;
      indexRef.current = nextIndex;
      currentIdRef.current = entry.id;
      setEntries(nextEntries);
      setHistoryIndex(nextIndex);
      loadEntry(entry, false);
    },
    [loadEntry, writeBrowserState],
  );

  const moveHistory = useCallback(
    (delta: -1 | 1) => {
      const list = entriesRef.current;
      const currentIndex = indexRef.current;
      const nextIndex = currentIndex + delta;
      if (nextIndex < 0 || nextIndex >= list.length) return;
      const entry = list[nextIndex];
      indexRef.current = nextIndex;
      currentIdRef.current = entry.id;
      setHistoryIndex(nextIndex);
      loadEntry(entry, false);
      try {
        if (delta < 0) window.history.back();
        else window.history.forward();
      } catch {
        // The in-page history still moved.
      }
    },
    [loadEntry],
  );

  useEffect(() => {
    const first = entriesRef.current[0];
    if (first) {
      writeBrowserState(first, 0, 'replace');
      loadEntry(first, false);
    } else {
      writeBrowserState(null, 0, 'replace');
    }
    return () => {
      requestSeqRef.current += 1;
    };
  }, [loadEntry, writeBrowserState]);

  useEffect(() => {
    const onPopState = () => {
      const raw = window.history.state;
      const state = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      if (!state || state.webmapperView !== 'interact') return;
      const list = entriesRef.current;
      const entryId =
        typeof state.webmapperInteractEntryId === 'number'
          ? state.webmapperInteractEntryId
          : null;
      let nextIndex = entryId !== null ? list.findIndex((item) => item.id === entryId) : -1;
      if (nextIndex < 0) {
        const depth =
          typeof state.webmapperInteractDepth === 'number' ? state.webmapperInteractDepth : -1;
        if (depth >= 0 && depth < list.length) nextIndex = depth;
      }
      if (nextIndex < 0) return;
      const entry = list[nextIndex];
      indexRef.current = nextIndex;
      setHistoryIndex(nextIndex);
      if (currentIdRef.current === entry.id) return;
      currentIdRef.current = entry.id;
      loadEntry(entry, false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [loadEntry]);

  const handleStartSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalized = normalizeInputUrl(draft);
    if (!normalized) {
      setStartError('Enter a valid web address, like example.com or https://example.org/docs.');
      return;
    }
    setStartError(null);
    navigate(normalized, '', { replace: true });
  };

  const handleAddressSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalized = normalizeInputUrl(addressDraft);
    if (!normalized) {
      setAddressError('Enter a valid web address, like example.com or https://example.org/docs.');
      return;
    }
    setAddressError(null);
    const active = entriesRef.current[indexRef.current];
    if (active && active.url === normalized) {
      loadEntry(active, true);
      return;
    }
    navigate(normalized, '');
  };

  useEffect(() => {
    if (phase !== 'player' || !snapshot) return;
    lastBeatRef.current = Date.now();
    const beatTimer = window.setInterval(() => {
      const gap = Date.now() - lastBeatRef.current;
      if (gap < (frameReadyRef.current ? 55_000 : 30_000)) return;
      window.clearInterval(beatTimer);
      const errorUrl = snapshot.url || currentEntryRef.current?.url || '';
      setLinks([]);
      setLinksOpen(false);
      setPackError({
        code: 'unpackable',
        heading: 'This page crashed offline',
        message:
          'The page scripts crashed the offline frame. Webmapper closed it to keep your browser safe. Open the live page instead.',
        url: errorUrl,
        runtime: true,
      });
      setPhase('error');
    }, 500);
    return () => window.clearInterval(beatTimer);
  }, [phase, snapshot, frameNonce]);

  useEffect(() => {
    if (phase !== 'player' || !snapshot || frameReady) return;
    const timer = window.setTimeout(() => {
      const errorUrl = snapshot.url || currentEntryRef.current?.url || '';
      setLinks([]);
      setLinksOpen(false);
      setPackError({
        code: 'unpackable',
        heading: 'This page did not start offline',
        message:
          'Webmapper packed this page, but its scripts did not start inside the offline player. Try again, use the static reader, or open the live page.',
        url: errorUrl,
        runtime: true,
      });
      setPhase('error');
    }, PLAYER_START_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [phase, snapshot, frameReady, frameNonce]);

  useEffect(() => {
    if (phase !== 'player' || !frameReady) return;
    const frame = frameRef.current;
    if (!frame?.contentWindow) return;
    try {
      frame.contentWindow.postMessage(
        { source: 'webmapper-host', type: 'set-mode', mode },
        '*',
      );
    } catch {
      // The player starts interactive by default when no message can be sent.
    }
  }, [mode, phase, frameReady, frameNonce]);

  const recordCaptured = useCallback(
    (pageUrl: string, assetUrl: string, kind: string, dataUrl: string) => {
      const map = capturedMapRef.current;
      const current = map.get(pageUrl) ?? { assets: {}, scripts: {} };
      const isScript = kind === 'js' || kind === 'worker' || /\.m?js(?:[?#]|$)/i.test(assetUrl);
      let changed = false;
      if (current.assets[assetUrl] !== dataUrl) {
        current.assets[assetUrl] = dataUrl;
        changed = true;
      }
      if (isScript && current.scripts[assetUrl] !== dataUrl) {
        current.scripts[assetUrl] = dataUrl;
        changed = true;
      }
      if (changed) map.set(pageUrl, current);
      if (snapshotRef.current?.url === pageUrl) {
        setCapturedCount(Object.keys(current.assets).length);
      }
      return dataUrl;
    },
    [],
  );

  const flushCaptureQueue = useCallback(() => {
    const queue = captureQueueRef.current;
    if (queue.size === 0) return;
    const entries = [...queue.values()];
    queue.clear();
    const byPage = new Map<string, typeof entries>();
    for (const entry of entries) {
      const list = byPage.get(entry.pageUrl) ?? [];
      list.push(entry);
      byPage.set(entry.pageUrl, list);
    }
    const captureSettings = readSettings();
    for (const [pageUrl, items] of byPage) {
      const pageHost = hostnameOf(pageUrl);
      const allowed = items.filter((item) => {
        if (
          (captureSettings.lightMode || captureSettings.externalFilesOff) &&
          pageHost &&
          hostnameOf(item.assetUrl, pageUrl) !== pageHost
        ) {
          captureInflightRef.current.delete(item.key);
          item.resolve(null);
          return false;
        }
        if (
          (captureSettings.lightMode || captureSettings.scriptsOff) &&
          isScriptAsset(item.assetUrl, item.kind)
        ) {
          captureInflightRef.current.delete(item.key);
          item.resolve(null);
          return false;
        }
        return true;
      });
      if (allowed.length === 0) continue;
      const batches: Array<typeof items> = [];
      const isMediaKind = (kind: string, url: string) =>
        kind === 'media' || /\.(?:mp4|webm|mp3|ogg|m4a|oga|wav|flac|mov)(?:[?#]|$)/i.test(url);
      const nonMedia = allowed.filter((item) => !isMediaKind(item.kind, item.assetUrl));
      const media = allowed.filter((item) => isMediaKind(item.kind, item.assetUrl));
      for (let i = 0; i < nonMedia.length; i += 16) batches.push(nonMedia.slice(i, i + 16));
      for (let i = 0; i < media.length; i += 2) batches.push(media.slice(i, i + 2));
      for (const batch of batches) {
        void (async () => {
          const found = new Map<string, string>();
          try {
            const response = await workerFetch('/api/fetch-assets', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              cache: 'no-store',
              body: JSON.stringify({
                pageUrl,
                items: batch.map((item) => ({ url: item.assetUrl, kind: item.kind === 'worker' ? 'js' : item.kind })),
              }),
            });
            if (response.ok) {
              const result = (await response.json()) as {
                ok?: boolean;
                results?: Array<{ url?: string; dataUrl?: string }>;
              };
              if (result && result.ok === true && Array.isArray(result.results)) {
                const rows = result.results;
                for (let i = 0; i < batch.length; i += 1) {
                  const item = batch[i];
                  const row =
                    rows[i] && rows[i].url === item.assetUrl
                      ? rows[i]
                      : rows.find((candidate) => candidate && candidate.url === item.assetUrl);
                  if (row && typeof row.dataUrl === 'string' && row.dataUrl.length > 0) {
                    found.set(item.key, recordCaptured(pageUrl, item.assetUrl, item.kind, row.dataUrl));
                  }
                }
              }
            }
          } catch {
            // Missing lazy assets stay unresolved and fall back to blank.
          }
          for (const item of batch) {
            const cached = capturedMapRef.current.get(pageUrl)?.assets[item.assetUrl];
            const dataUrl = found.get(item.key) ?? cached ?? null;
            captureInflightRef.current.delete(item.key);
            item.resolve(dataUrl);
          }
        })();
      }
    }
  }, [recordCaptured]);

  const captureRuntimeFile = useCallback(
    async (pageUrl: string, assetUrl: string, kind: string): Promise<string | null> => {
      const callSettings = readSettings();
      if (
        (callSettings.lightMode || callSettings.externalFilesOff) &&
        hostnameOf(pageUrl) &&
        hostnameOf(assetUrl, pageUrl) !== hostnameOf(pageUrl)
      ) {
        return null;
      }
      if ((callSettings.lightMode || callSettings.scriptsOff) && isScriptAsset(assetUrl, kind)) {
        return null;
      }
      if ((kind === 'js' || kind === 'worker' || /\.m?js(?:[?#]|$)/i.test(assetUrl)) && isOptionalLazyScript(assetUrl)) {
        return null;
      }
      const existing = capturedMapRef.current.get(pageUrl)?.assets[assetUrl];
      if (existing) return existing;
      const key = `${pageUrl}|${assetUrl}`;
      const pending = captureInflightRef.current.get(key);
      if (pending) return pending;
      const job = new Promise<string | null>((resolve) => {
        captureQueueRef.current.set(key, { pageUrl, assetUrl, kind, key, resolve });
        const now = Date.now();
        if (captureFirstQueuedAtRef.current === null) captureFirstQueuedAtRef.current = now;
        if (captureTimerRef.current !== null) window.clearTimeout(captureTimerRef.current);
        const elapsed = now - captureFirstQueuedAtRef.current;
        const delay = Math.max(0, Math.min(MISSING_ASSET_MAX_DELAY_MS, MISSING_ASSET_WINDOW_MS - elapsed));
        captureTimerRef.current = window.setTimeout(() => {
          captureTimerRef.current = null;
          captureFirstQueuedAtRef.current = null;
          flushCaptureQueue();
        }, delay);
      });
      captureInflightRef.current.set(key, job);
      return job;
    },
    [flushCaptureQueue],
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data) return;
      if (data.source === 'webmapper-snapshot-shell' && data.type === 'shell-ready') {
        lastBeatRef.current = Date.now();
        const active = snapshotRef.current;
        if (active?.html) {
          try {
            const html = injectCapturedResources(active.html, capturedMapRef.current.get(active.url));
            frame.contentWindow?.postMessage({ source: 'webmapper-host', type: 'init', html }, '*');
          } catch {
            // The player timeout shows the reader if the frame cannot start.
          }
        }
        return;
      }
      if (data.source !== 'webmapper-snapshot-frame') return;
      lastBeatRef.current = Date.now();
      if (data.type === 'ws-request') {
        const id = typeof data.id === 'number' || typeof data.id === 'string' ? data.id : 0;
        const rawUrl = typeof data.url === 'string' ? data.url : '';
        const active = snapshotRef.current;
        const reply = (payload: Record<string, unknown>) => {
          try {
            frameRef.current?.contentWindow?.postMessage(
              { source: 'webmapper-host', type: 'ws-result', id, ...payload },
              '*',
            );
          } catch {
            // The runtime timeout handles a closed frame.
          }
        };
        if (!id || !rawUrl || !active || active.packMode !== 'advanced' || !/^wss?:/i.test(rawUrl)) {
          reply({ ok: false });
          return;
        }
        let origin = '';
        try {
          origin = new URL(active.url).origin;
        } catch {
          // Keep the empty origin.
        }
        const message = typeof data.message === 'string' ? data.message : undefined;
        const messageBase64 = typeof data.messageBase64 === 'string' ? data.messageBase64 : undefined;
        if ((message && message.length > 200_000) || (messageBase64 && messageBase64.length > 1_400_000)) {
          reply({ ok: false });
          return;
        }
        const wsFailure = wsFailuresRef.current.get(rawUrl);
        if (wsFailure && wsFailure.count >= 3 && Date.now() - wsFailure.at < 60_000) {
          reply({ ok: false });
          return;
        }
        void relayWebSocketRequest(rawUrl, origin, message, messageBase64, data.binary === true).then((result) => {
          if (result && result.ok) {
            wsFailuresRef.current.delete(rawUrl);
          } else {
            const now = Date.now();
            const recent = wsFailure && now - wsFailure.at < 60_000 ? wsFailure.count : 0;
            wsFailuresRef.current.set(rawUrl, { count: recent + 1, at: now });
          }
          reply(result ? { ...result } : { ok: false });
        });
        return;
      }
      if (data.type === 'event-source') {
        const id = typeof data.id === 'number' || typeof data.id === 'string' ? data.id : 0;
        const rawUrl = typeof data.url === 'string' ? data.url : '';
        const active = snapshotRef.current;
        const reply = (payload: Record<string, unknown>) => {
          try {
            frameRef.current?.contentWindow?.postMessage(
              { source: 'webmapper-host', id, ...payload },
              '*',
            );
          } catch {
            // The stream helper ignores a closed frame.
          }
        };
        if (!id || !rawUrl || !active || active.packMode !== 'advanced' || !/^https?:/i.test(rawUrl)) {
          reply({ type: 'event-source-error' });
          return;
        }
        startLiveEventStream(String(id), active.url, rawUrl, reply);
        return;
      }
      if (data.type === 'event-source-close') {
        if (data.id !== undefined) stopLiveEventStream(String(data.id));
        return;
      }
      if (data.type === 'live-request') {
        const id = typeof data.id === 'number' || typeof data.id === 'string' ? data.id : 0;
        const rawUrl = typeof data.url === 'string' ? data.url : '';
        const method = typeof data.method === 'string' ? data.method.toUpperCase() : 'GET';
        const active = snapshotRef.current;
        const reply = (payload: Record<string, unknown>) => {
          const frameEl = frameRef.current;
          if (!frameEl?.contentWindow) return;
          try {
            frameEl.contentWindow.postMessage(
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
          !active ||
          active.packMode !== 'advanced' ||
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
        const pageUrl = active.url;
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
        if (isMediaRequest && (mediaForbiddenRef.current.get(rawUrl) || 0) >= 2) {
          // This media URL already returned 403 twice. Stop calling the API
          // for stale googlevideo links.
          reply({ ok: false });
          return;
        }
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
              if (isMediaRequest && result && result.ok === false && Number(result.status) === 403) {
                mediaForbiddenRef.current.set(rawUrl, (mediaForbiddenRef.current.get(rawUrl) || 0) + 1);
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
        const id = typeof data.id === 'number' || typeof data.id === 'string' ? data.id : 0;
        const rawUrl = typeof data.url === 'string' ? data.url : '';
        const kind = typeof data.kind === 'string' ? data.kind : 'data';
        const active = snapshotRef.current;
        if (!id || !rawUrl || !active || active.packMode !== 'advanced') {
          try {
            frame.contentWindow?.postMessage({ source: 'webmapper-host', type: 'capture-result', id, ok: false }, '*');
          } catch {
            // The runtime falls back to a blocked request.
          }
          return;
        }
        const pageUrl = active.url;
        void captureRuntimeFile(pageUrl, rawUrl, kind).then((dataUrl) => {
          const frameEl = frameRef.current;
          if (!frameEl?.contentWindow) return;
          try {
            frameEl.contentWindow.postMessage(
              {
                source: 'webmapper-host',
                type: 'capture-result',
                id,
                ok: Boolean(dataUrl),
                url: rawUrl,
                kind,
                ...(typeof dataUrl === 'string' ? { dataUrl } : {}),
              },
              '*',
            );
          } catch {
            // The runtime wait times out and reports the request as blocked.
          }
        });
        return;
      }
      if (data.type === 'frame-request') {
        const id = data.id;
        const rawUrl = typeof data.url === 'string' ? data.url : '';
        const active = snapshotRef.current;
        const reply = (payload: Record<string, unknown>) => {
          const frameEl = frameRef.current;
          if (!frameEl?.contentWindow) return;
          try {
            frameEl.contentWindow.postMessage(
              { source: 'webmapper-host', type: 'frame-result', id, ...payload },
              '*',
            );
          } catch {
            // The runtime timeout shows the plain error card.
          }
        };
        if ((typeof id !== 'number' && typeof id !== 'string') || !rawUrl) {
          reply({ ok: false, reason: 'invalid' });
          return;
        }
        const pageUrl = active?.url || currentEntryRef.current?.url || snapshotRef.current?.url || '';
        if (!pageUrl) {
          reply({ ok: false, reason: 'invalid' });
          return;
        }
        const advanced = (active?.packMode ?? packModeRef.current) === 'advanced';
        void requestFramePack(pageUrl, rawUrl, advanced).then((result) => {
          reply(result.ok ? { ok: true, html: result.html } : { ok: false, reason: result.reason || 'fetch-error' });
        });
        return;
      }
      if (data.type === 'missing-asset') {
        const missingUrl = typeof data.url === 'string' ? data.url : '';
        const active = snapshotRef.current;
        if (!missingUrl || !active?.url) return;
        const kind = typeof data.kind === 'string' ? data.kind : 'image';
        const cachedMissing = missingCacheRef.current.get(missingUrl);
        if (cachedMissing) {
          try {
            frameRef.current?.contentWindow?.postMessage(
              { source: 'webmapper-host', type: 'provide-assets', assets: { [missingUrl]: cachedMissing } },
              '*',
            );
          } catch {
            // The frame has moved on.
          }
          return;
        }
        if (missingTriedRef.current.has(missingUrl)) return;
        const queue = missingQueueRef.current;
        if (queue.size >= 160 || queue.has(missingUrl)) return;
        queue.set(missingUrl, kind);
        const pageUrl = active.url;
        // Rolling idle window with a max wait. A fixed window flushed just
        // before the next item arrived; no max let constant arrivals starve.
        const now = Date.now();
        if (missingFirstQueuedAtRef.current === null) missingFirstQueuedAtRef.current = now;
        if (missingTimerRef.current !== null) window.clearTimeout(missingTimerRef.current);
        const elapsed = now - missingFirstQueuedAtRef.current;
        const delay = Math.max(0, Math.min(MISSING_ASSET_MAX_DELAY_MS, MISSING_ASSET_WINDOW_MS - elapsed));
        missingTimerRef.current = window.setTimeout(() => {
          missingTimerRef.current = null;
          missingFirstQueuedAtRef.current = null;
          const entries = [...queue.entries()];
          queue.clear();
          void (async () => {
            const frameEl = frameRef.current;
            if (!frameEl) return;
            const missingSettings = readSettings();
            const missingHost = hostnameOf(pageUrl);
            const usable = entries.filter(([entryUrl, entryKind]) => {
              if (
                (missingSettings.lightMode || missingSettings.externalFilesOff) &&
                missingHost &&
                hostnameOf(entryUrl, pageUrl) !== missingHost
              ) {
                missingTriedRef.current.add(entryUrl);
                return false;
              }
              if (
                (missingSettings.lightMode || missingSettings.scriptsOff) &&
                isScriptAsset(entryUrl, entryKind)
              ) {
                missingTriedRef.current.add(entryUrl);
                return false;
              }
              return true;
            });
            const batches: Array<Array<[string, string]>> = [];
            let entryIndex = 0;
            while (entryIndex < usable.length) {
              const [entryUrl, entryKind] = usable[entryIndex];
              if (isOptionalLazyScript(entryUrl)) {
                missingTriedRef.current.add(entryUrl);
                entryIndex += 1;
                continue;
              }
              const isMedia = entryKind === 'media' || /\.(?:mp4|webm|mp3|ogg|m4a|oga|wav|flac|mov)(?:[?#]|$)/i.test(entryUrl);
              const size = isMedia ? 1 : 16;
              batches.push(usable.slice(entryIndex, entryIndex + size));
              entryIndex += size;
            }
            for (const batch of batches) {
              let assets: Record<string, string> = {};
              for (let attempt = 0; attempt < 2 && Object.keys(assets).length === 0; attempt += 1) {
                if (attempt > 0) await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
                try {
                  const response = await workerFetch('/api/fetch-assets', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    cache: 'no-store',
                    body: JSON.stringify({
                      pageUrl,
                      items: batch.map(([url, itemKind]) => ({ url, kind: itemKind })),
                    }),
                  });
                  if (!response.ok) continue;
                  const result = (await response.json()) as {
                    ok?: boolean;
                    results?: Array<{ url?: string; dataUrl?: string }>;
                  };
                  if (result && Array.isArray(result.results)) {
                    for (const item of result.results) {
                      if (item && typeof item.url === 'string' && typeof item.dataUrl === 'string') {
                        assets[item.url] = item.dataUrl;
                      }
                    }
                  }
                } catch {
                  // Retry a failed lazy fetch once, then leave the item blank.
                }
              }
              for (const [url, itemKind] of batch) {
                missingTriedRef.current.add(url);
                const dataUrl = assets[url];
                if (dataUrl) {
                  missingCacheRef.current.set(url, dataUrl);
                  recordCaptured(pageUrl, url, itemKind, dataUrl);
                }
              }
              if (Object.keys(assets).length > 0) {
                frameEl.contentWindow?.postMessage(
                  { source: 'webmapper-host', type: 'provide-assets', assets },
                  '*',
                );
              }
            }
          })();
        }, delay);
        return;
      }
      if (data.type === 'navigate') {
        const linkUrl = typeof data.url === 'string' ? data.url : '';
        if (!linkUrl) return;
        const linkTitle = typeof data.title === 'string' ? data.title : '';
        const normalized = normalizeInputUrl(linkUrl);
        if (!normalized) {
          setActionNotice('Webmapper could not open that popup or redirect because its address is not supported.');
          return;
        }
        if (refusesFraming(normalized)) {
          openExternalTarget(normalized, linkTitle);
          return;
        }
        if (data.popup === true) {
          let host = linkUrl;
          try {
            host = new URL(normalized).hostname.replace(/^www\./, '');
          } catch {
            // Keep the raw address in the notice.
          }
          setActionNotice(`Opening ${host} in Webmapper. Use Back to return to this page.`);
        }
        navigate(linkUrl, linkTitle, { reload: data.reload === true });
        return;
      }
      if (data.type === 'frame-leave') {
        setLivePane((previous) =>
          previous ?? {
            url: '',
            sourceUrl: snapshotRef.current?.url || currentEntryRef.current?.url || '',
            opened: false,
            needsReload: true,
          },
        );
        setActionNotice('');
        return;
      }
      if (data.type === 'popup-blocked') {
        const reason = typeof data.reason === 'string' ? data.reason : '';
        setActionNotice(
          reason === 'verification'
            ? 'This sign-in needs a human verification check, so Webmapper cannot continue offline. Open the live page to sign in.'
            : 'Webmapper could not handle this popup or redirect. Use Links or open the live page to continue.',
        );
        return;
      }
      if (data.type === 'links') {
        const nextLinks = linksFromRuntime(data.links);
        if (nextLinks.length > 0 || Array.isArray(data.links)) setLinks(nextLinks);
        return;
      }
      if (data.type === 'ready') {
        setFrameReady(true);
        return;
      }
      if (data.type === 'site-error') {
        const message =
          typeof data.message === 'string' && data.message.trim()
            ? data.message.trim().slice(0, 320)
            : 'This site cannot run as an offline copy.';
        const heading =
          typeof data.heading === 'string' && data.heading.trim()
            ? data.heading.trim().slice(0, 120)
            : undefined;
        const errorUrl =
          currentEntryRef.current?.url ||
          (typeof data.url === 'string' && data.url.trim() ? data.url.trim() : '') ||
          snapshotRef.current?.url ||
          '';
        setFrameReady(false);
        setLinks([]);
        setPackError({ code: 'unpackable', message, url: errorUrl, heading, runtime: true });
        setPhase('error');
        return;
      }
      if (data.type === 'blocked') {
        const attempt = blockedAttemptFromMessage(data);
        if (!attempt) return;
        setBlocked((previous) => {
          if (previous.length >= 40) return previous;
          const duplicate = previous.some(
            (item) =>
              item.url === attempt.url &&
              item.method === attempt.method &&
              item.transport === attempt.transport,
          );
          return duplicate ? previous : [...previous, attempt];
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      if (missingTimerRef.current !== null) {
        window.clearTimeout(missingTimerRef.current);
        missingTimerRef.current = null;
      }
      missingFirstQueuedAtRef.current = null;
      missingQueueRef.current.clear();
      if (captureTimerRef.current !== null) {
        window.clearTimeout(captureTimerRef.current);
        captureTimerRef.current = null;
      }
      captureFirstQueuedAtRef.current = null;
      for (const item of captureQueueRef.current.values()) {
        captureInflightRef.current.delete(item.key);
        item.resolve(null);
      }
      captureQueueRef.current.clear();
      missingCacheRef.current.clear();
      missingTriedRef.current.clear();
    };
  }, [navigate, captureRuntimeFile, recordCaptured, openExternalTarget]);

  useEffect(() => {
    if (phase === 'reader') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (settingsOpen) {
        closeSettings(true);
        return;
      }
      if (livePane) {
        moveLivePaneBack();
        return;
      }
      if (helpOpen) {
        setHelpOpen(false);
        return;
      }
      if (linksOpen) {
        setLinksOpen(false);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [phase, onClose, linksOpen, helpOpen, settingsOpen, closeSettings, livePane, moveLivePaneBack]);

  const handleReopen = useCallback(() => {
    if (!snapshot || !currentEntry) {
      if (currentEntry) loadEntry(currentEntry, false);
      return;
    }
    setBlocked([]);
    percentFloorRef.current = 0;
    setProgress({ steps: { starting: {} }, active: 'starting' });
    setFrameReady(false);
    setFrameNonce((nonce) => nonce + 1);
    setPhase('player');
    setLinks(linksFromSnapshot(snapshot));
  }, [currentEntry, loadEntry, snapshot]);

  const handleRepack = useCallback(() => {
    const entry = currentEntryRef.current;
    if (entry) loadEntry(entry, true);
  }, [loadEntry]);

  const handleUseStaticReader = useCallback(() => {
    requestSeqRef.current += 1;
    setReaderNote('Showing the static full-page reader instead of the running snapshot.');
    setPhase('reader');
  }, []);

  const handleTogglePackMode = useCallback(() => {
    const activeMode = snapshotRef.current?.packMode ?? packModeRef.current;
    if (activeMode === 'advanced') return;
    const next: PackMode = packModeRef.current === 'advanced' ? 'standard' : 'advanced';
    packModeRef.current = next;
    setPackMode(next);
    const entry = currentEntryRef.current;
    if (entry) {
      capturedMapRef.current.delete(entry.url);
      loadEntry(entry, true, next);
    }
  }, [loadEntry]);

  const activePackMode = snapshot?.packMode ?? packMode;
  const appPackActive = activePackMode === 'advanced';
  const loadingSteps = useMemo(() => buildLoadingSteps(progress, packMode), [progress, packMode]);
  const rawProgressPercent = useMemo(() => loadingPercent(progress), [progress]);
  const progressPercent = Math.max(percentFloorRef.current, rawProgressPercent);
  percentFloorRef.current = progressPercent;

  const metrics = useMemo(() => {
    if (!snapshot) return [];
    const stats = snapshot.stats;
    const items: string[] = [];
    const push = (count: number, one: string, many: string) => {
      if (count > 0) items.push(`${formatNumber(count)} ${count === 1 ? one : many}`);
    };
    push(stats.stylesheets, 'stylesheet', 'stylesheets');
    push(stats.styleBlocks, 'style block', 'style blocks');
    push(stats.scripts, 'script', 'scripts');
    push(stats.inlineScripts, 'inline script', 'inline scripts');
    push(stats.images, 'image', 'images');
    push(stats.fonts, 'font', 'fonts');
    push(stats.icons, 'icon', 'icons');
    push(stats.media, 'media file', 'media files');
    push(stats.workers ?? 0, 'web worker', 'web workers');
    push(stats.wasm ?? 0, 'WASM file', 'WASM files');
    push(stats.runtimeData, 'runtime response', 'runtime responses');
    return items;
  }, [snapshot]);

  if (phase === 'idle' || !currentEntry) {
    return (
      <div
        className="interact-view"
        data-interact-view="true"
        data-interact-status="idle"
        data-interact-start="true"
        onKeyDown={(event) => event.stopPropagation()}
      >
        <main
          className="interact-panel interact-start-panel"
          aria-label="Interact"
          data-interact-panel="true"
        >
          <header className="full-page-head interact-head">
            <div className="full-page-titles">
              <span className="eyebrow">Interact · offline snapshot</span>
              <h2>Pack a page and run it offline</h2>
              <span className="full-page-url">Enter a page address to start</span>
            </div>
            <div className="full-page-actions interact-actions">
              <button
                ref={settingsLinkRef}
                type="button"
                className={`interact-icon-btn interact-settings-toggle${settingsOpen ? ' is-active' : ''}`}
                onClick={toggleSettings}
                aria-expanded={settingsOpen}
                aria-controls="interact-settings-panel"
                aria-label="Settings"
                title="Settings: Saving API calls"
                data-interact-settings-toggle="true"
                data-interact-settings-wrap="true"
              >
                <Icon name="sliders" size={15} />
              </button>
              <button
                type="button"
                className="full-page-action is-primary"
                onClick={onClose}
                data-interact-close="true"
                aria-label={
                  backLabel === 'Back to start'
                    ? 'Back to the start screen'
                    : 'Close Interact and return to map'
                }
                title={
                  backLabel === 'Back to start'
                    ? 'Back to the start screen (Esc)'
                    : 'Close Interact (Esc)'
                }
              >
                <Icon name="arrowLeft" size={13} />
                <span>{backLabel}</span>
              </button>
            </div>
            {settingsOpen ? (
              <div
                id="interact-settings-panel"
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
          <div className="interact-start">
            <div className="interact-start-card">
              <span className="interact-start-mark" aria-hidden="true">
                <Icon name="play" size={22} />
              </span>
              <span className="eyebrow">Interact mode</span>
              <h1>Pack one page. Run it with no live network.</h1>
              <p className="interact-start-lead">
                Webmapper downloads the page and its assets into a snapshot, then runs that copy
                in a safe player. Packed files run offline. Missing fetch/XHR calls use Webmapper's
                Worker while you are online. Embedded frames are packed through Webmapper too.
              </p>
              <div className="interact-pack-mode-row">
                <span className="interact-pack-mode-label">Pack mode</span>
                <div
                  className="interact-mode-toggle"
                  role="group"
                  aria-label="Pack mode"
                  data-interact-pack-mode-toggle="true"
                  data-active-mode={packMode}
                  onKeyDown={(event) => {
                    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                    event.preventDefault();
                    const next: PackMode = packMode === 'advanced' ? 'standard' : 'advanced';
                    packModeRef.current = next;
                    setPackMode(next);
                    const target = event.currentTarget.querySelector<HTMLElement>(
                      `[data-interact-pack-mode-option="${next}"]`,
                    );
                    target?.focus();
                  }}
                >
                  <span className="interact-mode-thumb" aria-hidden="true" />
                  <button
                    type="button"
                    className={`interact-mode-btn${packMode === 'advanced' ? ' is-active' : ''}`}
                    aria-pressed={packMode === 'advanced'}
                    onClick={() => {
                      packModeRef.current = 'advanced';
                      setPackMode('advanced');
                    }}
                    data-interact-pack-mode-option="advanced"
                    title="App Pack: packs extra scripts, sounds, JSON, workers, WASM and captures missing files while the app runs"
                  >
                    <Icon name="play" size={11} />
                    <span>App Pack</span>
                  </button>
                  <button
                    type="button"
                    className={`interact-mode-btn${packMode === 'standard' ? ' is-active' : ''}`}
                    aria-pressed={packMode === 'standard'}
                    onClick={() => {
                      packModeRef.current = 'standard';
                      setPackMode('standard');
                    }}
                    data-interact-pack-mode-option="standard"
                    title="Standard page snapshot without runtime game capture"
                  >
                    <Icon name="scroll" size={11} />
                    <span>Standard page</span>
                  </button>
                </div>
              </div>
              <p className="interact-pack-note">
                {packMode === 'advanced'
                  ? 'App Pack mode captures late scripts, chunks, JSON, sounds, workers, WASM, fonts and images. Missing files are fetched through Webmapper, and missing fetch/XHR calls use Webmapper\'s Worker while online. Embedded frames are packed through Webmapper.'
                  : 'Standard mode packs the page shell, styles, scripts and common assets. Embedded frames are packed through Webmapper too.'}
              </p>
              <form className="interact-start-form" onSubmit={handleStartSubmit} noValidate>
                <div className={`interact-url-field${startError ? ' has-error' : ''}`}>
                  <span className="interact-url-icon" aria-hidden="true">
                    <Icon name="globe" size={15} />
                  </span>
                  <input
                    type="text"
                    inputMode="url"
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="go"
                    value={draft}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      if (startError) setStartError(null);
                    }}
                    placeholder="example.com"
                    aria-label="Web address to pack"
                    aria-invalid={Boolean(startError)}
                    data-interact-start-input="true"
                  />
                </div>
                <button
                  type="submit"
                  className="interact-submit-btn is-primary"
                  data-interact-start-submit="true"
                >
                  <span>Pack and run</span>
                  <Icon name="arrowRight" size={14} />
                </button>
              </form>
              {startError ? (
                <p className="interact-start-error" role="alert">
                  {startError}
                </p>
              ) : null}
              <p className="interact-start-note">
                <Icon name="info" size={13} />
                <span>Interact never changes your map.</span>
              </p>
            </div>
          </div>
        </main>
      </div>
    );
  }

  if (phase === 'reader') {
    return (
      <FullPageViewer
        url={snapshot?.url || currentEntry.snapshot?.url || currentEntry.url}
        title={snapshot?.title || currentEntry.title || initialTitle}
        pageMode
        backLabel={backLabel}
        onClose={onClose}
        note={readerNote || 'Showing the static full-page reader instead of the running snapshot.'}
        settings={settings}
        onSettingsChange={onSettingsChange}
      />
    );
  }

  const shownTitle =
    snapshot?.title ||
    currentEntry.title ||
    initialTitle ||
    (shownUrl ? hostOf(shownUrl) : 'Interact');
  const canBack = historyIndex > 0;
  const canForward = historyIndex < entries.length - 1;
  const blockedCount = blocked.length;
  const latestBlocked = blocked[blockedCount - 1];
  const footerNotes = snapshot ? snapshot.notes : [];
  const blockedLabel =
    blockedCount === 0
      ? 'Live network blocked'
      : `${blockedCount}${blockedCount >= 20 ? '+' : ''} live ${blockedCount === 1 ? 'request' : 'requests'} blocked`;
  const readerAllowed = phase === 'error' && packError ? canUseReaderAfterError(packError.code) : false;
  const playerActive = phase === 'player';

  return (
    <div
      className="interact-view"
      data-interact-view="true"
      data-interact-status={phase}
      data-interact-frame-ready={frameReady ? 'true' : 'false'}
      data-interact-mode={mode}
      data-interact-pack-mode={snapshot?.packMode ?? packMode}
      data-interact-current-url={shownUrl}
      data-interact-history-index={historyIndex}
      data-interact-history-length={entries.length}
      data-interact-error={phase === 'error' ? 'true' : undefined}
      data-interact-error-code={phase === 'error' && packError ? packError.code : undefined}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <main
        className="interact-panel"
        aria-label={`Interact: ${shownTitle}`}
        data-interact-panel="true"
      >
        {actionNotice ? (
          <div className="interact-notice" role="status" data-interact-notice="true">
            <span>{actionNotice}</span>
            <button type="button" onClick={() => setActionNotice('')} aria-label="Dismiss message">
              Dismiss
            </button>
          </div>
        ) : null}
        <header className="interact-bar" data-interact-bar="true" data-interact-phase={phase}>
          <div className="interact-history" aria-label="Browsing history">
            <button
              type="button"
              className="interact-icon-btn"
              onClick={() => moveHistory(-1)}
              disabled={!canBack}
              data-interact-back="true"
              aria-label="Back to the previous page"
              title="Back"
            >
              <Icon name="arrowLeft" size={15} />
            </button>
            <button
              type="button"
              className="interact-icon-btn interact-forward-btn"
              onClick={() => moveHistory(1)}
              disabled={!canForward}
              data-interact-forward="true"
              aria-label="Forward to the next page"
              title="Forward"
            >
              <Icon name="arrowRight" size={15} />
            </button>
          </div>
          <div className="interact-address-wrap" data-interact-help-wrap="true">
            <form
              id="interact-address-form"
              className={`interact-address${addressError ? ' has-error' : ''}`}
              onSubmit={handleAddressSubmit}
              noValidate
              title={addressError || shownUrl}
              data-interact-address-form="true"
            >
              <Icon name="lock" size={12} />
              <input
                type="text"
                className="full-page-url interact-address-input"
                inputMode="url"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                value={addressDraft}
                onChange={(event) => {
                  setAddressDraft(event.target.value);
                  if (addressError) setAddressError(null);
                }}
                placeholder="Search page address"
                aria-label="Page web address"
                aria-invalid={Boolean(addressError)}
                title={addressError || shownUrl}
                data-interact-address="true"
                data-interact-address-url={shownUrl}
              />
              <div className="interact-address-full" role="tooltip">
                {addressError || shownUrl}
              </div>
            </form>
            <button
              type="submit"
              form="interact-address-form"
              className="interact-icon-btn interact-address-fetch"
              data-interact-fetch="true"
              aria-label="Fetch and pack this page"
              title="Fetch and pack this page"
            >
              <Icon name="arrowRight" size={15} />
            </button>
            <button
              type="button"
              className={`interact-icon-btn interact-help-btn${helpOpen ? ' is-active' : ''}`}
              onClick={() => setHelpOpen((open) => !open)}
              aria-expanded={helpOpen}
              aria-controls="interact-help-popover"
              data-interact-help-toggle="true"
              aria-label="Pack details"
              title="Pack details and warnings"
            >
              <Icon name="info" size={15} />
            </button>
            {addressError ? (
              <p className="interact-address-error" role="alert" data-interact-address-error="true">
                {addressError}
              </p>
            ) : null}
            {helpOpen && snapshot && phase === 'player' ? (
              <div
                id="interact-help-popover"
                className="interact-help-popover"
                role="dialog"
                aria-label="Pack details"
                data-interact-help-popover="true"
              >
                <div
                  className="interact-help-row"
                  data-interact-captured-count={capturedCount}
                  data-interact-pack-stat={snapshot.packMode ?? packMode}
                >
                  <Icon name="globe" size={12} />
                  <span>
                    {snapshot.packMode === 'advanced' || packMode === 'advanced'
                      ? `App Pack · ${
                          capturedCount > 0
                            ? `${formatNumber(capturedCount)} runtime ${capturedCount === 1 ? 'file' : 'files'} captured`
                            : 'runtime capture on'
                        }`
                      : 'Standard pack'}
                  </span>
                </div>
                <div
                  className={`interact-help-row${blockedCount > 0 ? ' is-blocked' : ''}`}
                  data-interact-blocked-count={blockedCount}
                  title={
                    latestBlocked
                      ? `Last blocked: ${latestBlocked.method} ${latestBlocked.url} (${latestBlocked.transport})`
                      : "Missing fetch/XHR calls use Webmapper's Worker while online; packed files run offline"
                  }
                >
                  <Icon name="lock" size={12} />
                  <span>{blockedLabel}</span>
                </div>
                <div
                  className="interact-help-row"
                  data-interact-stats="true"
                  title={
                    snapshot.runtimeUrls.length > 0
                      ? `Runtime data packed: ${snapshot.runtimeUrls.join('\n')}`
                      : undefined
                  }
                >
                  <Icon name="info" size={12} />
                  <span>
                    <strong>{formatBytes(snapshot.stats.bytes)}</strong>
                    {metrics.length > 0 ? ` · ${metrics.join(' · ')}` : ' · page shell'}
                  </span>
                </div>
                {footerNotes.length > 0 ? (
                  <div className="interact-help-notes" data-interact-notes="true">
                    <Icon name="info" size={12} />
                    <span>
                      {footerNotes
                        .map((note) => note.replace('Use Repack or Fetch to try again.', 'Use Repack to try again.'))
                        .join(' · ')}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="interact-actions" role="toolbar" aria-label="Page controls">
            <button
              type="button"
              className={`interact-icon-btn interact-mode-toggle${playerActive && mode === 'scroll' ? ' is-active' : ''}`}
              aria-pressed={playerActive && mode === 'scroll'}
              disabled={!playerActive}
              onClick={() => setMode(mode === 'interactive' ? 'scroll' : 'interactive')}
              data-interact-mode-toggle="true"
              data-interact-mode-current={mode}
              aria-label={
                mode === 'interactive'
                  ? 'Interactive mode on. Switch to Just scroll'
                  : 'Just scroll mode on. Switch to Interactive'
              }
              title={
                mode === 'interactive'
                  ? 'Interactive mode: links and controls work. Click for Just scroll'
                  : 'Just scroll mode: clicks do nothing. Click for Interactive'
              }
            >
              <Icon name={mode === 'interactive' ? 'play' : 'scroll'} size={15} />
            </button>
            <button
              type="button"
              className="interact-icon-btn"
              disabled={!playerActive}
              onClick={handleReopen}
              data-interact-reopen="true"
              aria-label="Reopen snapshot"
              title="Reopen: reload the packed snapshot without using the network"
            >
              <Icon name="retry" size={15} />
            </button>
            <button
              type="button"
              className={`interact-icon-btn interact-pack-toggle${playerActive && appPackActive ? ' is-active' : ''}`}
              onClick={handleTogglePackMode}
              disabled={!playerActive || appPackActive}
              aria-disabled={!playerActive || appPackActive}
              aria-pressed={playerActive && appPackActive}
              data-interact-pack-mode={activePackMode}
              data-interact-pack-toggle="true"
              data-interact-pack-disabled={appPackActive ? 'true' : 'false'}
              aria-label={
                !playerActive
                  ? 'Pack as App Pack'
                  : appPackActive
                    ? 'App Pack active, already packed as an App Pack'
                    : 'Pack as App Pack'
              }
              title={
                !playerActive
                  ? 'App Pack: pack this page with app files and runtime capture'
                  : appPackActive
                    ? 'This page is already packed as an App Pack'
                    : 'App Pack: pack this page with app files and runtime capture'
              }
            >
              <Icon name="globe" size={15} />
            </button>
            <button
              type="button"
              className="interact-icon-btn"
              disabled={!playerActive}
              onClick={handleRepack}
              data-interact-repack="true"
              aria-label="Repack page"
              title="Repack: fetch and pack this page again"
            >
              <Icon name="loader" size={15} />
            </button>
            <button
              type="button"
              className="interact-icon-btn"
              disabled={!playerActive}
              onClick={handleUseStaticReader}
              data-interact-static="true"
              aria-label="Open static reader"
              title="Reader: show the static full-page reader instead of the running snapshot"
            >
              <Icon name="scroll" size={15} />
            </button>
            {playerActive ? (
              <a
                className="interact-icon-btn"
                href={shownUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-interact-open-live="true"
                aria-label="Open live page in a new tab"
                title="Open live page in a new tab"
              >
                <Icon name="external" size={15} />
              </a>
            ) : (
              <button
                type="button"
                className="interact-icon-btn"
                disabled
                data-interact-open-live-disabled="true"
                aria-label="Open live page in a new tab"
                title="Open live page in a new tab"
              >
                <Icon name="external" size={15} />
              </button>
            )}
            <button
              type="button"
              className={`interact-icon-btn interact-links-toggle${linksOpen ? ' is-active' : ''}`}
              onClick={() => setLinksOpen((open) => !open)}
              aria-expanded={linksOpen}
              aria-controls="interact-links-panel"
              aria-label={`Links: ${formatNumber(links.length)} outbound links`}
              title="Links: show all links going out from this page"
              data-interact-links-toggle="true"
            >
              <Icon name="list" size={15} />
              <span className="interact-links-count" data-interact-links-count={links.length}>
                {formatNumber(links.length)}
              </span>
            </button>
            <button
              ref={settingsLinkRef}
              type="button"
              className={`interact-icon-btn interact-settings-toggle${settingsOpen ? ' is-active' : ''}`}
              onClick={toggleSettings}
              aria-expanded={settingsOpen}
              aria-controls="interact-settings-panel"
              aria-label="Settings"
              title="Settings: Saving API calls"
              data-interact-settings-toggle="true"
              data-interact-settings-wrap="true"
            >
              <Icon name="sliders" size={15} />
            </button>
            <button
              type="button"
              className="interact-icon-btn"
              onClick={onClose}
              data-interact-close="true"
              aria-label={
                backLabel === 'Back to start'
                  ? 'Back to the start screen'
                  : 'Close Interact and return to map'
              }
              title={
                backLabel === 'Back to start'
                  ? 'Back to the start screen (Esc)'
                  : 'Close Interact (Esc)'
              }
            >
              <Icon name="arrowLeft" size={15} />
            </button>
          </div>
          {settingsOpen ? (
            <div
              id="interact-settings-panel"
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

        {phase === 'player' ? (
          <p className="interact-page-calls" data-interact-calls="true">
            This page used {formatNumber(pageCalls)} {pageCalls === 1 ? 'call' : 'calls'}.
          </p>
        ) : null}

        {footerNotes.length > 0 && phase === 'player' ? (
          <div className="interact-hint" data-interact-hint="true" role="status">
            <Icon name="info" size={12} />
            <span>
              {footerNotes
                .map((note) => note.replace('Use Repack or Fetch to try again.', 'Use Repack to try again.'))
                .join(' · ')}
            </span>
            <button
              type="button"
              className="interact-hint-action"
              onClick={handleRepack}
              data-interact-hint-repack="true"
            >
              Repack
            </button>
          </div>
        ) : null}

        <div className="interact-body" data-interact-body="true">
          {livePane ? (
            <div
              className="interact-live-pane"
              role="dialog"
              aria-modal="true"
              aria-label="Top-level page opened because embedding is refused"
              data-interact-live-pane="true"
              data-interact-live-url={livePane.url}
            >
              <span className="eyebrow">Live page · top-level</span>
              <h1>{livePane.url ? hostOf(livePane.url) : 'This page cannot be embedded'}</h1>
              <p>
                This sign-in or redirect page does not allow embedding in a frame. Webmapper does not
                put it in an iframe. Open it as a real top-level page in its own tab, then come back here.
              </p>
              {livePane.url ? <p className="interact-live-url">{livePane.url}</p> : null}
              <div className="full-page-state-actions">
                {livePane.url ? (
                  <a
                    className="full-page-action is-primary"
                    href={livePane.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-interact-live-open="true"
                  >
                    <span>Open top-level page</span>
                    <Icon name="external" size={12} />
                  </a>
                ) : null}
                <button
                  type="button"
                  className="full-page-action"
                  onClick={moveLivePaneBack}
                  data-interact-live-back="true"
                >
                  <Icon name="arrowLeft" size={13} />
                  <span>
                    Back to {livePane.sourceUrl ? hostOf(livePane.sourceUrl) : 'source page'}
                  </span>
                </button>
              </div>
              <p className="interact-live-hint">
                Cookies for each site stay in the session cookie jar when you return to the source page.
              </p>
            </div>
          ) : null}
          {phase === 'packing' && showLoadingUi ? (
            <InteractLoadingScreen
              packMode={packMode}
              starting={false}
              steps={loadingSteps}
              percent={progressPercent}
              calls={pageCalls}
              url={currentEntry.url}
              onUseReader={handleUseStaticReader}
            />
          ) : null}

          {phase === 'error' && packError ? (
            <div
              className="interact-error"
              role="alert"
              data-interact-error-url={packError.url}
            >
              <span className="full-page-state-icon" aria-hidden="true">
                <Icon name="alert" size={22} />
              </span>
              <span className="eyebrow">Webmapper · Interact</span>
              <h1>{packError.heading || errorHeading(packError.code)}</h1>
              <p>{packError.message}</p>
              <p className="interact-error-calls" data-interact-calls="true">
                This page used {formatNumber(pageCalls)} {pageCalls === 1 ? 'call' : 'calls'}
                {pageCalls > 0 ? ' before it stopped.' : '.'}
              </p>
              <p className="interact-error-url">{pathLabel(packError.url)}</p>
              <div className="full-page-state-actions">
                <button
                  type="button"
                  className="full-page-action is-primary"
                  onClick={() => currentEntry && loadEntry(currentEntry, false)}
                  data-interact-error-retry="true"
                >
                  <Icon name="retry" size={13} />
                  <span>Try again</span>
                </button>
                {canBack ? (
                  <button
                    type="button"
                    className="full-page-action"
                    onClick={() => moveHistory(-1)}
                    data-interact-error-back="true"
                  >
                    <Icon name="arrowLeft" size={13} />
                    <span>Back to previous page</span>
                  </button>
                ) : null}
                <a
                  className="full-page-action"
                  href={packError.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-interact-error-live="true"
                >
                  <span>Open live page</span>
                  <Icon name="external" size={12} />
                </a>
                {readerAllowed ? (
                  <button
                    type="button"
                    className="full-page-action"
                    onClick={handleUseStaticReader}
                    data-interact-error-reader="true"
                  >
                    <Icon name="scroll" size={13} />
                    <span>Use static reader</span>
                  </button>
                ) : null}
              </div>
              <p className="interact-error-hint">
                {packError.runtime
                  ? 'The site stopped while running in the offline copy.'
                  : 'Nothing from the site was run or kept in Interact.'}
              </p>
            </div>
          ) : null}

          {phase === 'player' && snapshot ? (
            <div className="interact-frame-wrap">
              <iframe
                ref={frameRef}
                key={`${frameNonce}-${shownUrl}`}
                className="interact-frame"
                title={`Offline snapshot of ${shownTitle}`}
                sandbox="allow-scripts allow-same-origin allow-forms"
                referrerPolicy="no-referrer"
                src={frameShellUrl(shownUrl, frameNonce)}
                data-interact-frame="true"
              />
              {!frameReady && showLoadingUi ? (
                <InteractLoadingScreen
                  packMode={snapshot.packMode ?? packMode}
                  starting
                  steps={loadingSteps}
                  percent={progressPercent}
                  calls={pageCalls}
                  url={snapshot.url || currentEntry.url}
                  onUseReader={handleUseStaticReader}
                />
              ) : null}
            </div>
          ) : null}

          {linksOpen ? (
            <aside
              id="interact-links-panel"
              className="interact-links-panel"
              aria-label="Links going out from this page"
              data-interact-links-panel="true"
            >
              <div className="interact-links-head">
                <div>
                  <span className="eyebrow">Outbound links</span>
                  <h3>
                    {links.length === 0
                      ? 'No links found'
                      : `${formatNumber(links.length)} ${links.length === 1 ? 'link' : 'links'}`}
                  </h3>
                </div>
                <button
                  type="button"
                  className="interact-links-close"
                  onClick={() => setLinksOpen(false)}
                  aria-label="Close links panel"
                  data-interact-links-close="true"
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
              {links.length === 0 ? (
                <p className="interact-links-empty">
                  {phase === 'packing'
                    ? 'Links will appear when the page finishes packing.'
                    : 'This page has no outgoing links to pack.'}
                </p>
              ) : (
                <ul key={shownUrl} className="interact-links-list" aria-label="Outbound links">
                  {links.map((link) => (
                    <li key={link.url}>
                      <button
                        type="button"
                        className="interact-link-item"
                        onClick={() => navigate(link.url, link.text)}
                        data-interact-link={link.url}
                        title={link.url}
                      >
                        <span className="interact-link-label">{link.text || pathLabel(link.url)}</span>
                        <span className="interact-link-url">{pathLabel(link.url)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </aside>
          ) : null}
        </div>

      </main>
    </div>
  );
}
