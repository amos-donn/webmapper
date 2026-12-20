#!/usr/bin/env node
// Repeatable Interact performance harness for the 20-pass fetcher work.
//
// Opens five real targets in Webmapper Interact (App Pack mode), records load
// time, bytes, runtime request attempts, requests that leave through the
// Webmapper API, JS errors, blocked/unsupported transports, YouTube playback
// state, and a screenshot. Results go to harness-artifacts/<label>/.
//
// Usage:
//   node scripts/interact-harness.mjs --label pass1-before
//   node scripts/interact-harness.mjs --label pass1-after --base http://localhost:3000/
//   node scripts/interact-harness.mjs --label one --only forum-wp
//
// Requires Playwright + Chromium: npx playwright install chromium

import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASE = 'https://amos-donn.github.io/webmapper/';
const DEFAULT_API = 'https://webmapper-api-amos-donn.netlify.app';

// Fixed targets so every pass measures the same pages. The HN item is a
// public thread (reading needs no login; posting needs a Hacker News account).
const TARGETS = [
  {
    name: 'forum-wp',
    label: 'WordPress support thread',
    url: 'https://wordpress.org/support/topic/php-version-140/',
    loginToPost: 'WordPress.org account required to post a reply; reading needs no login.',
  },
  {
    name: 'youtube',
    label: 'YouTube watch page',
    url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
  },
  {
    name: 'news-cbs',
    label: 'CBS News article',
    url: 'https://www.cbsnews.com/news/pet-insurance-mistakes-that-could-cost-you-thousands/',
  },
  {
    name: 'nealfun',
    label: 'neal.fun game',
    url: 'https://neal.fun/asteroid-launcher/',
  },
  {
    name: 'wolframalpha',
    label: 'WolframAlpha app',
    url: 'https://www.wolframalpha.com/',
  },
];

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    base: DEFAULT_BASE,
    api: DEFAULT_API,
    label: 'run',
    out: '',
    settleMs: 12000,
    packTimeoutMs: 120000,
    youtubeUrl: '',
    headed: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--base') options.base = args[++i];
    else if (arg === '--api') options.api = args[++i];
    else if (arg === '--label') options.label = args[++i];
    else if (arg === '--out') options.out = args[++i];
    else if (arg === '--settle-ms') options.settleMs = Number(args[++i]) || 0;
    else if (arg === '--timeout-ms') options.packTimeoutMs = Number(args[++i]) || 120000;
    else if (arg === '--only') options.only = args[++i].split(',').map((s) => s.trim());
    else if (arg === '--youtube-url') options.youtubeUrl = args[++i];
    else if (arg === '--headed') options.headed = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/interact-harness.mjs [--label name] [--base url] [--api url] [--only target1,target2] [--youtube-url url] [--settle-ms ms] [--timeout-ms ms] [--out dir]');
      process.exit(0);
    }
  }
  if (!options.out) options.out = path.join(ROOT, 'harness-artifacts', options.label);
  if (!options.base.endsWith('/')) options.base += '/';
  return options;
}

