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
import { createHash } from 'node:crypto';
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
  {
    name: 'wiki-article',
    label: 'Wikipedia article',
    url: 'https://en.wikipedia.org/wiki/Web_browser',
  },
  {
    name: 'github-repo',
    label: 'GitHub repository page',
    url: 'https://github.com/facebook/react',
  },
  {
    name: 'reddit-thread',
    label: 'Reddit thread',
    url: 'https://www.reddit.com/r/AskReddit/comments/7ea62c/husbands_of_reddit_what_was_your_im_so_gonna/',
  },
  {
    name: 'docs-react',
    label: 'React docs site',
    url: 'https://react.dev/learn',
  },
  {
    name: 'store-amazon',
    label: 'Online store product page (Amazon)',
    url: 'https://www.amazon.com/dp/B07XJ8C8F5',
  },
  {
    name: 'news-bbc',
    label: 'BBC News home page',
    url: 'https://www.bbc.com/news',
  },
  {
    name: 'shop-amazon-search',
    label: 'Amazon mechanical keyboard search results',
    url: 'https://www.amazon.com/s?k=mechanical+keyboard',
  },
  {
    name: 'gov-usagov',
    label: 'USA.gov passport information page',
    url: 'https://www.usa.gov/passport',
  },
  {
    name: 'docs-mdn-fetch',
    label: 'MDN Fetch API reference',
    url: 'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API',
  },
  {
    name: 'app-windy',
    label: 'Windy weather map app',
    url: 'https://www.windy.com/',
  },
  {
    name: 'app-espn',
    label: 'ESPN sports app home page',
    url: 'https://www.espn.com/',
  },
  {
    name: 'app-lastfm',
    label: 'Last.fm music app home page',
    url: 'https://www.last.fm/',
  },
  {
    name: 'uni-harvard',
    label: 'Harvard University home page',
    url: 'https://www.harvard.edu/',
  },
  {
    name: 'video-vimeo',
    label: 'Vimeo video page',
    url: 'https://vimeo.com/76979871',
  },
  {
    name: 'travel-kayak',
    label: 'Kayak flight search page',
    url: 'https://www.kayak.com/flights',
  },
  {
    name: 'forum-hn-many',
    label: 'Hacker News thread with many posts',
    url: 'https://news.ycombinator.com/item?id=50961166',
  },
  {
    name: 'spa-reactrouter',
    label: 'React Router SPA docs with client routing',
    url: 'https://reactrouter.com/',
  },
  {
    name: 'gov-irs-form',
    label: 'IRS Form W-9 page',
    url: 'https://www.irs.gov/forms-pubs/about-form-w-9',
  },
  {
    name: 'news-independent-home',
    label: 'The Independent news homepage',
    url: 'https://www.independent.co.uk/',
  },
  {
    name: 'saas-hubspot-login',
    label: 'HubSpot dashboard login',
    url: 'https://app.hubspot.com/login',
  },
  {
    name: 'wiki-arch-links',
    label: 'Arch Wiki main page',
    url: 'https://wiki.archlinux.org/title/Main_page',
  },
  {
    name: 'gallery-nasa',
    label: 'NASA image gallery',
    url: 'https://images.nasa.gov/',
  },
  {
    name: 'news-aljazeera-home',
    label: 'Al Jazeera international news homepage',
    url: 'https://www.aljazeera.com/',
  },
  {
    name: 'ticket-eventbrite-home',
    label: 'Eventbrite event booking page',
    url: 'https://www.eventbrite.com/',
  },
  {
    name: 'docs-python-search',
    label: 'Python docs library index with search',
    url: 'https://docs.python.org/3/library/index.html',
  },
  {
    name: 'gov-usagov-benefits',
    label: 'USA.gov government benefits page',
    url: 'https://www.usa.gov/benefits',
  },
  {
    name: 'photo-commons-gallery',
    label: 'Wikimedia Commons photo gallery',
    url: 'https://commons.wikimedia.org/wiki/Main_Page',
  },
  {
    name: 'weather-nws',
    label: 'National Weather Service home page',
    url: 'https://www.weather.gov/',
  },
  {
    name: 'library-loc',
    label: 'Library of Congress home page',
    url: 'https://www.loc.gov/',
  },
  {
    name: 'science-noaa',
    label: 'NOAA science and weather home page',
    url: 'https://www.noaa.gov/',
  },
  {
    name: 'history-archives',
    label: 'U.S. National Archives home page',
    url: 'https://www.archives.gov/',
  },
  {
    name: 'parks-nps',
    label: 'National Park Service home page',
    url: 'https://www.nps.gov/index.htm',
  },
  {
    name: 'uni-mit',
    label: 'MIT home page',
    url: 'https://www.mit.edu/',
  },
  {
    name: 'news-guardian',
    label: 'The Guardian international news home page',
    url: 'https://www.theguardian.com/international',
  },
  {
    name: 'museum-artic',
    label: 'Art Institute of Chicago home page',
    url: 'https://www.artic.edu/',
  },
  {
    name: 'gov-epa',
    label: 'U.S. EPA home page',
    url: 'https://www.epa.gov/',
  },
  {
    name: 'health-who',
    label: 'World Health Organization home page',
    url: 'https://www.who.int/',
  },
  {
    name: 'media-pbs',
    label: 'PBS home page',
    url: 'https://www.pbs.org/',
  },
  {
    name: 'org-un',
    label: 'United Nations home page',
    url: 'https://www.un.org/en/',
  },
  {
    name: 'org-redcross',
    label: 'American Red Cross home page',
    url: 'https://www.redcross.org/',
  },
  {
    name: 'science-usgs',
    label: 'USGS home page',
    url: 'https://www.usgs.gov/',
  },
  {
    name: 'uni-stanford',
    label: 'Stanford University home page',
    url: 'https://www.stanford.edu/',
  },
  {
    name: 'gov-state',
    label: 'U.S. Department of State home page',
    url: 'https://www.state.gov/',
  },
  {
    name: 'gov-energy',
    label: 'U.S. Department of Energy home page',
    url: 'https://www.energy.gov/',
  },
  {
    name: 'gov-whitehouse',
    label: 'The White House home page',
    url: 'https://www.whitehouse.gov/',
  },
  {
    name: 'edu-berkeley',
    label: 'UC Berkeley home page',
    url: 'https://www.berkeley.edu/',
  },
  {
    name: 'edu-mit-ocw',
    label: 'MIT OpenCourseWare home page',
    url: 'https://ocw.mit.edu/',
  },
  {
    name: 'edu-brown',
    label: 'Brown University home page',
    url: 'https://www.brown.edu/',
  },
  {
    name: 'edu-cornell',
    label: 'Cornell University home page',
    url: 'https://www.cornell.edu/',
  },
  {
    name: 'gov-nih',
    label: 'National Institutes of Health home page',
    url: 'https://www.nih.gov/',
  },
  {
    name: 'edu-yale',
    label: 'Yale University home page',
    url: 'https://www.yale.edu/',
  },
  {
    name: 'science-sciam',
    label: 'Scientific American home page',
    url: 'https://www.scientificamerican.com/',
  },
  {
    name: 'gov-uspto',
    label: 'U.S. Patent and Trademark Office home page',
    url: 'https://www.uspto.gov/',
  },
  {
    name: 'gov-dol',
    label: 'U.S. Department of Labor home page',
    url: 'https://www.dol.gov/',
  },
  {
    name: 'edu-notredame',
    label: 'University of Notre Dame home page',
    url: 'https://www.nd.edu/',
  },
  {
    name: 'gov-cdc',
    label: 'Centers for Disease Control and Prevention home page',
    url: 'https://www.cdc.gov/',
  },
  {
    name: 'science-nhm',
    label: 'Natural History Museum home page',
    url: 'https://www.nhm.ac.uk/',
  },
  {
    name: 'edu-virginia',
    label: 'University of Virginia home page',
    url: 'https://www.virginia.edu/',
  },
  {
    name: 'gov-sba',
    label: 'U.S. Small Business Administration home page',
    url: 'https://www.sba.gov/',
  },
  {
    name: 'edu-purdue',
    label: 'Purdue University home page',
    url: 'https://www.purdue.edu/',
  },
  {
    name: 'edu-wisc',
    label: 'University of Wisconsin-Madison home page',
    url: 'https://www.wisc.edu/',
  },
  {
    name: 'health-nhs',
    label: 'National Health Service home page',
    url: 'https://www.nhs.uk/',
  },
  {
    name: 'edu-cmu',
    label: 'Carnegie Mellon University home page',
    url: 'https://www.cmu.edu/',
  },
  {
    name: 'edu-psu',
    label: 'Penn State University home page',
    url: 'https://www.psu.edu/',
  },
  {
    name: 'docs-git',
    label: 'Git documentation',
    url: 'https://git-scm.com/docs',
  },
  {
    name: 'docs-typescript',
    label: 'TypeScript documentation',
    url: 'https://www.typescriptlang.org/docs/',
  },
  {
    name: 'health-clevelandclinic',
    label: 'Cleveland Clinic home page',
    url: 'https://my.clevelandclinic.org/',
  },

];

