import type {
  PackMode,
  PackProgress,
  PageSnapshot,
  PendingAsset,
  SnapshotResponse,
} from '../../shared/types';
import { fetchPackSource, packHtmlInBrowser } from './browserPack';
import {
  hostnameOf,
  ignoreRobotsActive,
  isScriptAsset,
  readSettings,
} from './settings';
import { workerFetch, workerUrl } from './worker';

const FRAME_OFF_PLACEHOLDER = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="color-scheme" content="light only" />
<style>
  html, body { margin: 0; height: 100%; }
  body { display: flex; align-items: center; justify-content: center; background: #f4f1ea; color: #6f6a60; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; font-size: 14px; }
  .wm-frame-off { padding: 14px 18px; border-radius: 8px; background: #ffffff; }
</style></head>
<body><div class="wm-frame-off" data-wm-frame-off="true">Embedded frame is off</div></body></html>`;

type SnapshotProgressListener = (progress: PackProgress) => void;

export interface CapturedResources {
  assets: Record<string, string>;
  scripts: Record<string, string>;
}

interface CachedSnapshot {
  snapshot: PageSnapshot;
  cachedAt: number;
}


const memorySnapshots = new Map<string, CachedSnapshot>();
const inflight = new Map<string, Promise<SnapshotResponse>>();
const ASSET_BATCH_CONCURRENCY = 8;

// Keep each fetch-assets call inside the free plan CPU and memory limits, but
// group more images/scripts per call to cut round trips on heavy pages.
// Batch pending assets by rough size weight, not by kind. Grouping by kind
// left one- or two-item leftovers for every kind and created single-item calls.
function pendingAssetWeight(kind: string, url: string): number {
  // Stylesheet data (including lazy CSS chunks found in scripts) is small;
  // packing them two per request made heavy pages issue dozens of tiny calls.
  if (kind === 'data') return /\.css(?:[?#]|$)/i.test(url) ? 2 : 4;
  if (
    kind === 'media' ||
    /\.(?:mp4|webm|mp3|ogg|m4a|oga|wav|flac|mov|glb|gltf|ktx2|hdr)(?:[?#]|$)/i.test(url)
  ) {
    return 8;
  }
  if (kind === 'js' || kind === 'css') return 4;
  return 2;
}
function batchPendingAssets(assets: PendingAsset[]): PendingAsset[][] {
  const batches: PendingAsset[][] = [];
  let current: PendingAsset[] = [];
  let weight = 0;
  for (const asset of assets) {
    const itemWeight = pendingAssetWeight(asset.kind, asset.url);
    if (current.length > 0 && (current.length >= 16 || weight + itemWeight > 16)) {
      batches.push(current);
      current = [];
      weight = 0;
    }
    current.push(asset);
    weight += itemWeight;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
const SNAPSHOT_MEMORY_TTL_MS = 5 * 60 * 1000;


function snapshotKey(url: string): string {
  try {
    const parsed = new URL(url.trim());
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url.trim();
  }
}

/** Build a Worker frame-shell URL that serves the offline snapshot CSP. */
export function frameShellUrl(pageUrl: string, nonce: number): string {
  try {
    const dest = new URL(pageUrl);
    const local = new URL(workerUrl(dest.pathname || '/'));
    dest.searchParams.forEach((value, key) => {
      if (key !== '__wm_frame' && key !== '__wm_frame_n') local.searchParams.set(key, value);
    });
    local.searchParams.set('__wm_frame', '1');
    if (nonce > 0) local.searchParams.set('__wm_frame_n', String(nonce));
    return local.toString();
  } catch {
    return workerUrl(`/frame-shell?__wm_frame=1&__wm_frame_n=${nonce}`);
  }
}


async function fetchPageInBrowser(
  url: string,
): Promise<{ html: string; finalUrl: string } | null> {
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        redirect: 'follow',
        headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const type = (response.headers.get('content-type') ?? '').toLowerCase();
      if (type && !/text\/html|application\/xhtml\+xml|text\/plain/.test(type)) return null;
      const html = await response.text();
      if (!html || html.length > 4_500_000 || !/<[a-z!/]/i.test(html)) return null;
      return { html, finalUrl: response.url || url };
    } finally {
      window.clearTimeout(timer);
    }
  } catch {
    return null;
  }
}


async function fetchAssetBatch(
  pageUrl: string,
  assets: PendingAsset[],
  signal: AbortSignal,
  deadline: number,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  let remaining = assets;
  for (let attempt = 0; attempt < 2 && remaining.length > 0 && !signal.aborted; attempt += 1) {
    const budget = deadline - Date.now();
    if (budget <= 0) break;
    if (attempt > 0) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
    }
    const attemptController = new AbortController();
    const timeoutId = window.setTimeout(
      () => attemptController.abort(),
      Math.max(250, Math.min(6_000, budget)),
    );
    let timedOut = false;
    try {
      const combined =
        typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, attemptController.signal])
          : attemptController.signal;
      const response = await workerFetch('/api/fetch-assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          pageUrl,
          items: remaining.map((asset) => ({ url: asset.url, kind: asset.kind })),
        }),
        signal: combined,
      });
      if (!response.ok) continue;
      const data = (await response.json()) as {
        ok?: boolean;
        results?: Array<{ url?: string; dataUrl?: string }>;
      };
      if (data && Array.isArray(data.results)) {
        for (const item of data.results) {
          if (item && typeof item.url === 'string' && typeof item.dataUrl === 'string') {
            found.set(item.url, item.dataUrl);
          }
        }
      }
    } catch {
      timedOut = attemptController.signal.aborted || signal.aborted;
      // A stalled batch is not retried. Missing assets fall back to a blank value.
    } finally {
      window.clearTimeout(timeoutId);
    }
    remaining = remaining.filter((asset) => !found.has(asset.url));
    if (timedOut) break;
  }
  return found;
}

// Fetched assets are kept in IndexedDB so a retry or a second pack of the same
// page does not download them again.
const ASSET_DB_NAME = 'webmapper-assets';
const ASSET_DB_STORE = 'assets';
const ASSET_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// Keep a small session cache of fetched asset data URLs so repeated requests
// for the same icon, font or image reuse the earlier response instead of
// opening IndexedDB or calling the API again.
const assetMemoryCache = new Map<string, string>();
let assetMemoryChars = 0;
const ASSET_MEMORY_MAX_CHARS = 8_000_000;
function readAssetMemory(url: string): string | undefined {
  const found = assetMemoryCache.get(url);
  if (found !== undefined) {
    assetMemoryCache.delete(url);
    assetMemoryCache.set(url, found);
  }
  return found;
}
function writeAssetMemory(url: string, dataUrl: string): void {
  if (dataUrl.length > 2_000_000 || assetMemoryCache.has(url)) return;
  while (assetMemoryCache.size > 0 && assetMemoryChars + dataUrl.length > ASSET_MEMORY_MAX_CHARS) {
    const oldest = assetMemoryCache.keys().next().value;
    if (oldest === undefined) break;
    assetMemoryChars -= assetMemoryCache.get(oldest)?.length ?? 0;
    assetMemoryCache.delete(oldest);
  }
  assetMemoryCache.set(url, dataUrl);
  assetMemoryChars += dataUrl.length;
}

function openAssetDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const request = indexedDB.open(ASSET_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(ASSET_DB_STORE)) db.createObjectStore(ASSET_DB_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readCachedAssetMap(db: IDBDatabase | null): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!db) return out;
  return new Promise((resolve) => {
    try {
      const request = db.transaction(ASSET_DB_STORE, 'readonly').objectStore(ASSET_DB_STORE).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve(out);
          return;
        }
        const value = cursor.value as { dataUrl?: unknown; at?: unknown } | undefined;
        if (value && typeof value.dataUrl === 'string' && typeof value.at === 'number' && Date.now() - value.at < ASSET_CACHE_TTL_MS) {
          out.set(String(cursor.key), value.dataUrl);
        }
        cursor.continue();
      };
      request.onerror = () => resolve(out);
    } catch {
      resolve(out);
    }
  });
}

function writeCachedAssets(db: IDBDatabase | null, entries: Array<{ url: string; dataUrl: string }>): void {
  if (!db || entries.length === 0) return;
  try {
    const tx = db.transaction(ASSET_DB_STORE, 'readwrite');
    const store = tx.objectStore(ASSET_DB_STORE);
    for (const entry of entries) store.put({ dataUrl: entry.dataUrl, at: Date.now() }, entry.url);
  } catch {
    // Storage is optional; the snapshot still works without it.
  }
}

async function hydratePendingAssets(
  snapshot: PageSnapshot,
  signal: AbortSignal,
  onProgress: SnapshotProgressListener | undefined,
  deadline: number,
): Promise<PageSnapshot> {
  const assets = snapshot.pendingAssets;
  if (!assets || assets.length === 0) return snapshot;
  // Media files are not downloaded up front. They are large and are not
  // needed to open the page; skipping them keeps the pack fast and reliable.
  // Cap the number and total payload of extra assets too: huge galleries or
  // video sites otherwise add tens of megabytes and many round trips.
  // Tokens that no longer occur in the packed HTML are never used; do not
  // spend requests or bytes on them.
  const usedTokens = new Set(snapshot.html.match(/wm-pending-(?:asset|script)-\d+/g) ?? []);
  const settings = readSettings();
  const pageHost = hostnameOf(snapshot.url);
  const assetAllowed = (asset: PendingAsset): boolean => {
    if ((settings.lightMode || settings.externalFilesOff) && pageHost && hostnameOf(asset.url) !== pageHost) {
      return false;
    }
    if ((settings.lightMode || settings.scriptsOff) && isScriptAsset(asset.url, asset.kind)) {
      return false;
    }
    return true;
  };
  const skippedTokens = new Set(
    assets.filter((asset) => !assetAllowed(asset)).map((asset) => asset.token),
  );
  const allWanted = assets.filter(
    (asset) =>
      asset.kind !== 'media' &&
      !/\.m?js(?:[?#]|$)/i.test(asset.url) &&
      usedTokens.has(asset.token) &&
      assetAllowed(asset),
  );
  const maxAssets = snapshot.packMode === 'advanced' ? 260 : 180;
  // Load critical assets before the frame starts: scripts, styles, data, fonts
  // and the first images in document order. Lazy images below the first view
  // are requested by the runtime after the frame is already on screen.
  const advanced = snapshot.packMode === 'advanced';
  // Very heavy documents (8 MB+) already spend seconds parsing and running
  // their scripts. Load a smaller critical asset set before the frame starts;
  // the rest can wait until after the page is on screen.
  const heavy = advanced && (snapshot.html.length > 6_000_000 || assets.length > 120);
  const imageCap = heavy ? 6 : advanced ? 14 : 10;
  const fontCap = heavy ? 8 : advanced ? 18 : 12;
  const iconCap = heavy ? 4 : advanced ? 8 : 6;
  const dataCssCap = heavy ? 4 : advanced ? 8 : 5;
  const critical: PendingAsset[] = [];
  const criticalUrls = new Set<string>();
  let criticalImages = 0;
  let criticalFonts = 0;
  let criticalIcons = 0;
  let criticalDataCss = 0;
  for (const asset of allWanted) {
    if (criticalUrls.has(asset.url)) continue;
    if (heavy && asset.kind === 'image' && /\/_next\/image(?:\?|$)/i.test(asset.url)) continue;
    if (asset.kind === 'image') {
      if (criticalImages >= imageCap) continue;
      criticalImages += 1;
    } else if (asset.kind === 'font') {
      if (criticalFonts >= fontCap) continue;
      criticalFonts += 1;
    } else if (asset.kind === 'icon') {
      if (criticalIcons >= iconCap) continue;
      criticalIcons += 1;
    } else if (asset.kind === 'data' && /\.css(?:[?#]|$)/i.test(asset.url)) {
      if (criticalDataCss >= dataCssCap) continue;
      criticalDataCss += 1;
    }
    if (critical.length >= maxAssets) break;
    criticalUrls.add(asset.url);
    critical.push(asset);
  }
  const wanted = critical;
  const total = wanted.length;
  // Very large pages already carry a big HTML document. Keep the extra
  // pending-asset payload smaller there so the frame can load without
  // exhausting browser memory.
  const payloadBudget =
    snapshot.packMode === 'advanced'
      ? snapshot.html.length > 8_000_000
        ? 2_000_000
        : 34_000_000
      : 14_000_000;
  let acceptedChars = 0;
  let processed = 0;
  if (total > 0) onProgress?.({ stage: 'assets', done: 0, total });
  const dataByUrl = new Map<string, string>();
  const db = await openAssetDb();
  const cachedAssets = await readCachedAssetMap(db);
  for (const asset of wanted) {
    const cached = cachedAssets.get(asset.url) ?? readAssetMemory(asset.url);
    if (cached) {
      dataByUrl.set(asset.url, cached);
      processed += 1;
    }
  }
  if (processed > 0) onProgress?.({ stage: 'assets', done: processed, total });
  const missing = wanted.filter((asset) => !dataByUrl.has(asset.url));
  // Combine small leftovers from different kinds into the same batch.
  const batches = batchPendingAssets(missing);
  let skippedForTime = false;
  for (let index = 0; index < batches.length; index += ASSET_BATCH_CONCURRENCY) {
    if (Date.now() >= deadline) {
      skippedForTime = true;
      break;
    }
    const group = batches.slice(index, index + ASSET_BATCH_CONCURRENCY);
    const maps = await Promise.all(
      group.map(async (batch) => {
        const map = await fetchAssetBatch(snapshot.url, batch, signal, deadline);
        processed = Math.min(total, processed + batch.length);
        onProgress?.({ stage: 'assets', done: processed, total });
        return map;
      }),
    );
    const fresh: Array<{ url: string; dataUrl: string }> = [];
    for (const map of maps) {
      for (const [url, dataUrl] of map) {
        writeAssetMemory(url, dataUrl);
        if (acceptedChars + dataUrl.length > payloadBudget) continue;
        acceptedChars += dataUrl.length;
        dataByUrl.set(url, dataUrl);
        fresh.push({ url, dataUrl });
      }
    }
    writeCachedAssets(db, fresh);
    if (acceptedChars >= payloadBudget) {
      processed = total;
      onProgress?.({ stage: 'assets', done: processed, total });
      break;
    }
  }
  if (skippedForTime || Date.now() >= deadline) {
    processed = total;
    onProgress?.({ stage: 'assets', done: processed, total });
  }
  try {
    db?.close();
  } catch {
    // Nothing to close.
  }
  const stats = { ...snapshot.stats };
  let missingCount = 0;
  for (const asset of wanted) {
    const dataUrl = dataByUrl.get(asset.url);
    if (!dataUrl) {
      missingCount += 1;
      continue;
    }
    if (asset.kind === 'image') stats.images += 1;
    else if (asset.kind === 'font') stats.fonts += 1;
    else if (asset.kind === 'icon') stats.icons += 1;
  }
  // Keep one copy of each asset data URL and resolve the short tokens inside
  // the snapshot runtime. Replacing every token in CSS and HTML repeated the
  // same font or image payload many times and bloated the snapshot several
  // megabytes.
  const pendingMap: Record<string, string> = {};
  for (const asset of assets) {
    if (skippedTokens.has(asset.token)) {
      pendingMap[asset.token] = 'data:,';
      continue;
    }
    const dataUrl = dataByUrl.get(asset.url);
    if (dataUrl) pendingMap[asset.token] = dataUrl;
    else if (asset.kind === 'image' || asset.kind === 'icon') pendingMap[asset.token] = asset.url;
    else pendingMap[asset.token] = 'data:,';
  }
  const payload = JSON.stringify(pendingMap)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const boot = `<script id="wm-pending-boot">window.__wmPending=${payload};</script>`;
  // Give pending tokens an allowed, empty data: placeholder until the runtime
  // swaps in the real asset. This avoids a blocked CSP request on first parse.
  let html = snapshot.html.replace(/wm-pending-(?:asset|script)-\d+/g, (token) => `data:,${token}`);
  const marker = '<script id="wm-snapshot-runtime">';
  if (html.includes(marker)) html = html.replace(marker, () => `${boot}${marker}`);
  else if (/<head(?:\s[^>]*)?>/i.test(html)) {
    html = html.replace(/<head(?:\s[^>]*)?>/i, (match) => `${match}${boot}`);
  } else {
    html = `${boot}${html}`;
  }
  stats.bytes = new TextEncoder().encode(html).byteLength;
  const notes = [...(snapshot.notes || [])];
  const lazySkipped = allWanted.filter((asset) => !dataByUrl.has(asset.url) && (asset.kind === 'image' || asset.kind === 'icon')).length;
  if (skippedForTime) {
    notes.push('Some extra images were left to load after the page opens.');
  } else if (missingCount > 0 && lazySkipped === 0) {
    notes.push('Some extra assets did not load. Use Repack or Fetch to try again.');
  }
  return { ...snapshot, html, stats, notes, pendingAssets: [] };
}

interface PackedFrameResult {
  ok: boolean;
  html?: string;
  reason?: string;
}

/** Pack one embedded frame through Webmapper's Worker, never from this browser. */
export async function requestFramePack(
  pageUrl: string,
  frameUrl: string,
  advanced: boolean,
): Promise<PackedFrameResult> {
  const settings = readSettings();
  if (settings.lightMode || settings.iframesOff) {
    // Iframes off: skip /api/frame and any files the frame would need.
    return { ok: true, html: FRAME_OFF_PLACEHOLDER };
  }
  if (settings.offline) return { ok: false, reason: 'offline' };
  try {
    const response = await workerFetch('/api/frame', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ pageUrl, frameUrl, advanced, ignoreRobots: ignoreRobotsActive() }),
    });
    const data = (await response.json()) as PackedFrameResult;
    if (data && typeof data.ok === 'boolean') {
      // Older API frame packs do not name the Poki Google IMA failure reason.
      // Add the same clean reason to the frame runtime without a new API deploy.
      if (
        typeof data.html === 'string' &&
        data.html.includes('var bootError=wmLastRuntimeError;') &&
        !data.html.includes('/poki\\.com/i.test')
      ) {
        data.html = data.html.replace(
          'var bootError=wmLastRuntimeError;',
          "var bootError=wmLastRuntimeError;try{if(!bootError&&/poki\\.com/i.test(String(PAGE_URL||'')))bootError='IMA SDK is either not loaded from a google domain or is not a supported version.';}catch(e){}",
        );
      }
      return data;
    }
  } catch {
    // Fall through to the plain frame error card.
  }
  return { ok: false, reason: 'fetch-error' };
}

function readCachedSnapshot(cacheKey: string): CachedSnapshot | null {
  const cached = memorySnapshots.get(cacheKey);
  if (!cached) return null;
  if (Date.now() - cached.cachedAt > SNAPSHOT_MEMORY_TTL_MS) {
    memorySnapshots.delete(cacheKey);
    return null;
  }
  return cached;
}

export function injectCapturedResources(html: string, captured?: CapturedResources | null): string {
  if (!captured) return html;
  const assets = captured.assets || {};
  const scripts = captured.scripts || {};
  if (Object.keys(assets).length === 0 && Object.keys(scripts).length === 0) return html;
  const payload = JSON.stringify({ assets, scripts })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const boot = `<script id="wm-captured-boot">window.__wmCaptured=${payload};</script>`;
  const marker = '<script id="wm-snapshot-runtime">';
  if (html.includes(marker)) return html.replace(marker, `${boot}${marker}`);
  if (/<head(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(?:\s[^>]*)?>/i, (match) => `${match}${boot}`);
  }
  return `${boot}${html}`;
}

export async function requestSnapshot(
  url: string,
  force = false,
  mode: PackMode = 'standard',
  onProgress?: SnapshotProgressListener,
  cookies = '',
): Promise<SnapshotResponse> {
  const key = snapshotKey(url);
  if (!key) {
    return { ok: false, code: 'invalid_url', message: 'Add a web address to pack.', url };
  }
  const preSettings = readSettings();
  if (preSettings.offline) {
    return {
      ok: false,
      code: 'offline',
      message: 'Offline is on. This page is not saved in this browser. Turn Offline off in Settings to load it.',
      url: key,
    };
  }
  const cookieHeader = typeof cookies === 'string' ? cookies.trim().slice(0, 4000) : '';
  const personal = cookieHeader.length > 0;
  const cacheKey = `${mode}:${key}`;
  if (!force && !personal) {
    const cached = readCachedSnapshot(cacheKey);
    if (cached) return { ok: true, snapshot: cached.snapshot };
  } else if (!personal) {
    memorySnapshots.delete(cacheKey);
  }
  const inflightKey = personal ? `${cacheKey}|${cookieHeader}` : cacheKey;

  const existing = inflight.get(inflightKey);
  if (existing) return existing;

  const pending = (async (): Promise<SnapshotResponse> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 150_000);
    try {
      const ignoreRobots = ignoreRobotsActive();
      let source: Awaited<ReturnType<typeof fetchPackSource>> | null = null;
      let lastFailure: SnapshotResponse | null = null;
      for (let attempt = 0; attempt < 3 && !source; attempt += 1) {
        try {
          const next = await fetchPackSource(key, ignoreRobots, cookieHeader, controller.signal);
          if (next.ok) {
            source = next;
            break;
          }
          lastFailure = next.response;
          if (next.response.code !== 'network' && next.response.code !== 'timeout') break;
        } catch {
          lastFailure = null;
        }
        if (!source && attempt < 2) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 500 * (attempt + 1)));
        }
      }

      // A server-side refusal or rate limit is final. Only retry through the
      // browser for transport failures, never to get around a block.
      if (
        !source &&
        (!lastFailure || lastFailure.code === 'network' || lastFailure.code === 'timeout')
      ) {
        const browserCopy = await fetchPageInBrowser(key);
        if (browserCopy) {
          source = {
            ok: true,
            html: browserCopy.html,
            finalUrl: browserCopy.finalUrl,
            title: '',
            host: '',
          };
        }
      }
      if (!source) {
        if (lastFailure) return lastFailure;
        return {
          ok: false,
          code: 'network',
          message: 'Webmapper could not reach this page. Check your connection and try again.',
          url: key,
        };
      }

      const packDeadline = Date.now() + 30_000;
      const packed = await packHtmlInBrowser(
        source.html,
        source.finalUrl,
        key,
        mode === 'advanced',
        cookieHeader,
        onProgress,
        packDeadline,
      );
      if (!packed.ok) {
        return packed.url ? packed : { ...packed, url: key };
      }
      const hydrateDeadline = Math.min(packDeadline, Date.now() + 2_000);
      const hydrated = await hydratePendingAssets(packed.snapshot, controller.signal, onProgress, hydrateDeadline);
      const finalResult: SnapshotResponse = { ok: true, snapshot: hydrated };
      if (!personal) memorySnapshots.set(cacheKey, { snapshot: hydrated, cachedAt: Date.now() });
      return finalResult;
    } catch (error) {
      const aborted = error instanceof DOMException && error.name === 'AbortError';
      return {
        ok: false,
        code: aborted ? 'timeout' : 'network',
        message: aborted
          ? 'Packing this page took more than 100 seconds. Webmapper stopped waiting. Try the static reader or the live page.'
          : 'Webmapper could not reach its snapshot packer. Check your connection and try again.',
        url: key,
      };
    } finally {
      window.clearTimeout(timer);
    }
  })().finally(() => {
    inflight.delete(inflightKey);
  });

  inflight.set(inflightKey, pending);
  return pending;
}