// Instrumentation installed before page scripts run:
// - top frame: listen for runtime messages and custom attempts
// - snapshot frames: wrap the final fetch, XHR, WebSocket, and media APIs so
//   every network attempt is counted, including attempts served offline.
function installInstrumentation() {
  const top = (() => {
    try {
      return window === window.top;
    } catch {
      return false;
    }
  })();

  if (top) {
    window.__hmMessages = [];
    window.__hmAttempts = [];
    window.__hmFrameErrors = [];
    window.addEventListener(
      'message',
      (event) => {
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.source !== 'webmapper-snapshot-frame') return;
        if (data.type === 'hm-attempt') {
          if (window.__hmAttempts.length < 800) {
            window.__hmAttempts.push({
              kind: String(data.requestKind || data.transport || 'request'),
              url: String(data.url || ''),
              method: String(data.method || 'GET'),
              transport: String(data.transport || ''),
            });
          }
          return;
        }
        if (window.__hmMessages.length < 800) {
          window.__hmMessages.push({
            type: String(data.type || ''),
            url: typeof data.url === 'string' ? data.url : '',
            method: typeof data.method === 'string' ? data.method : '',
            transport: typeof data.transport === 'string' ? data.transport : '',
            kind: typeof data.kind === 'string' ? data.kind : '',
            reason: typeof data.reason === 'string' ? data.reason : '',
            status: typeof data.status === 'number' ? data.status : undefined,
          });
        }
      },
      true,
    );
    return;
  }

  const attempts = [];
  const reportAttempt = (entry) => {
    if (attempts.length < 600) attempts.push(entry);
    try {
      window.__hmAttempts = attempts;
    } catch {}
    try {
      parent.postMessage(
        {
          source: 'webmapper-snapshot-frame',
          type: 'hm-attempt',
          requestKind: entry.kind,
          url: entry.url,
          method: entry.method,
          transport: entry.transport,
        },
        '*',
      );
    } catch {}
  };

  // fetch: runtime assigns window.fetch = wrapper. Catch that assignment and
  // wrap the assigned function.
  try {
    let currentFetch = window.fetch;
    Object.defineProperty(window, 'fetch', {
      configurable: true,
      enumerable: true,
      get() {
        return currentFetch;
      },
      set(fn) {
        if (typeof fn !== 'function') {
          currentFetch = fn;
          return;
        }
        currentFetch = function wrappedFetch(input, init) {
          let url = '';
          let method = 'GET';
          try {
            url =
              typeof input === 'string'
                ? input
                : input && typeof input === 'object' && 'url' in input
                  ? String(input.url)
                  : String(input);
            method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
          } catch {}
          reportAttempt({ kind: 'fetch', url, method, transport: 'fetch' });
          return fn.apply(this, arguments);
        };
      },
    });
  } catch {}

  // XMLHttpRequest: wrap the FakeXHR prototype after the runtime assigns it.
  try {
    let currentXhr = window.XMLHttpRequest;
    Object.defineProperty(window, 'XMLHttpRequest', {
      configurable: true,
      enumerable: true,
      get() {
        return currentXhr;
      },
      set(Ctor) {
        currentXhr = Ctor;
        try {
          const proto = Ctor && Ctor.prototype;
          if (!proto || proto.__hmPatched) return;
          const origOpen = proto.open;
          const origSend = proto.send;
          proto.open = function harnessOpen(method, url) {
            this.__hmOpen = { method: String(method || 'GET').toUpperCase(), url: String(url || '') };
            return origOpen.apply(this, arguments);
          };
          proto.send = function harnessSend() {
            const req = this.__hmOpen || { method: 'GET', url: '' };
            reportAttempt({ kind: 'xhr', url: req.url, method: req.method, transport: 'xhr' });
            return origSend.apply(this, arguments);
          };
          proto.__hmPatched = true;
        } catch {}
      },
    });
  } catch {}

  // WebSocket: runtime assigns BlockedWS. Wrap that class.
  try {
    let currentWs = window.WebSocket;
    Object.defineProperty(window, 'WebSocket', {
      configurable: true,
      enumerable: true,
      get() {
        return currentWs;
      },
      set(Ctor) {
        if (typeof Ctor !== 'function') {
          currentWs = Ctor;
          return;
        }
        function HarnessWebSocket(url, protocols) {
          reportAttempt({
            kind: 'websocket',
            url: String(url || ''),
            method: 'GET',
            transport: 'websocket',
          });
          if (arguments.length > 1) return new Ctor(url, protocols);
          return new Ctor(url);
        }
        HarnessWebSocket.prototype = Ctor.prototype;
        for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
          try {
            HarnessWebSocket[key] = Ctor[key];
          } catch {}
        }
        currentWs = HarnessWebSocket;
      },
    });
  } catch {}

  // Media element play/load attempts (YouTube and game audio/video).
  try {
    if (window.HTMLMediaElement && HTMLMediaElement.prototype) {
      const proto = HTMLMediaElement.prototype;
      const origPlay = proto.play;
      const origLoad = proto.load;
      if (typeof origPlay === 'function') {
        proto.play = function harnessPlay() {
          let url = '';
          try {
            url = String(this.currentSrc || this.src || '');
          } catch {}
          reportAttempt({ kind: 'media', url, method: 'GET', transport: 'media-play' });
          return origPlay.apply(this, arguments);
        };
      }
      if (typeof origLoad === 'function') {
        proto.load = function harnessLoad() {
          let url = '';
          try {
            url = String(this.currentSrc || this.src || '');
          } catch {}
          reportAttempt({ kind: 'media', url, method: 'GET', transport: 'media-load' });
          return origLoad.apply(this, arguments);
        };
      }
    }
  } catch {}
}