const GAME_TARGETS = [
  {
    name: 'game-poki',
    label: 'Poki 2048 game',
    url: 'https://poki.com/en/g/2048',
    game: {
      keys: ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown'],
      clicks: 4,
      titleRe: /2048/i,
    },
  },
  {
    name: 'game-opengame',
    label: 'OpenGame: Shadewalk',
    url: 'https://opengame.io/g/bgwqbjpu4r',
    game: {
      keys: ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight', 'w', 'a', 's', 'd'],
      clicks: 4,
      titleRe: /Shadewalk/i,
    },
  },
  {
    name: 'game-2048',
    label: '2048 on its own site',
    url: 'https://play2048.co/',
    game: {
      keys: ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowUp'],
      clicks: 2,
      titleRe: /2048/i,
    },
  },
  {
    name: 'game-webgl',
    label: 'Ponggers WebGL 3D pong game',
    url: 'https://marcells.github.io/ponggers/index.html',
    game: {
      keys: ['q', 'a', 'ArrowUp', 'ArrowDown', 'q', 'a', 'ArrowUp', 'ArrowDown'],
      clicks: 2,
      titleRe: /Ponggers/i,
    },
  },
  {
    name: 'game-browserracer',
    label: 'Browser Racer 3D WebGL racing',
    url: 'https://browserracer.com/',
    game: {
      keys: ['ArrowUp', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowUp'],
      clicks: 2,
      titleRe: /Browser Racer/i,
      startDelayMs: 12000,
      waitForStartMs: 18000,
      startTextRe: /enter race|practice/i,
      durationMs: 4000,
      maxSteps: 3,
    },
  },
  {
    name: 'game-marble',
    label: 'Marble Maze WebGL 3D game',
    url: 'https://freetoolonline.com/games/marble-maze.html',
    game: {
      keys: ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight', 'h', 'j', 'k', 'l'],
      clicks: 3,
      titleRe: /Marble Maze/i,
    },
  },
  {
    name: 'game-poki-snake',
    label: 'Poki Snacky Snake game',
    url: 'https://poki.com/en/g/snacky-snake',
    game: {
      keys: ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'w', 'a', 's', 'd'],
      clicks: 3,
      titleRe: /Snacky Snake/i,
    },
  },
  {
    name: 'game-opengame-mech',
    label: 'OpenGame: Mech Melee',
    url: 'https://opengame.io/g/bjaqybvegw',
    game: {
      keys: ['d', 'j', 'a', 'k', 'w', 'l', ' ', 'Shift'],
      clicks: 4,
      titleRe: /Mech Melee/i,
    },
  },
  {
    name: 'game-webgl-snake',
    label: '3D Snake WebGL game',
    url: 'https://manavdahra.github.io/blog/snake-game/index.html',
    game: {
      keys: ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowRight'],
      clicks: 3,
      titleRe: /Snake/i,
    },
  },
];

