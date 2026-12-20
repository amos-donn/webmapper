import type {
  PackMode,
  PackProgress,
  PageSnapshot,
  PendingAsset,
  SnapshotResponse,
  SnapshotStreamEvent,
} from '../../shared/types';
import { fetchPackSource, packHtmlInBrowser } from './browserPack';
import { ignoreRobotsActive } from './settings';
import { workerFetch, workerUrl } from './worker';

type SnapshotProgressListener = (progress: PackProgress) => void;

export interface CapturedResources {
  assets: Record<string, string>;
  scripts: Record<string, string>;
}

interface CachedSnapshot {
  snapshot: PageSnapshot;
  cachedAt: number;
}

interface PendingPack {
  ok: false;
  code: 'assets_pending';
  session?: unknown;
  sessionToken?: string;
  pendingCount?: number;
  message?: string;
  progress?: PackProgress[];
}

type SnapshotApiResult = SnapshotResponse | PendingPack;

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

function replayProgress(result: unknown, onProgress?: SnapshotProgressListener): void {
  if (!onProgress || !result || typeof result !== 'object') return;
  const list = (result as { progress?: unknown }).progress;
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Partial<PackProgress>;
    if (typeof entry.stage !== 'string') continue;
    onProgress({
      stage: entry.stage,
      ...(typeof entry.done === 'number' ? { done: entry.done } : {}),
      ...(typeof entry.total === 'number' ? { total: entry.total } : {}),
    });
  }
}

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

function isPendingPack(result: SnapshotApiResult): result is PendingPack {
  return !result.ok && (result as { code?: string }).code === 'assets_pending';
}

async function decodeGzipResponse(response: Response): Promise<unknown> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  let text: string;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') throw new Error('gzip unsupported');
    const body = new Response(bytes).body;
    if (!body) throw new Error('empty body');
    text = await new Response(body.pipeThrough(new DecompressionStream('gzip'))).text();
  } else {
    text = new TextDecoder().decode(bytes);
  }
  return JSON.parse(text);
}

async function parseSnapshotResult(response: Response): Promise<SnapshotApiResult | null> {
  let data: unknown;
  try {
    if (response.headers.get('x-wm-gzip') === '1' || /\bgzip\b/i.test(response.headers.get('content-encoding') ?? '')) {
      data = await decodeGzipResponse(response);
    } else {
      data = await response.json();
    }
  } catch {
    if (response.status >= 500 || (!response.ok && response.status >= 400)) {
      return {
        ok: false,
        code: 'worker',
        message:
          'The Webmapper Worker had a problem packing this page. This is not the site. Try again in a moment, use the static reader, or open the live page.',
        url: '',
      };
    }
    return null;
  }
  if (data && typeof data === 'object' && 'ok' in data) return data as SnapshotApiResult;
  if (response.status >= 500) {
    return {
      ok: false,
      code: 'worker',
      message:
        'The Webmapper Worker had a problem packing this page. This is not the site. Try again in a moment, use the static reader, or open the live page.',
      url: '',
    };
  }
  return null;
}

async function parseSnapshotStream(
  response: Response,
  onProgress?: SnapshotProgressListener,
): Promise<SnapshotApiResult | null> {
  const type = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!type.includes('application/x-ndjson') || !response.body) {
    return parseSnapshotResult(response);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let final: SnapshotApiResult | null = null;
  const handleLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    let event: SnapshotStreamEvent | null = null;
    try {
      event = JSON.parse(line) as SnapshotStreamEvent;
    } catch {
      return;
    }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'progress') {
      onProgress?.({
        stage: event.stage,
        ...(typeof event.done === 'number' ? { done: event.done } : {}),
        ...(typeof event.total === 'number' ? { total: event.total } : {}),
      });
      return;
    }
    if (event.type === 'pending') {
      final = {
        ok: false,
        code: 'assets_pending',
        session: event.session,
        sessionToken: event.sessionToken,
        pendingCount: event.pendingCount,
        message: event.message,
        ...(Array.isArray(event.progress) ? { progress: event.progress } : {}),
      };
      return;
    }
    if (event.type === 'result') final = event.response;
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
  } finally {
    reader.releaseLock();
  }
  return final;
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

// Large streamed NDJSON responses can be cut short by some edges. Switch large
// pack sessions to a plain JSON response, which is reliable at the same size.
// Large pack sessions are sent as plain JSON. Compressing them in the browser
// added a decompression copy inside the Worker that pushed big pages over its
// memory limit on the final packing round.
const GZIP_POST_MIN_CHARS = 9_000_000;