function targetSlug(name) {
  return name.replace(/[^a-z0-9._-]+/gi, '-').toLowerCase();
}

function apiPathOf(rawUrl, apiBase) {
  try {
    const parsed = new URL(rawUrl);
    const api = new URL(apiBase);
    if (parsed.origin !== api.origin) return null;
    return parsed.pathname;
  } catch {
    return null;
  }
}

async function collectFrameState(page) {
  const frames = page.frames();
  const frameStates = [];
  for (const frame of frames) {
    if (frame === page.mainFrame()) continue;
    try {
      const state = await frame.evaluate(() => {
        const root = document.documentElement;
        const body = document.body;
        const videos = [...document.querySelectorAll('video')].map((v) => {
          let buffered = [];
          try {
            for (let i = 0; i < v.buffered.length; i += 1) {
              buffered.push([Number(v.buffered.start(i).toFixed(2)), Number(v.buffered.end(i).toFixed(2))]);
            }
          } catch {}
          return {
            src: String(v.currentSrc || v.src || '').slice(0, 260),
            paused: Boolean(v.paused),
            ended: Boolean(v.ended),
            readyState: v.readyState,
            networkState: v.networkState,
            currentTime: Number(v.currentTime.toFixed(2)),
            duration: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : null,
            videoWidth: v.videoWidth,
            videoHeight: v.videoHeight,
            buffered,
            error: v.error ? { code: v.error.code, message: v.error.message || '' } : null,
          };
        });
        const text = (body && body.innerText ? body.innerText : '').replace(/\s+/g, ' ').trim();
        return {
          url: String(location.href).slice(0, 300),
          title: String(document.title || '').slice(0, 200),
          readyState: document.readyState,
          textLength: text.length,
          textSample: text.slice(0, 260),
          htmlLength: root ? root.outerHTML.length : 0,
          images: document.querySelectorAll('img').length,
          visibleImages: [...document.querySelectorAll('img')].filter((img) => {
            const r = img.getBoundingClientRect();
            return r.width > 4 && r.height > 4 && img.complete && img.naturalWidth > 0;
          }).length,
          videos,
          canvases: document.querySelectorAll('canvas').length,
          iframes: document.querySelectorAll('iframe').length,
          blocked: Array.isArray(window.__wmBlocked) ? window.__wmBlocked.slice(0, 80) : [],
          runtimeAttempts: Array.isArray(window.__hmAttempts) ? window.__hmAttempts.slice(0, 600) : [],
          lateErrors: Array.isArray(window.__wmLateErrors) ? window.__wmLateErrors.slice(0, 20) : [],
        };
      });
      if (
        state.textLength > 0 ||
        state.images > 0 ||
        state.videos.length > 0 ||
        state.canvases > 0 ||
        state.iframes > 0 ||
        state.url.startsWith('blob:')
      ) {
        frameStates.push({ frameUrl: frame.url().slice(0, 300), ...state });
      }
    } catch {}
  }
  return frameStates;
}