const CALL_TYPE_TARGET = {
  name: 'call-types',
  label: 'Call-type audit (synthetic calls inside the snapshot frame)',
  url: 'https://example.com/',
  callTypeAudit: true,
};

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
    mapFullPage: false,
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
    else if (arg === '--map-full-page') options.mapFullPage = true;
    else if (arg === '--headed') options.headed = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/interact-harness.mjs [--label name] [--base url] [--api url] [--only target1,target2|games] [--youtube-url url] [--settle-ms ms] [--timeout-ms ms] [--out dir] [--map-full-page]');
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

  // navigator.sendBeacon: runtime replaces this stub; catch the assignment.
  try {
    let currentBeacon = typeof navigator.sendBeacon === 'function' ? navigator.sendBeacon.bind(navigator) : null;
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      enumerable: true,
      get() {
        return function harnessSendBeacon(url, data) {
          reportAttempt({ kind: 'beacon', url: String(url || ''), method: 'POST', transport: 'beacon' });
          if (!currentBeacon) return false;
          return currentBeacon(url, data);
        };
      },
      set(fn) {
        currentBeacon = typeof fn === 'function' ? fn.bind(navigator) : null;
      },
    });
  } catch {}

  // EventSource: runtime assigns WMEventSource. Wrap that class.
  try {
    let currentEs = window.EventSource;
    Object.defineProperty(window, 'EventSource', {
      configurable: true,
      enumerable: true,
      get() {
        return currentEs;
      },
      set(Ctor) {
        if (typeof Ctor !== 'function') {
          currentEs = Ctor;
          return;
        }
        function HarnessEventSource(url, options) {
          reportAttempt({ kind: 'eventsource', url: String(url || ''), method: 'GET', transport: 'eventsource' });
          if (arguments.length > 1) return new Ctor(url, options);
          return new Ctor(url);
        }
        HarnessEventSource.prototype = Ctor.prototype;
        for (const key of ['CONNECTING', 'OPEN', 'CLOSED']) {
          try {
            HarnessEventSource[key] = Ctor[key];
          } catch {}
        }
        currentEs = HarnessEventSource;
      },
    });
  } catch {}

  // Form submit attempts: record the method and action before the runtime
  // handler intercepts the event.
  try {
    window.addEventListener(
      'submit',
      (event) => {
        const form = event.target;
        if (!form || String(form.tagName || '').toLowerCase() !== 'form') return;
        let action = '';
        let method = 'GET';
        try {
          action = String(form.getAttribute('action') || location.href || '');
          method = String(form.getAttribute('method') || 'GET').toUpperCase();
        } catch {}
        reportAttempt({ kind: 'form-submit', url: action, method, transport: 'form' });
      },
      true,
    );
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


function hashBuffer(buffer) {
  return createHash('sha1').update(buffer).digest('hex').slice(0, 16);
}

async function collectGameStates(page) {
  const states = [];
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const state = await frame.evaluate(() => {
        const visible = (el) => {
          try {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return r.width > 4 && r.height > 4 && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.05;
          } catch {
            return false;
          }
        };
        const canvases = [...document.querySelectorAll('canvas')].map((c, index) => {
          const r = c.getBoundingClientRect();
          let ctxType = '';
          let ctxOk = null;
          try {
            const recs = Array.isArray(window.__wmCanvasContexts) ? window.__wmCanvasContexts : [];
            const hit = recs.find((x) => x && x.canvasIndex === index);
            if (hit) {
              ctxType = String(hit.type || '');
              ctxOk = hit.ok === true;
            }
          } catch {}
          return {
            index,
            width: c.width,
            height: c.height,
            cssWidth: Math.round(r.width),
            cssHeight: Math.round(r.height),
            visible: visible(c),
            ctxType,
            ctxOk,
          };
        });
        let audio = [];
        try {
          audio = (Array.isArray(window.__wmAudioContexts) ? window.__wmAudioContexts : []).map((ctx) => ({
            state: String(ctx.state || ''),
            sampleRate: Number(ctx.sampleRate) || 0,
            type: String(ctx.__wmKind || 'AudioContext'),
          }));
        } catch {}
        const text = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\s+/g, ' ').trim();
        return {
          url: String(location.href).slice(0, 240),
          title: String(document.title || '').slice(0, 160),
          textLength: text.length,
          textSample: text.slice(0, 240),
          canvases,
          canvasContexts: Array.isArray(window.__wmCanvasContexts) ? window.__wmCanvasContexts.slice(0, 20) : [],
          audio,
          pointerLock: Boolean(document.pointerLockElement),
          fullscreen: Boolean(document.fullscreenElement),
          activeTag: document.activeElement ? document.activeElement.tagName : '',
          webgl: (() => {
            try {
              const c = document.createElement('canvas');
              const gl = c.getContext('webgl2') || c.getContext('webgl');
              return Boolean(gl);
            } catch {
              return false;
            }
          })(),
        };
      });
      let depth = 0;
      let parent = frame.parentFrame();
      while (parent) {
        depth += 1;
        parent = parent.parentFrame();
      }
      states.push({ frame, depth, ...state });
    } catch {}
  }
  return states;
}

const GAME_ERROR_RE = /that did not load|crashed offline|could not load|something on our side failed|unpackable|captcha|human verification|access denied/i;
function errorPatternTest(text) {
  return GAME_ERROR_RE.test(String(text || ''));
}

function chooseGameState(states, game) {
  let best = null;
  let bestScore = -1;
  for (const state of states) {
    const visibleCanvases = (state.canvases || []).filter((c) => c.visible && c.cssWidth >= 48 && c.cssHeight >= 48);
    const canvasArea = visibleCanvases.reduce((sum, c) => sum + c.cssWidth * c.cssHeight, 0);
    let score = canvasArea;
    if (game && game.titleRe) {
      try {
        const title = String(state.title || '').trim();
        if (game.titleRe.test(`${title} ${state.textSample} ${state.url}`)) score += 12000;
        if (title && game.titleRe.test(title) && !/[-|•—–:]/.test(title)) score += 20000;
      } catch {}
    }
    score += (state.depth || 0) * 6000;
    score += Math.min(state.textLength || 0, 300);
    if (visibleCanvases.length > 0) score += 4000;
    if (state.url.startsWith('blob:')) score += 500;
    if (score > bestScore) {
      bestScore = score;
      best = state;
    }
  }
  return best;
}