async function gzipRequestBody(text: string): Promise<Blob | null> {
  try {
    if (typeof CompressionStream === 'undefined') return null;
    const encoded = new Blob([text]);
    if (!encoded.stream) return null;
    const compressed = encoded.stream().pipeThrough(new CompressionStream('gzip'));
    const bytes = await new Response(compressed).arrayBuffer();
    return new Blob([bytes], { type: 'application/json' });
  } catch {
    return null;
  }
}

export async function driveSnapshotPacking(
  initial: SnapshotApiResult,
  url: string,
  signal: AbortSignal,
  onProgress?: SnapshotProgressListener,
): Promise<SnapshotResponse> {
  let current: SnapshotApiResult | null = initial;
  for (let round = 0; round < 32 && current && isPendingPack(current); round += 1) {
    const session = current.session;
    const sessionToken = current.sessionToken;
    if (!session && !sessionToken) break;
    const jsonBody = JSON.stringify(sessionToken ? { sessionToken } : { session });
    // Plain JSON replies are more reliable than NDJSON streams at the edge for
    // large pack sessions, so always ask for JSON here.
    const useStream = false;
    let jsonBodyOut: BodyInit = jsonBody;
    const jsonHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
    let compressedBody: Blob | null = null;
    if (!useStream && jsonBody.length >= GZIP_POST_MIN_CHARS) {
      compressedBody = await gzipRequestBody(jsonBody);
      if (compressedBody) {
        jsonBodyOut = compressedBody;
        jsonHeaders['X-WM-Encoding'] = 'gzip';
      }
    }
    let next: SnapshotApiResult | null = null;
    for (let attempt = 0; attempt < 8 && !next; attempt += 1) {
      try {
        if (useStream) {
          const response = await workerFetch('/api/snapshot-continue', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/x-ndjson',
            },
            cache: 'no-store',
            body: jsonBody,
            signal,
          });
          next = await parseSnapshotStream(response, onProgress);
        }
        if (!next) {
          const response = await workerFetch('/api/snapshot-continue', {
            method: 'POST',
            headers: {
              ...jsonHeaders,
              Accept: 'application/json',
            },
            cache: 'no-store',
            body: jsonBodyOut,
            signal,
          });
          next = await parseSnapshotStream(response, onProgress);
        }
      } catch {
        next = null;
      }
      if (!next && attempt < 7) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, Math.min(1500, 350 * (attempt + 1))));
      }
    }
    if (!next) break;
    replayProgress(next, onProgress);
    current = next;
  }
  if (!current) {
    return {
      ok: false,
      code: 'network',
      message: 'Webmapper lost the connection while packing this page. Try again or use the static reader.',
      url,
    };
  }
  if (isPendingPack(current)) {
    return {
      ok: false,
      code: 'network',
      message: 'Webmapper could not finish packing this page. Try again or use the static reader.',
      url,
    };
  }
  return current as SnapshotResponse;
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
  const allWanted = assets.filter((asset) => asset.kind !== 'media' && !/\.m?js(?:[?#]|$)/i.test(asset.url));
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
  let criticalImages = 0;
  let criticalFonts = 0;
  let criticalIcons = 0;
  let criticalDataCss = 0;
  for (const asset of allWanted) {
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
    const cached = cachedAssets.get(asset.url);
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
  const tokenMap = new Map<string, string>();
  const stats = { ...snapshot.stats };
  let missingCount = 0;
  for (const asset of wanted) {
    const dataUrl = dataByUrl.get(asset.url);
    tokenMap.set(asset.token, dataUrl ?? 'data:,');
    if (!dataUrl) {
      missingCount += 1;
      continue;
    }
    if (asset.kind === 'image') stats.images += 1;
    else if (asset.kind === 'font') stats.fonts += 1;
    else if (asset.kind === 'icon') stats.icons += 1;
  }
  for (const asset of assets) {
    if (asset.kind === 'media') tokenMap.set(asset.token, 'data:,');
  }
  // Keep one copy of each asset data URL and resolve the short tokens inside
  // the snapshot runtime. Replacing every token in CSS and HTML repeated the
  // same font or image payload many times and bloated the snapshot several
  // megabytes.
  const pendingMap: Record<string, string> = {};
  for (const asset of assets) {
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

export interface PackedFrameResult {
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