async function playMediaInFrames(page, outDir, slug) {
  // Try to start any video in snapshot frames and measure whether time moves.
  const before = await collectFrameState(page);
  let videoFrames = 0;
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const hasVideo = await frame.evaluate(() => document.querySelectorAll('video').length > 0);
      if (!hasVideo) continue;
      videoFrames += 1;
      await frame.evaluate(() => {
        const v = document.querySelector('video');
        if (!v) return;
        try {
          v.muted = true;
          const p = v.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {}
      });
    } catch {}
  }
  let after = before;
  let after20 = before;
  const screenshots = {};
  if (videoFrames > 0) {
    await page.waitForTimeout(5000);
    after = await collectFrameState(page);
    const shot5 = path.join(outDir, `${slug}-play-5s.png`);
    await page.screenshot({ path: shot5, fullPage: false }).catch(() => {});
    screenshots.at5s = path.relative(ROOT, shot5);
    await page.waitForTimeout(15000);
    after20 = await collectFrameState(page);
    const shot20 = path.join(outDir, `${slug}-play-20s.png`);
    await page.screenshot({ path: shot20, fullPage: false }).catch(() => {});
    screenshots.at20s = path.relative(ROOT, shot20);
  }
  const beforeVideos = before.flatMap((f) => f.videos);
  const afterVideos = after.flatMap((f) => f.videos);
  const after20Videos = after20.flatMap((f) => f.videos);
  const playbackOf = (videos) =>
    videos.map((v, i) => ({
      beforeTime: beforeVideos[i]?.currentTime ?? null,
      afterTime: v.currentTime,
      advanced: (v.currentTime || 0) > (beforeVideos[i]?.currentTime ?? 0) + 0.05,
      readyState: v.readyState,
      paused: v.paused,
      error: v.error,
      src: v.src,
    }));
  return {
    videoFrames,
    before: beforeVideos,
    after: afterVideos,
    after20: after20Videos,
    playback: playbackOf(afterVideos),
    playback5s: playbackOf(afterVideos),
    playback20s: playbackOf(after20Videos),
    screenshots,
  };
}