async function runGameCheck(page, target, outDir, jsErrors) {
  const slug = targetSlug(target.name);
  const game = target.game || {};
  const cfgKeys = game.keys && game.keys.length ? game.keys : ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '];
  const durationMs = Number(game.durationMs) || 15000;
  const maxSteps = Number(game.maxSteps) || 999;
  const screenshots = {};
  const startClicked = [];

  // Wait for the game frame to finish loading, then click a visible Play / Start / Race control.
  const startRe = game.startTextRe || /^(play|play now|start|start game|play game|start racing|enter race|practice|race|run|go|click to play|tap to play)$/i;
  const findStartControl = async () => {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      try {
        const controls = frame.locator('button, a[role="button"], [role="button"], button[type="submit"]');
        const count = await controls.count();
        for (let i = 0; i < Math.min(count, 50); i += 1) {
          const el = controls.nth(i);
          const info = await el
            .evaluate((node) => {
              const r = node.getBoundingClientRect();
              const cs = getComputedStyle(node);
              return {
                text: String(node.innerText || node.getAttribute('aria-label') || node.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 50),
                visible: r.width > 4 && r.height > 4 && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.05,
                x: r.x,
                y: r.y,
                w: r.width,
                h: r.height,
              };
            })
            .catch(() => null);
          if (!info || !info.visible || !startRe.test(info.text)) continue;
          return { el, ...info };
        }
        // Menu controls can be plain div/span elements; use a text locator for them.
        const textLoc = frame.getByText(startRe).first();
        if (await textLoc.count().catch(() => 0)) {
          const box = await textLoc.boundingBox().catch(() => null);
          const txt = String(await textLoc.innerText().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 50);
          if (box && box.width > 4 && box.height > 4 && startRe.test(txt)) return { el: textLoc, text: txt, x: box.x, y: box.y, w: box.width, h: box.height };
        }
      } catch {}
    }
    return null;
  };

  let states = await collectGameStates(page);
  let chosen = chooseGameState(states, game);
  let startCtl = null;
  const waitForStartMs = Number(game.waitForStartMs) || 0;
  const startWaitBegin = Date.now();
  while (waitForStartMs > 0 && !startCtl && Date.now() - startWaitBegin < waitForStartMs) {
    startCtl = await findStartControl();
    if (startCtl) break;
    await page.waitForTimeout(700);
  }
  for (let wait = 0; wait < 32 && !startCtl; wait += 1) {
    states = await collectGameStates(page);
    chosen = chooseGameState(states, game);
    startCtl = await findStartControl();
    const txt = chosen ? String(chosen.textSample || '') : '';
    const loading = /^\s*(loading|opening)\b/i.test(txt) || /\bloading the game\b/i.test(txt);
    const hasBigCanvas = Boolean(chosen && (chosen.canvases || []).some((c) => c.visible && c.cssWidth >= 120 && c.cssHeight >= 120));
    if (startCtl) break;
    if (!loading && (hasBigCanvas || txt.length > 40)) break;
    if (errorPatternTest(txt)) break;
    await page.waitForTimeout(700);
  }
  if (startCtl) {
    // Locator click uses real mouse input at the control coordinates inside its iframe.
    let clicked = false;
    try {
      await startCtl.el.click({ timeout: 3000 });
      clicked = true;
    } catch {}
    startClicked.push(clicked ? startCtl.text : `${startCtl.text} (mouse retry)`);
    await page.waitForTimeout(500);
    const stillThere = await startCtl.el
      .evaluate((node) => {
        const r = node.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && node.isConnected;
      })
      .catch(() => false);
    if (stillThere && !clicked) {
      await startCtl.el.evaluate((node) => { try { node.click(); } catch {} }).catch(() => {});
      startClicked.push(`${startCtl.text} (DOM)`);
    }
    const startDelay = Number(game.startDelayMs) || 1800;
    await page.waitForTimeout(startDelay);
  } else if (startClicked.length > 0) {
    await page.waitForTimeout(1400);
  }

  // Wait a short time for a lazy game frame (OpenGame / Poki) to appear.
  for (let i = 0; i < 40; i += 1) {
    const hasBigCanvas = chosen && (chosen.canvases || []).some((c) => c.visible && c.cssWidth >= 120 && c.cssHeight >= 120);
    if (hasBigCanvas) break;
    if (errorPatternTest(chosen ? chosen.textSample : '')) break;
    await page.waitForTimeout(600);
    states = await collectGameStates(page);
    chosen = chooseGameState(states, game);
  }

  let canvasLoc = null;
  let box = null;
  if (chosen) {
    const visibleCanvases = (chosen.canvases || []).filter((c) => c.visible).sort((a, b) => b.cssWidth * b.cssHeight - a.cssWidth * a.cssHeight);
    if (visibleCanvases.length > 0) {
      canvasLoc = chosen.frame.locator('canvas').nth(visibleCanvases[0].index);
      box = await canvasLoc.boundingBox().catch(() => null);
    }
    if (!box) {
      try {
        const frameEl = await chosen.frame.frameElement();
        box = await frameEl.boundingBox();
      } catch {}
    }
  }
  const viewport = page.viewportSize() || { width: 1280, height: 900 };
  const safeBox = box && box.width > 8 && box.height > 8 ? box : { x: 40, y: 120, width: viewport.width - 80, height: viewport.height - 160 };

  const clickAt = async (dx, dy) => {
    const x = Math.max(2, Math.min(viewport.width - 3, safeBox.x + safeBox.width / 2 + dx * safeBox.width));
    const y = Math.max(2, Math.min(viewport.height - 3, safeBox.y + safeBox.height / 2 + dy * safeBox.height));
    await page.mouse.move(x, y).catch(() => {});
    await page.mouse.click(x, y).catch(() => {});
    return { x: Math.round(x), y: Math.round(y) };
  };

  // First real click focuses the game frame and unlocks audio if the game needs it.
  let clicksSent = 0;
  let keysSent = 0;
  let mouseMoves = 0;
  const firstClick = await clickAt(0, 0);
  clicksSent += 1;
  if (chosen) await chosen.frame.evaluate(() => { try { window.focus(); } catch {} }).catch(() => {});
  await page.waitForTimeout(400);

  states = await collectGameStates(page);
  chosen = chooseGameState(states, game) || chosen;
  const audioStart = states.flatMap((st) => (st.audio || []).map((a) => ({ ...a, frame: st.url })));
  const startPageBuf = await page.screenshot({ fullPage: false }).catch(() => Buffer.from(''));
  const startPagePath = path.join(outDir, `${slug}-game-start.png`);
  if (startPageBuf.length > 0) await writeFile(startPagePath, startPageBuf);
  screenshots.start = path.relative(ROOT, startPagePath);
  let startCanvasBuf = null;
  if (canvasLoc) {
    startCanvasBuf = await canvasLoc.screenshot({ timeout: 5000 }).catch(() => null);
    if (startCanvasBuf && startCanvasBuf.length > 0) {
      const p = path.join(outDir, `${slug}-game-start-canvas.png`);
      await writeFile(p, startCanvasBuf);
      screenshots.startCanvas = path.relative(ROOT, p);
    }
  }
  const startText = chosen ? chosen.textSample : '';

  // Real keyboard and mouse input for about 15 seconds inside the focused frame.
  const loopStart = Date.now();
  let step = 0;
  while (Date.now() - loopStart < durationMs && step < maxSteps) {
    const key = cfgKeys[step % cfgKeys.length];
    const hold = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' '].includes(key) ? 300 : 180;
    try {
      const race = (promise, ms) =>
        Promise.race([promise.catch(() => {}), new Promise((resolve) => setTimeout(resolve, ms))]);
      await race(page.keyboard.down(key), 650);
      await page.waitForTimeout(hold);
      await race(page.keyboard.up(key), 650);
      keysSent += 1;
    } catch {}
    if (step % 2 === 0) {
      const dx = step % 4 === 0 ? -0.22 : 0.22;
      const dy = step % 6 === 0 ? -0.18 : 0.18;
      const x = Math.max(2, Math.min(viewport.width - 3, safeBox.x + safeBox.width / 2 + dx * safeBox.width));
      const y = Math.max(2, Math.min(viewport.height - 3, safeBox.y + safeBox.height / 2 + dy * safeBox.height));
      await page.mouse.move(x, y).catch(() => {});
      mouseMoves += 1;
    }
    if (step % 3 === 2) {
      await clickAt(step % 6 === 2 ? 0.2 : -0.2, step % 9 === 2 ? 0.16 : -0.16);
      clicksSent += 1;
      await page.waitForTimeout(140);
    }
    step += 1;
    const remaining = durationMs - (Date.now() - loopStart);
    if (remaining <= 0) break;
    await page.waitForTimeout(Math.min(220, remaining));
  }
  await page.waitForTimeout(300);

  states = await collectGameStates(page);
  const finalChosen = chooseGameState(states, game) || chosen;
  const endPageBuf = await page.screenshot({ fullPage: false }).catch(() => Buffer.from(''));
  const endPagePath = path.join(outDir, `${slug}-game-15s.png`);
  if (endPageBuf.length > 0) await writeFile(endPagePath, endPageBuf);
  screenshots.end = path.relative(ROOT, endPagePath);
  let endCanvasBuf = null;
  if (canvasLoc) {
    endCanvasBuf = await canvasLoc.screenshot({ timeout: 5000 }).catch(() => null);
    if (endCanvasBuf && endCanvasBuf.length > 0) {
      const p = path.join(outDir, `${slug}-game-15s-canvas.png`);
      await writeFile(p, endCanvasBuf);
      screenshots.endCanvas = path.relative(ROOT, p);
    }
  }
  const pageChanged = startPageBuf.length > 0 && endPageBuf.length > 0 && !startPageBuf.equals(endPageBuf);
  const canvasChanged = Boolean(startCanvasBuf && endCanvasBuf && !startCanvasBuf.equals(endCanvasBuf));
  const changed = pageChanged || canvasChanged;
  const endText = finalChosen ? String(finalChosen.textSample || '') : '';
  const textChanged = endText !== startText;
  const audioEnd = states.flatMap((st) => (st.audio || []).map((a) => ({ ...a, frame: st.url })));
  const allAudio = [...audioStart, ...audioEnd];
  const audioRunning = allAudio.some((a) => a.state === 'running');
  const canvasStates = finalChosen ? finalChosen.canvases : [];
  const visibleCanvases = canvasStates.filter((c) => c.visible);
  const hasCanvas = visibleCanvases.length > 0;
  const gameErrorShown = errorPatternTest(endText) || errorPatternTest(finalChosen ? finalChosen.title : '');
  const pass = !gameErrorShown && changed && keysSent >= 3 && (hasCanvas ? (canvasChanged || textChanged) : textChanged);
  const result = {
    status: pass ? 'pass' : 'fail',
    changed,
    pageChanged,
    canvasChanged,
    keysSent,
    clicksSent,
    mouseMoves,
    durationMs: Date.now() - loopStart,
    hasCanvas,
    canvas: visibleCanvases.slice(0, 4),
    canvasContexts: finalChosen ? finalChosen.canvasContexts : [],
    webgl: Boolean(finalChosen && finalChosen.webgl),
    pointerLock: Boolean(finalChosen && finalChosen.pointerLock),
    fullscreen: Boolean(finalChosen && finalChosen.fullscreen),
    audio: {
      created: allAudio.length > 0,
      started: audioRunning,
      start: audioStart,
      end: audioEnd,
    },
    startClicked,
    focusActiveTag: finalChosen ? finalChosen.activeTag : '',
    frameUrl: finalChosen ? finalChosen.url : '',
    frameTitle: finalChosen ? finalChosen.title : '',
    frameDepth: finalChosen ? finalChosen.depth : 0,
    startText: startText.slice(0, 200),
    endText: endText.slice(0, 200),
    textChanged,
    startHash: startPageBuf.length ? hashBuffer(startPageBuf) : '',
    endHash: endPageBuf.length ? hashBuffer(endPageBuf) : '',
    canvasStartHash: startCanvasBuf && startCanvasBuf.length ? hashBuffer(startCanvasBuf) : '',
    canvasEndHash: endCanvasBuf && endCanvasBuf.length ? hashBuffer(endCanvasBuf) : '',
    firstClick,
    screenshots,
    jsErrorsAtGame: jsErrors.length,
    error: pass ? '' : gameErrorShown ? 'Game frame showed an error or refusal page' : !chosen ? 'No snapshot frame with game content found' : !changed ? 'Screenshot did not change after keyboard and mouse input' : !(hasCanvas ? (canvasChanged || textChanged) : textChanged) ? 'Game frame content did not change after input' : 'Not enough input sent',
  };
  return result;
}

