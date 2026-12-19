import type {
  PackMode,
  PackProgress,
  PageSnapshot,
  PendingAsset,
  SnapshotResponse,
  SnapshotStreamEvent,
} from '../../shared/types';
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
function assetBatchLimit(kind: string): number {
  if (kind === 'data') return 1;
  // The Worker accepts up to 16 assets per call; fill each call by kind.
  return 16;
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

async function driveSnapshotPacking(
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
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  let remaining = assets;
  for (let attempt = 0; attempt < 3 && remaining.length > 0 && !signal.aborted; attempt += 1) {
    if (attempt > 0) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 250 * attempt));
    }
    try {
      const response = await workerFetch('/api/fetch-assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          pageUrl,
          items: remaining.map((asset) => ({ url: asset.url, kind: asset.kind })),
        }),
        signal,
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
      // Retry this small batch below. Missing assets fall back to a blank value.
    }
    remaining = remaining.filter((asset) => !found.has(asset.url));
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
  onProgress?: SnapshotProgressListener,
): Promise<PageSnapshot> {
  const assets = snapshot.pendingAssets;
  if (!assets || assets.length === 0) return snapshot;
  // Media files are not downloaded up front. They are large and are not
  // needed to open the page; skipping them keeps the pack fast and reliable.
  // Cap the number and total payload of extra assets too: huge galleries or
  // video sites otherwise add tens of megabytes and many round trips.
  const allWanted = assets.filter((asset) => asset.kind !== 'media');
  const maxAssets = snapshot.packMode === 'advanced' ? 260 : 180;
  const wanted = allWanted.slice(0, maxAssets);
  const total = wanted.length;
  const payloadBudget = snapshot.packMode === 'advanced' ? 34_000_000 : 14_000_000;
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
  // Group by kind so mixed pending lists do not turn into many one-item calls.
  const batches: PendingAsset[][] = [];
  const kindOrder = ['image', 'font', 'icon', 'css', 'js', 'media', 'data'];
  for (const kind of kindOrder) {
    const ofKind = missing.filter((asset) => asset.kind === kind);
    if (ofKind.length === 0) continue;
    const limit = assetBatchLimit(kind);
    for (let index = 0; index < ofKind.length; index += limit) {
      batches.push(ofKind.slice(index, index + limit));
    }
  }
  const other = missing.filter((asset) => !kindOrder.includes(asset.kind));
  for (let index = 0; index < other.length; index += 16) {
    batches.push(other.slice(index, index + 16));
  }
  for (let index = 0; index < batches.length; index += ASSET_BATCH_CONCURRENCY) {
    const group = batches.slice(index, index + ASSET_BATCH_CONCURRENCY);
    const maps = await Promise.all(
      group.map(async (batch) => {
        const map = await fetchAssetBatch(snapshot.url, batch, signal);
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
  for (const [token, dataUrl] of tokenMap) pendingMap[token] = dataUrl;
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
  if (missingCount > 0) {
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
    if (data && typeof data.ok === 'boolean') return data;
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
      let result: SnapshotApiResult | null = null;
      for (let attempt = 0; attempt < 5 && !result; attempt += 1) {
        try {
          const advancedQuery = mode === 'advanced' ? '&advanced=1' : '';
          const forceQuery = force ? '&force=1' : '';
          const robotsQuery = ignoreRobotsActive() ? '&ignoreRobots=1' : '';
          const snapshotPath = `/api/snapshot?url=${encodeURIComponent(key)}${advancedQuery}${forceQuery}${robotsQuery}`;
          const snapshotHeaders: Record<string, string> = { Accept: 'application/json' };
          if (personal) snapshotHeaders['X-WM-Cookies'] = cookieHeader;
          const response = await workerFetch(snapshotPath, {
            method: 'GET',
            headers: snapshotHeaders,
            cache: 'no-store',
            signal: controller.signal,
          });
          result = await parseSnapshotStream(response, onProgress);
          if (!result && onProgress) {
            const fallback = await workerFetch(snapshotPath, {
              method: 'GET',
              headers: snapshotHeaders,
              cache: 'no-store',
              signal: controller.signal,
            });
            result = await parseSnapshotStream(fallback, onProgress);
          }
        } catch {
          result = null;
        }
        if (!result && attempt < 4) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 600 * (attempt + 1)));
        }
      }

      // A server-side block or timeout can sometimes be avoided by letting the
      // browser fetch the page itself. CORS must allow it; otherwise this
      // quietly returns the original Webmapper message.
      if (!result || (!result.ok && result.code === 'blocked')) {
        const browserCopy = await fetchPageInBrowser(key);
        if (browserCopy) {
          try {
            const posted = await workerFetch('/api/snapshot', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: onProgress ? 'application/x-ndjson' : 'application/json',
              },
              cache: 'no-store',
              body: JSON.stringify({
                url: browserCopy.finalUrl,
                requestedUrl: key,
                html: browserCopy.html,
                advanced: mode === 'advanced',
                ignoreRobots: ignoreRobotsActive(),
              }),
              signal: controller.signal,
            });
            const packed = await parseSnapshotStream(posted, onProgress);
            if (packed) result = packed;
          } catch {
            // Keep the original failure below.
          }
        }
      }

      replayProgress(result, onProgress);
      if (result && isPendingPack(result)) {
        result = await driveSnapshotPacking(result, key, controller.signal, onProgress);
      }

      if (!result) {
        return {
          ok: false,
          code: 'network',
          message: 'Webmapper lost the connection to its snapshot Worker while packing this page. Try again, use the static reader, or open the live page.',
          url: key,
        };
      }
      if (!result.ok && !result.url) result = { ...result, url: key };
      if (result.ok) {
        const hydrated = await hydratePendingAssets(result.snapshot, controller.signal, onProgress);
        const finalResult: SnapshotResponse = { ok: true, snapshot: hydrated };
        if (!personal) memorySnapshots.set(cacheKey, { snapshot: hydrated, cachedAt: Date.now() });
        return finalResult;
      }
      return result;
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