async function runTarget(browser, target, options, outDir) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  await page.addInitScript(installInstrumentation);

  const apiRequests = [];
  let apiBytes = 0;
  const pendingBodyReads = [];
  const requestsById = new Map();

  page.on('request', (request) => {
    const pathname = apiPathOf(request.url(), options.api);
    if (!pathname) return;
    const record = {
      path: pathname,
      url: request.url().slice(0, 400),
      method: request.method(),
      resourceType: request.resourceType(),
      status: null,
      bytes: 0,
      failed: '',
    };
    apiRequests.push(record);
    requestsById.set(request, record);
  });
  page.on('response', (response) => {
    const record = requestsById.get(response.request());
    if (!record) return;
    record.status = response.status();
    const job = response
      .body()
      .then((body) => {
        record.bytes = body ? body.length : 0;
      })
      .catch(() => {});
    pendingBodyReads.push(job);
  });
  page.on('requestfailed', (request) => {
    const record = requestsById.get(request);
    if (record) record.failed = request.failure()?.errorText || 'failed';
  });
  let crashed = false;
  let resolveCrash = null;
  const crashWatch = new Promise((resolve) => {
    resolveCrash = resolve;
  });
  page.on('crash', () => {
    crashed = true;
    if (resolveCrash) resolveCrash('crash');
  });

  const jsErrors = [];
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Runtime.enable');
    cdp.on('Runtime.exceptionThrown', (event) => {
      const details = event.exceptionDetails || {};
      const description =
        details.exception?.description || details.text || details.exception?.value || 'exception';
      if (jsErrors.length < 80) {
        jsErrors.push({
          text: String(description).slice(0, 500),
          url: details.url || '',
          line: details.lineNumber,
          column: details.columnNumber,
          source: 'cdp',
        });
      }
    });
  } catch {}
  page.on('pageerror', (error) => {
    if (jsErrors.length < 80) jsErrors.push({ text: String(error.message || error).slice(0, 500), source: 'pageerror' });
  });

  const startedAt = Date.now();
  const result = {
    name: target.name,
    label: target.label,
    url: target.url,
    ...(target.loginToPost ? { loginToPost: target.loginToPost } : {}),
    base: options.base,
    apiBase: options.api,
    startedAt: new Date(startedAt).toISOString(),
    status: 'not-started',
    loadMs: null,
    packMs: null,
    settleMs: options.settleMs,
    totalMs: null,
    error: '',
    errorCode: '',
    errorHeading: '',
    screenshot: '',
    screenshotLooksRight: null,
    visualSummary: '',
    runtimeAttempts: 0,
    runtimeAttemptsByKind: {},
    liveRequestsAttempted: 0,
    captureRequestsAttempted: 0,
    missingAssetsAttempted: 0,
    blockedMessages: [],
    runtimeRequestsToApi: 0,
    apiRequests: 0,
    apiRequestsByPath: {},
    mediaApiCalls: 0,
    mediaApi206: 0,
    apiBytes: 0,
    apiFails: [],
    jsErrors,
    ui: {},
    frames: [],
    youtubePlayback: null,
    hostMessages: [],
    attemptRows: [],
  };

  try {
    await page.goto(options.base, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(500);

    // Open Interact from the landing screen.
    const openInteract = page.getByRole('button', { name: /open interact/i }).first();
    if ((await openInteract.count()) === 0) {
      throw new Error('Landing screen has no Open Interact button');
    }
    await openInteract.click();
    const input = page.locator('input[aria-label="Web address to pack"]');
    await input.waitFor({ state: 'visible', timeout: 15000 });
    // App Pack is the default; make sure it is selected so live fetch/XHR goes out.
    const appPack = page.locator('[data-interact-pack-mode-option="advanced"]');
    if ((await appPack.count()) > 0) {
      const pressed = await appPack.getAttribute('aria-pressed');
      if (pressed !== 'true') await appPack.click();
    }
    await input.fill(target.url);

    const packStart = Date.now();
    await page.locator('.interact-submit-btn').click();

    // Wait for player frame ready or an error state.
    const outcome = await Promise.race([
      page
        .waitForSelector('[data-interact-status="player"][data-interact-frame-ready="true"]', {
          timeout: options.packTimeoutMs,
        })
        .then(() => 'player')
        .catch(() => 'timeout'),
      page
        .waitForSelector('[data-interact-status="error"]', { timeout: options.packTimeoutMs })
        .then(() => 'error')
        .catch(() => 'timeout'),
      crashWatch,
    ]);
    if (outcome === 'crash' || crashed) {
      throw new Error('Chromium renderer crashed while packing this target');
    }
    let status = await page.locator('[data-interact-status]').first().getAttribute('data-interact-status').catch(() => null);
    if (status !== 'player' && status !== 'error') {
      status = outcome === 'timeout' ? 'timeout' : status || 'unknown';
    }
    const packMs = Date.now() - packStart;
    result.packMs = packMs;

    if (status === 'player') {
      result.loadMs = packMs;
      const frameEl = page.locator('iframe[title^="Offline snapshot of"]').first();
      if ((await frameEl.count()) > 0) {
        await frameEl.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
      }
      await page.waitForTimeout(options.settleMs);
      result.youtubePlayback = await playMediaInFrames(page, outDir, targetSlug(target.name));
      result.status = 'player';
    } else if (status === 'error') {
      result.loadMs = packMs;
      result.status = 'error';
      const errorBox = page.locator('[data-interact-error-url]').first();
      result.error = ((await errorBox.locator('p').nth(1).innerText().catch(() => '')) || '').trim().slice(0, 500);
      result.errorHeading = ((await errorBox.locator('h1').first().innerText().catch(() => '')) || '').trim().slice(0, 200);
      result.errorCode = (await page.locator('[data-interact-error-code]').first().getAttribute('data-interact-error-code').catch(() => '')) || '';
      await page.waitForTimeout(1500);
    } else {
      result.status = 'timeout';
      result.error = `No player or error state after ${options.packTimeoutMs} ms`;
      await page.screenshot({ path: path.join(outDir, `${targetSlug(target.name)}-timeout.png`) }).catch(() => {});
    }

    result.totalMs = Date.now() - startedAt;

    // Read UI help/pack details when available.
    try {
      if (result.status === 'player') {
        const help = page.locator('[data-interact-help-toggle]').first();
        if ((await help.count()) > 0) {
          await help.click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(200);
        }
      }
      result.ui = await page.evaluate(() => {
        const text = (sel) => {
          const el = document.querySelector(sel);
          return el && el.textContent ? el.textContent.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
        };
        const attr = (sel, name) => {
          const el = document.querySelector(sel);
          return el ? el.getAttribute(name) || '' : '';
        };
        return {
          status: attr('[data-interact-view]', 'data-interact-status'),
          packMode: attr('[data-interact-view]', 'data-interact-pack-mode'),
          currentUrl: attr('[data-interact-view]', 'data-interact-current-url'),
          frameReady: attr('[data-interact-view]', 'data-interact-frame-ready'),
          stats: text('[data-interact-stats]'),
          blockedCount: attr('[data-interact-blocked-count]', 'data-interact-blocked-count'),
          capturedCount: attr('[data-interact-captured-count]', 'data-interact-captured-count'),
          notes: text('[data-interact-notes]'),
          hint: text('[data-interact-hint]'),
          errorText: text('.interact-error'),
          blockedTitle: attr('[data-interact-blocked-count]', 'title'),
          address: attr('[data-interact-address]', 'data-interact-address-url'),
        };
      });
    } catch {}

    // Screenshot of the final viewport state.
    const shotPath = path.join(outDir, `${targetSlug(target.name)}.png`);
    await page.screenshot({ path: shotPath, fullPage: false }).catch(() => {});
    result.screenshot = path.relative(ROOT, shotPath);

    // Collect host-side runtime message counters and frame state.
    const host = await page
      .evaluate(() => ({
        messages: Array.isArray(window.__hmMessages) ? window.__hmMessages.slice(0, 800) : [],
        attempts: Array.isArray(window.__hmAttempts) ? window.__hmAttempts.slice(0, 800) : [],
      }))
      .catch(() => ({ messages: [], attempts: [] }));
    result.hostMessages = host.messages;

    const frames = await collectFrameState(page);
    result.frames = frames;
    const frameAttempts = frames.flatMap((f) => f.runtimeAttempts || []);
    // Combine top-frame custom attempts with attempts collected inside frames.
    const seenAttemptKeys = new Set();
    const allAttempts = [];
    for (const attempt of [...host.attempts, ...frameAttempts]) {
      const key = `${attempt.kind}|${attempt.method}|${attempt.url}`;
      if (seenAttemptKeys.has(key)) continue;
      seenAttemptKeys.add(key);
      allAttempts.push(attempt);
    }
    // Prefer the full per-frame attempt list counts when available; host gets
    // the same events through postMessage, so use host attempts for totals.
    const counted = host.attempts.length > 0 ? host.attempts : allAttempts;
    result.runtimeAttempts = counted.length;
    for (const attempt of counted) {
      const key = attempt.kind || attempt.transport || 'request';
      result.runtimeAttemptsByKind[key] = (result.runtimeAttemptsByKind[key] || 0) + 1;
    }
    result.attemptRows = counted.slice(0, 300);

    result.liveRequestsAttempted = host.messages.filter((m) => m.type === 'live-request').length;
    result.captureRequestsAttempted = host.messages.filter((m) => m.type === 'capture-request').length;
    result.missingAssetsAttempted = host.messages.filter((m) => m.type === 'missing-asset').length;
    result.blockedMessages = host.messages.filter((m) => m.type === 'blocked').slice(0, 80);
    // Page network attempts = runtime fetch/XHR/WebSocket/media attempts plus
    // asset capture and lazy missing-asset requests the runtime asks for.
    result.requestsTried = counted.length + result.captureRequestsAttempted + result.missingAssetsAttempted;

    await Promise.allSettled(pendingBodyReads);
    result.apiRequests = apiRequests.length;
    for (const record of apiRequests) {
      result.apiRequestsByPath[record.path] = (result.apiRequestsByPath[record.path] || 0) + 1;
      apiBytes += record.bytes || 0;
      if (record.failed || record.status === null || record.status >= 400) {
        result.apiFails.push({
          path: record.path,
          status: record.status,
          failed: record.failed,
          url: record.url.slice(0, 220),
        });
      }
    }
    result.apiBytes = apiBytes;
    result.apiRequestsDetail = apiRequests.slice(0, 120).map((r) => ({
      path: r.path,
      method: r.method,
      status: r.status,
      bytes: r.bytes,
      failed: r.failed,
      url: r.url.slice(0, 240),
    }));

    // User-facing API call count: live-api + fetch-assets + frame + snapshot
    // calls (everything under /api/), excluding the frame-shell document load.
    result.runtimeRequestsToApi = apiRequests.filter((r) => r.path.startsWith('/api/')).length;
    // Live-runtime calls specifically: /api/live-api, /api/fetch-assets, /api/frame.
    result.liveApiCalls = apiRequests.filter((r) => r.path === '/api/live-api').length;
    result.mediaApiCalls = apiRequests.filter((r) => r.path === '/api/media').length;
    result.mediaApi206 = apiRequests.filter((r) => r.path === '/api/media' && r.status === 206).length;
    result.fetchAssetsCalls = apiRequests.filter((r) => r.path === '/api/fetch-assets').length;
    result.frameCalls = apiRequests.filter((r) => r.path === '/api/frame').length;

    // Basic screenshot/content heuristic; the agent still views the PNGs.
    const frameText = frames.reduce((max, f) => Math.max(max, f.textLength || 0), 0);
    const frameImages = frames.reduce((sum, f) => sum + (f.visibleImages || 0), 0);
    const frameVideos = frames.reduce((sum, f) => sum + (f.videos?.length || 0), 0);
    const frameCanvases = frames.reduce((sum, f) => sum + (f.canvases || 0), 0);
    if (result.status === 'player' && result.ui?.status === 'error') {
      result.status = 'error';
      result.error = (result.ui.errorText || 'Player switched to an error state').slice(0, 500);
    }
    if (result.status === 'error') {
      result.screenshotLooksRight = false;
      result.visualSummary = `Documented refusal/error: ${result.errorHeading || result.error || 'error'} (${result.error})`;
    } else if (result.status === 'player') {
      const hasContent = frameText > 20 || frameImages > 0 || frameVideos > 0 || frameCanvases > 0;
      result.screenshotLooksRight = hasContent;
      result.visualSummary = hasContent
        ? `Player rendered: text=${frameText} chars, visibleImages=${frameImages}, videos=${frameVideos}, canvases=${frameCanvases}`
        : 'Player opened but no visible text, images, video, or canvas found in frames';
    } else {
      result.screenshotLooksRight = false;
      result.visualSummary = 'No player or documented error state';
    }
  } catch (error) {
    result.status = 'harness-error';
    result.error = String(error && error.message ? error.message : error).slice(0, 600);
    await page.screenshot({ path: path.join(outDir, `${targetSlug(target.name)}-harness-error.png`) }).catch(() => {});
  }

  await Promise.allSettled(pendingBodyReads);
  await context.close();
  return result;
}