async function runCallTypeAudit(frame) {
  return await frame.evaluate(async () => {
    const out = {};
    const H = 'https://httpbingo.org/anything/';
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const parseJson = (text) => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    };
    const waitFor = async (fn, ms = 10000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try {
          const value = fn();
          if (value) return value;
        } catch {}
        await sleep(80);
      }
      return null;
    };
    const rec = (key, pass, detail, extra) => {
      out[key] = Object.assign({ pass: Boolean(pass), detail: String(detail || '').slice(0, 200) }, extra || {});
    };

    try {
      const r = await fetch(H + 'fetch-json', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wm: 'pass3-fetch-json' }),
      });
      const text = await r.text();
      const j = parseJson(text);
      rec('fetchJson', r.ok && j && j.method === 'POST' && j.json && j.json.wm === 'pass3-fetch-json', 'status=' + r.status, { status: r.status });
    } catch (error) {
      rec('fetchJson', false, String(error));
    }

    try {
      const r = await fetch(H + 'fetch-form', {
        method: 'POST',
        body: new URLSearchParams({ wm: 'pass3-fetch-form' }),
      });
      const text = await r.text();
      const j = parseJson(text);
      const formWm = j && j.form && (Array.isArray(j.form.wm) ? j.form.wm[0] : j.form.wm);
      rec('fetchForm', r.ok && j && j.method === 'POST' && formWm === 'pass3-fetch-form', 'status=' + r.status, { status: r.status });
    } catch (error) {
      rec('fetchForm', false, String(error));
    }

    try {
      const fd = new FormData();
      fd.append('wm', 'pass3-fetch-formdata');
      const r = await fetch(H + 'fetch-formdata', { method: 'POST', body: fd });
      const text = await r.text();
      const j = parseJson(text);
      const formWm = j && j.form && (Array.isArray(j.form.wm) ? j.form.wm[0] : j.form.wm);
      rec('fetchFormData', r.ok && j && j.method === 'POST' && formWm === 'pass3-fetch-formdata', 'status=' + r.status, { status: r.status });
    } catch (error) {
      rec('fetchFormData', false, String(error));
    }

    const xhr = (method, url, body, headers) =>
      new Promise((resolve) => {
        try {
          const x = new XMLHttpRequest();
          x.open(method, url);
          if (headers) for (const key of Object.keys(headers)) x.setRequestHeader(key, headers[key]);
          x.onload = () => resolve({ status: x.status, text: x.responseText || '' });
          x.onerror = () => resolve({ status: 0, text: '' });
          x.send(body);
        } catch (error) {
          resolve({ status: 0, text: String(error) });
        }
      });

    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const key = 'xhr' + method.charAt(0) + method.slice(1).toLowerCase();
      try {
        const marker = 'pass3-xhr-' + method.toLowerCase();
        const r = await xhr(method, H + 'xhr-' + method.toLowerCase(), JSON.stringify({ wm: marker }), { 'content-type': 'application/json' });
        const j = parseJson(r.text);
        const echo = j && ((j.json && j.json.wm === marker) || String(j.data || '').includes(marker));
        rec(key, r.status === 200 && j && j.method === method && echo, 'status=' + r.status, { status: r.status });
      } catch (error) {
        rec(key, false, String(error));
      }
    }

    const submitForm = async (endpoint, method, enctype, fields, file) => {
      const before = Array.isArray(window.__wmFormResults) ? window.__wmFormResults.length : 0;
      const form = document.createElement('form');
      form.setAttribute('action', H + endpoint);
      form.setAttribute('method', method);
      if (enctype) form.setAttribute('enctype', enctype);
      form.style.display = 'none';
      for (const [name, value] of Object.entries(fields || {})) {
        const input = document.createElement('input');
        input.type = 'text';
        input.name = name;
        input.value = value;
        form.appendChild(input);
      }
      if (file) {
        const input = document.createElement('input');
        input.type = 'file';
        input.name = file.name || 'file';
        try {
          const dt = new DataTransfer();
          dt.items.add(new File([file.content], file.filename, { type: file.type || 'text/plain' }));
          input.files = dt.files;
        } catch {}
        form.appendChild(input);
      }
      document.body.appendChild(form);
      try {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      } catch {}
      const record = await waitFor(() => {
        const list = window.__wmFormResults || [];
        return list.length > before ? list[list.length - 1] : null;
      }, 12000);
      try {
        form.remove();
      } catch {}
      return record;
    };

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const key = 'form' + method.charAt(0) + method.slice(1).toLowerCase();
      try {
        const marker = 'pass3-form-' + method.toLowerCase();
        const recd = await submitForm('form-' + method.toLowerCase(), method, '', { wm: marker });
        const echo = recd && typeof recd.echo === 'string' ? recd.echo : '';
        rec(key, recd && recd.ok && recd.method === method && echo.includes(marker), recd ? 'status=' + recd.status + ' method=' + recd.method + ' echo=' + echo.slice(0, 120) : 'no form record', { status: recd ? recd.status : 0 });
      } catch (error) {
        rec(key, false, String(error));
      }
    }

    try {
      const recd = await submitForm('form-multipart', 'POST', 'multipart/form-data', { wm: 'pass3-form-multipart' }, { name: 'file', filename: 'wm-pass3.txt', content: 'wm-pass3-file-content', type: 'text/plain' });
      const echo = recd && typeof recd.echo === 'string' ? recd.echo : '';
      rec('formMultipartFile', recd && recd.ok && recd.enctype === 'multipart/form-data' && echo.includes('pass3-form-multipart') && echo.includes('wm-pass3-file-content'), recd ? 'status=' + recd.status + ' enctype=' + recd.enctype : 'no form record', { status: recd ? recd.status : 0 });
    } catch (error) {
      rec('formMultipartFile', false, String(error));
    }

    try {
      const sent = navigator.sendBeacon('https://httpbin.org/anything/send-beacon', 'wm-pass3-beacon');
      rec('sendBeacon', sent === true, 'returned=' + sent, { returned: sent === true });
    } catch (error) {
      rec('sendBeacon', false, String(error));
    }

    try {
      const events = [];
      let opened = false;
      let errored = false;
      await new Promise((resolve) => {
        let es = null;
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          try {
            es && es.close();
          } catch {}
          resolve();
        };
        const timer = setTimeout(done, 10000);
        try {
          es = new EventSource('https://httpbin.org/sse?count=1');
          es.onopen = () => {
            opened = true;
          };
          const got = (event) => {
            events.push(String(event.data || ''));
            clearTimeout(timer);
            setTimeout(done, 180);
          };
          es.onmessage = got;
          es.addEventListener('ping', got);
          es.onerror = () => {
            errored = true;
            setTimeout(done, 80);
          };
        } catch (error) {
          errored = true;
          clearTimeout(timer);
          done();
        }
      });
      rec('eventSource', opened && events.length > 0, 'opened=' + opened + ' events=' + events.length, { events: events.length, opened, errored });
    } catch (error) {
      rec('eventSource', false, String(error));
    }

    try {
      const messages = [];
      let opened = false;
      let closed = false;
      await new Promise((resolve) => {
        let ws = null;
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          try {
            ws && ws.close();
          } catch {}
          resolve();
        };
        const timer = setTimeout(done, 10000);
        try {
          ws = new WebSocket('wss://echo.websocket.org');
          ws.onopen = () => {
            opened = true;
            try {
              ws.send('wm-pass3-ws');
            } catch {}
          };
          ws.onmessage = (event) => {
            const data = typeof event.data === 'string' ? event.data : '[binary]';
            messages.push(data);
            if (messages.some((item) => item.includes('wm-pass3-ws'))) setTimeout(done, 150);
          };
          ws.onerror = () => setTimeout(done, 80);
          ws.onclose = () => {
            closed = true;
            done();
          };
        } catch {
          setTimeout(done, 0);
        }
      });
      rec('webSocket', opened && messages.some((item) => item.includes('wm-pass3-ws')), 'opened=' + opened + ' messages=' + messages.length + ' closed=' + closed, { opened, messages: messages.length });
    } catch (error) {
      rec('webSocket', false, String(error));
    }

    window.__hmCallTypeResults = out;
    return out;
  });
}

function buildCallTypeSummary(frameResults, apiRequests, attemptRows) {
  const summary = {};
  const okApi = (list) => list.filter((r) => typeof r.status === 'number' && r.status >= 200 && r.status < 400);
  const markerFor = {
    fetchJson: 'fetch-json',
    fetchForm: 'fetch-form',
    fetchFormData: 'fetch-formdata',
    xhrPut: 'xhr-put',
    xhrPatch: 'xhr-patch',
    xhrDelete: 'xhr-delete',
    sendBeacon: 'send-beacon',
    formPost: 'form-post',
    formPut: 'form-put',
    formPatch: 'form-patch',
    formDelete: 'form-delete',
    formMultipartFile: 'form-multipart',
  };
  if (frameResults) {
    for (const [name, frameResult] of Object.entries(frameResults)) {
      let list = [];
      if (name === 'eventSource') {
        list = apiRequests.filter((r) => r.path === '/api/media' && String(r.targetUrl || '').includes('httpbin.org/sse'));
      } else if (name === 'webSocket') {
        list = apiRequests.filter((r) => r.path === '/api/ws' && String(r.targetUrl || '').includes('echo.websocket.org'));
      } else if (markerFor[name]) {
        const re = new RegExp('/anything/' + markerFor[name] + '(?:[?#]|$)');
        list = apiRequests.filter((r) => re.test(String(r.targetUrl || '')));
      }
      const leftApp = okApi(list).length;
      summary[name] = {
        pass: Boolean(frameResult.pass) && leftApp > 0,
        attempts: list.length,
        leftApp,
        detail: String(frameResult.detail || '').slice(0, 200),
      };
    }
  }
  const observed = {};
  const kindCount = (kind) => (attemptRows || []).filter((a) => String(a.kind || a.transport || '') === kind).length;
  observed.websocket = {
    attempts: kindCount('websocket'),
    leftApp: apiRequests.filter((r) => r.path === '/api/ws').length,
  };
  observed.eventsource = {
    attempts: kindCount('eventsource'),
    leftApp: apiRequests.filter((r) => r.path === '/api/media' && !String(r.targetUrl || '').includes('googlevideo.com')).length,
  };
  observed.beacon = {
    attempts: kindCount('beacon'),
    leftApp: apiRequests.filter((r) => r.path === '/api/live-api' && /beacon|wal\.wolfram\.com/i.test(String(r.targetUrl || ''))).length,
  };
  observed.formSubmit = {
    attempts: kindCount('form-submit'),
    leftApp: apiRequests.filter((r) => r.path === '/api/live-api' && /wp-comments-post|\/form-|guestbook/i.test(String(r.targetUrl || ''))).length,
  };
  summary.observed = observed;
  return summary;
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
    let targetUrl = '';
    let targetMethod = '';
    let bodyContentType = '';
    let batchItems = null;
    try {
      const post = request.postData();
      if (pathname === '/api/fetch-assets' && post) {
        const parsedBody = JSON.parse(post);
        batchItems = Array.isArray(parsedBody.items) ? parsedBody.items.length : 0;
      } else if (pathname === '/api/live-api' && post) {
        const parsedBody = JSON.parse(post);
        targetUrl = String(parsedBody.url || '');
        targetMethod = String(parsedBody.method || '');
        bodyContentType = String((parsedBody.headers && parsedBody.headers['content-type']) || '');
      } else if (pathname === '/api/ws' && post) {
        const parsedBody = JSON.parse(post);
        targetUrl = String(parsedBody.url || '');
        targetMethod = 'WS';
      } else if (pathname === '/api/media') {
        targetUrl = new URL(request.url()).searchParams.get('url') || '';
        targetMethod = request.method();
      }
    } catch {
      // Keep the raw request details.
    }
    const record = {
      path: pathname,
      url: request.url().slice(0, 400),
      method: request.method(),
      resourceType: request.resourceType(),
      status: null,
      bytes: 0,
      failed: '',
      targetUrl: targetUrl.slice(0, 400),
      targetMethod,
      bodyContentType,
      batchItems,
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
    callTypeResults: null,
    callTypeError: '',
    callTypes: null,
    game: null,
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
      if (target.callTypeAudit) {
        try {
          let auditFrame = null;
          for (const candidate of page.frames()) {
            if (candidate === page.mainFrame()) continue;
            try {
              const ready = await candidate.evaluate(() => typeof window.fetch === 'function' && Boolean(document.body) && document.body.innerText.trim().length > 0);
              if (ready) {
                auditFrame = candidate;
                break;
              }
            } catch {}
          }
          if (auditFrame) {
            result.callTypeResults = await runCallTypeAudit(auditFrame);
            await page.waitForTimeout(2000);
          } else {
            result.callTypeError = 'No snapshot frame found for call-type audit';
          }
        } catch (error) {
          result.callTypeError = String(error && error.message ? error.message : error).slice(0, 300);
        }
      }
      result.youtubePlayback = await playMediaInFrames(page, outDir, targetSlug(target.name));
      if (target.game) {
        try {
          result.game = await runGameCheck(page, target, outDir, jsErrors);
        } catch (error) {
          result.game = { status: 'harness-error', error: String(error && error.message ? error.message : error).slice(0, 400) };
        }
      }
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
      targetUrl: r.targetUrl.slice(0, 240),
      targetMethod: r.targetMethod,
      bodyContentType: r.bodyContentType,
    }));
    result.callTypes = buildCallTypeSummary(result.callTypeResults, apiRequests, counted);

    // User-facing API call count: live-api + fetch-assets + frame + snapshot
    // calls (everything under /api/), excluding the frame-shell document load.
    result.runtimeRequestsToApi = apiRequests.filter((r) => r.path.startsWith('/api/')).length;
    // Live-runtime calls specifically: /api/live-api, /api/fetch-assets, /api/frame.
    result.liveApiCalls = apiRequests.filter((r) => r.path === '/api/live-api').length;
    result.mediaApiCalls = apiRequests.filter((r) => r.path === '/api/media').length;
    result.mediaApi206 = apiRequests.filter((r) => r.path === '/api/media' && r.status === 206).length;
    result.fetchAssetsCalls = apiRequests.filter((r) => r.path === '/api/fetch-assets').length;
    const fetchAssetRecords = apiRequests.filter((r) => r.path === '/api/fetch-assets');
    result.fetchAssetsBatches = fetchAssetRecords.map((r) => r.batchItems);
    result.fetchAssetsSingleItemCalls = fetchAssetRecords.filter((r) => r.batchItems === 1).length;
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