function printSummary(results, outDir) {
  console.log(`\nInteract harness run: ${outDir}`);
  for (const r of results) {
    console.log(`\n=== ${r.name} (${r.label}) ===`);
    console.log(`URL: ${r.url}`);
    console.log(`Status: ${r.status}${r.errorCode ? ` (${r.errorCode})` : ''}; load=${r.loadMs ?? 'n/a'}ms pack=${r.packMs ?? 'n/a'}ms total=${r.totalMs ?? 'n/a'}ms`);
    if (r.error || r.errorHeading) console.log(`Error: ${r.errorHeading || ''} ${r.error || ''}`.trim().slice(0, 500));
    console.log(`Page requests tried: ${r.requestsTried ?? r.runtimeAttempts} (runtime=${r.runtimeAttempts} ${JSON.stringify(r.runtimeAttemptsByKind)} capture=${r.captureRequestsAttempted} missingAssets=${r.missingAssetsAttempted})`);
    console.log(`  live-request msgs=${r.liveRequestsAttempted} capture-request msgs=${r.captureRequestsAttempted} missing-asset msgs=${r.missingAssetsAttempted} blocked msgs=${r.blockedMessages.length}`);
    console.log(`API requests (all API origin)=${r.apiRequests} /api=${r.runtimeRequestsToApi} live-api=${r.liveApiCalls ?? 0} media=${r.mediaApiCalls ?? 0} media206=${r.mediaApi206 ?? 0} fetch-assets=${r.fetchAssetsCalls ?? 0} frame=${r.frameCalls ?? 0}`);
    console.log(`API bytes=${r.apiBytes} byPath=${JSON.stringify(r.apiRequestsByPath)}`);
    if (r.ui?.stats) console.log(`Packed UI stats: ${r.ui.stats}`);
    if (r.ui?.blockedCount) console.log(`UI blocked count: ${r.ui.blockedCount}; last: ${r.ui.blockedTitle || ''}`);
    console.log(`JS errors: ${r.jsErrors.length}`);
    if (r.youtubePlayback) {
      console.log(`YouTube/media: videoFrames=${r.youtubePlayback.videoFrames} 5s=` + JSON.stringify(r.youtubePlayback.playback5s) + ` 20s=` + JSON.stringify(r.youtubePlayback.playback20s));
      if (r.youtubePlayback.screenshots) console.log(`Playback screenshots: ${JSON.stringify(r.youtubePlayback.screenshots)}`);
    }
    console.log(`Screenshot: ${r.screenshot} | looksRight=${r.screenshotLooksRight} | ${r.visualSummary}`);
  }
}