async function runMapFullPage(browser, target, options, outDir) {
  const slug = targetSlug(target.name);
  const startedAt = Date.now();
  const jsErrors = [];
  const result = {
    name: target.name,
    label: target.label,
    url: target.url,
    mode: 'map-full-page',
    base: options.base,
    apiBase: options.api,
    startedAt: new Date(startedAt).toISOString(),
    status: 'not-started',
    loadMs: null,
    packMs: null,
    mapMs: null,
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
    apiBytes: 0,
    jsErrors,
    ui: {},
    frames: [],
    youtubePlayback: null,
    hostMessages: [],
    attemptRows: [],
    callTypeResults: null,
    callTypeError: '',
    callTypes: null,
    game: null,
  };
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => {
    if (jsErrors.length < 60) jsErrors.push({ text: String(error?.message || error).slice(0, 500), source: 'pageerror' });
  });
  try {
    await page.goto(options.base, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(400);
    await page.locator('[data-start-card="map"]').click({ timeout: 15000 });
    const input = page.locator('input[aria-label="Web address"]');
    await input.waitFor({ state: 'visible', timeout: 15000 });
    await input.fill(target.url);
    const mapStart = Date.now();
    await page.locator('button.btn-map').click();
    // Wait for the mapped page card, then turn on the Full page setting.
    await page
      .waitForFunction(
        () => {
          const btn = document.querySelector('button.btn-map');
          return Boolean(btn && !btn.disabled && document.querySelector('.page-panel, [data-page-id]'));
        },
        { timeout: options.packTimeoutMs },
      )
      .catch(() => {});
    await page.waitForTimeout(1000);
    const onToggle = page.locator('button.fullpage-switch-btn').filter({ hasText: /^On$/ }).first();
    if ((await onToggle.count()) > 0) {
      const pressed = await onToggle.getAttribute('aria-pressed').catch(() => null);
      if (pressed !== 'true') await onToggle.click({ timeout: 4000 }).catch(() => {});
    }
    const readBtn = page.locator('[data-full-page-from-inspector="true"]').first();
    await readBtn.waitFor({ state: 'visible', timeout: options.packTimeoutMs });
    result.mapMs = Date.now() - mapStart;
    const packStart = Date.now();
    await readBtn.click();
    const outcome = await Promise.race([
      page
        .waitForSelector('[data-full-page-status="ok"], [data-full-page-status="error"]', {
          timeout: options.packTimeoutMs,
        })
        .then(() => 'done')
        .catch(() => 'timeout'),
      page.waitForTimeout(options.packTimeoutMs).then(() => 'timeout'),
    ]);
    result.packMs = Date.now() - packStart;
    const view = page.locator('[data-full-page-view="true"]').first();
    const status = await view.getAttribute('data-full-page-status').catch(() => null);
    result.ui.status = status || 'unknown';
    if (status === 'ok' && outcome === 'done') {
      result.status = 'player';
      result.loadMs = result.packMs;
      await page.waitForTimeout(otherSettle(options.settleMs));
      const frames = [];
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        try {
          const info = await frame.evaluate(() => ({
            title: document.title,
            textLength: (document.body?.innerText || '').trim().length,
            images: [...document.querySelectorAll('img')].filter((img) => {
              const r = img.getBoundingClientRect();
              return r.width > 4 && r.height > 4;
            }).length,
            canvases: document.querySelectorAll('canvas').length,
          }));
          frames.push(info);
        } catch {}
      }
      result.frames = frames;
      result.runtimeAttemptsByKind = { fullPageFrames: frames.length };
      const text = Math.max(0, ...frames.map((f) => f.textLength || 0));
      const images = frames.reduce((sum, f) => sum + (f.images || 0), 0);
      result.ui.stats = `frames=${frames.length} text=${text} images=${images}`;
      result.screenshotLooksRight = frames.some((f) => (f.textLength || 0) > 20 || (f.images || 0) > 0);
      result.visualSummary = result.screenshotLooksRight
        ? `Map full page rendered: frames=${frames.length}, text=${text} chars, images=${images}`
        : 'Map full page opened but no visible text or images found';
    } else if (status === 'error') {
      result.status = 'error';
      result.loadMs = result.packMs;
      result.errorCode = (await view.getAttribute('data-full-page-error-code').catch(() => '')) || '';
      const errBox = page.locator('[data-full-page-error="true"]').first();
      result.errorHeading = ((await errBox.locator('h1, h2, h3, .full-page-state-title').first().innerText().catch(() => '')) || '').trim().slice(0, 200);
      result.error = ((await errBox.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim().slice(0, 500);
      result.screenshotLooksRight = false;
      result.visualSummary = `Map full page refusal/error: ${result.errorHeading || result.error}`;
    } else {
      result.status = 'timeout';
      result.error = `Map full page did not finish after ${options.packTimeoutMs} ms`;
    }
    result.screenshot = path.relative(ROOT, path.join(outDir, `${slug}-map-full-page.png`));
    await page.screenshot({ path: path.join(outDir, `${slug}-map-full-page.png`) }).catch(() => {});
    result.totalMs = Date.now() - startedAt;
  } catch (error) {
    result.status = 'harness-error';
    result.error = String(error && error.message ? error.message : error).slice(0, 600);
    await page.screenshot({ path: path.join(outDir, `${slug}-map-full-page-error.png`) }).catch(() => {});
  }
  await context.close();
  return result;
}

function otherSettle(settleMs) {
  return Math.min(Math.max(400, Number(settleMs) || 1200), 3000);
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
    if (r.fetchAssetsCalls !== undefined) console.log(`fetch-assets batching: calls=${r.fetchAssetsCalls} single-item=${r.fetchAssetsSingleItemCalls ?? 'n/a'} sizes=${JSON.stringify((r.fetchAssetsBatches || []).filter((n) => n !== null))}`);
    if (r.game) console.log(`Game: ${r.game.status} changed=${r.game.changed} pageChanged=${r.game.pageChanged} canvasChanged=${r.game.canvasChanged} textChanged=${r.game.textChanged} keys=${r.game.keysSent} clicks=${r.game.clicksSent} hasCanvas=${r.game.hasCanvas} audio=${JSON.stringify(r.game.audio)} screenshots=${JSON.stringify(r.game.screenshots)}${r.game.error ? ` error=${r.game.error}` : ''}`);
    if (r.youtubePlayback) {
      console.log(`YouTube/media: videoFrames=${r.youtubePlayback.videoFrames} 5s=` + JSON.stringify(r.youtubePlayback.playback5s) + ` 20s=` + JSON.stringify(r.youtubePlayback.playback20s));
      if (r.youtubePlayback.screenshots) console.log(`Playback screenshots: ${JSON.stringify(r.youtubePlayback.screenshots)}`);
    }
    console.log(`Screenshot: ${r.screenshot} | looksRight=${r.screenshotLooksRight} | ${r.visualSummary}`);
    if (r.callTypes) {
      const rows = Object.entries(r.callTypes)
        .filter(([name]) => name !== 'observed')
        .map(([name, value]) => `${name}=${value.pass ? 'PASS' : 'FAIL'}(left=${value.leftApp},attempts=${value.attempts})`);
      if (rows.length > 0) console.log(`Call types: ${rows.join(' ')}`);
      const obs = r.callTypes.observed || {};
      const obsRows = Object.entries(obs).map(([name, value]) => `${name}=${value.leftApp}/${value.attempts}`);
      console.log(`Observed call types (leftApp/attempts): ${obsRows.join(' ')}`);
      if (r.callTypeError) console.log(`Call-type error: ${r.callTypeError}`);
    }
  }
}

async function main() {
  const options = parseArgs();
  const outDir = options.out;
  await mkdir(outDir, { recursive: true });
  const baseTargets = options.youtubeUrl
    ? TARGETS.map((t) => (t.name === 'youtube' ? { ...t, url: options.youtubeUrl } : t))
    : TARGETS;
  const allTargets = [...baseTargets, ...GAME_TARGETS, CALL_TYPE_TARGET];
  const gameNames = GAME_TARGETS.map((t) => t.name);
  const wanted = options.only
    ? options.only.flatMap((name) => (name === 'games' ? gameNames : [name]))
    : null;
  const targets = wanted
    ? allTargets.filter((t) => wanted.includes(t.name) || wanted.includes(targetSlug(t.name)))
    : baseTargets;
  if (targets.length === 0) {
    console.error('No matching targets. Names: ' + [...TARGETS, ...GAME_TARGETS, CALL_TYPE_TARGET].map((t) => t.name).join(', ') + ' or games');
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
        result = options.mapFullPage
          ? await runMapFullPage(browser, target, options, outDir)
          : await runTarget(browser, target, options, outDir);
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