async function main() {
  const options = parseArgs();
  const outDir = options.out;
  await mkdir(outDir, { recursive: true });
  const baseTargets = options.youtubeUrl
    ? TARGETS.map((t) => (t.name === 'youtube' ? { ...t, url: options.youtubeUrl } : t))
    : TARGETS;
  const targets = options.only
    ? baseTargets.filter((t) => options.only.includes(t.name) || options.only.includes(targetSlug(t.name)))
    : baseTargets;
  if (targets.length === 0) {
    console.error('No matching targets. Names: ' + TARGETS.map((t) => t.name).join(', '));
    process.exit(1);
  }

  const results = [];
  for (const target of targets) {
    console.log(`\n--- Running ${target.name}: ${target.url}`);
    let result = null;
    // Fresh browser per target keeps renderer memory isolated and repeats the
    // same starting state on every pass. Retry a renderer crash once because
    // the headless shell can occasionally crash on heavy pages.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const browser = await chromium.launch({
        headless: !options.headed,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
      try {
        result = await runTarget(browser, target, options, outDir);
      } finally {
        await browser.close();
      }
      if (result.status !== 'harness-error') break;
      if (attempt === 0) console.log(`    renderer crash, retrying ${target.name} once`);
    }
    results.push(result);
    console.log(
      `    -> ${result.status} load=${result.loadMs ?? '-'}ms tried=${result.requestsTried ?? '-'} api=${result.apiRequests} bytes=${result.apiBytes} jsErrors=${result.jsErrors.length}`,
    );
  }

  const summaryPath = path.join(outDir, 'summary.json');
  await writeFile(
    summaryPath,
    JSON.stringify(
      {
        label: options.label,
        base: options.base,
        api: options.api,
        ranAt: new Date().toISOString(),
        settleMs: options.settleMs,
        results,
      },
      null,
      2,
    ),
  );
  printSummary(results, outDir);
  console.log(`\nWrote ${path.relative(ROOT, summaryPath)}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
