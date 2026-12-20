type HTMLElement = any;
type NodeHtmlParserModule = typeof import('node-html-parser');
import type {
  PageData,
  PageResponse,
  PageSnapshot,
  SnapshotErrorCode,
  SnapshotFailure,
  SnapshotResponse,
  SnapshotStats,
  PendingAsset,
  PackProgress,
  PackStage,
} from '../shared/types';
import { canonicalUrlKey, siteDomain } from '../shared/url';
import { isOptionalLazyScript } from '../shared/capture-policy';
import { isPublicHost } from './host';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface MapPageOptionsLike {
  captureSource?: boolean;
  skipExtract?: boolean;
  ignoreRobots?: boolean;
  cookies?: string;
}

export type MapPageLoader = (rawUrl: string, options?: MapPageOptionsLike) => Promise<PageResponse>;

let mapPageLoader: MapPageLoader | null = null;
let packFetchImpl: typeof fetch | null = null;

/** Worker entry point registers the server page loader here. */
export function setMapPageLoader(loader: MapPageLoader | null): void {
  mapPageLoader = loader;
}

/** Browser packer registers its Worker-proxy fetch here. */
export function setPackFetch(fn: typeof fetch | null): void {
  packFetchImpl = fn;
}

let nodeHtmlParser: NodeHtmlParserModule | null = null;

const HTML_PARSE_OPTIONS = {
  comment: true,
  blockTextElements: { script: true, noscript: true, style: true, pre: true, textarea: true },
};

interface PreparedHtmlSource {
  native: boolean;
  source: string;
  restore: (html: string) => string;
}

// Browsers can parse HTML with the native DOMParser, which is much faster than
// node-html-parser. The API and Worker have no DOMParser, so they load the
// node-html-parser fallback only when they need it. Pages with <template>
// content or malformed <noscript> blocks keep the old parser path because the
// two parsers expose those subtrees differently.
async function ensureHtmlParser(native: boolean): Promise<void> {
  if (native || nodeHtmlParser) return;
  nodeHtmlParser = await import('node-html-parser');
}

const HTML_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
  'basefont', 'bgsound', 'frame', 'keygen',
]);
const HTML_RAW_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'textarea', 'title', 'xmp', 'plaintext']);
const HTML_OPTIONAL_CLOSE_TAGS = new Set([
  'p', 'li', 'dt', 'dd', 'option', 'optgroup', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot', 'colgroup', 'rt', 'rp',
]);

// node-html-parser keeps malformed markup in a different tree than the HTML5
// DOMParser (for example, a form closed after nested divs). Keep those pages
// on the old parser so the packed page renders exactly as before.
function hasMalformedTagNesting(html: string): boolean {
  let index = 0;
  const length = html.length;
  const stack: string[] = [];
  while (index < length) {
    const tagStart = html.indexOf('<', index);
    if (tagStart < 0) break;
    index = tagStart;
    if (html.startsWith('<!--', index)) {
      const end = html.indexOf('-->', index + 4);
      index = end < 0 ? length : end + 3;
      continue;
    }
    if (html.startsWith('<!', index) || html.startsWith('<?', index)) {
      const end = html.indexOf('>', index);
      index = end < 0 ? length : end + 1;
      continue;
    }
    const isClose = html.startsWith('</', index);
    let nameStart = index + (isClose ? 2 : 1);
    if (nameStart >= length || !/[A-Za-z]/.test(html[nameStart])) {
      index += 1;
      continue;
    }
    let nameEnd = nameStart;
    while (nameEnd < length && /[A-Za-z0-9:_-]/.test(html[nameEnd])) nameEnd += 1;
    const tag = html.slice(nameStart, nameEnd).toLowerCase();
    let cursor = nameEnd;
    let quote = '';
    while (cursor < length) {
      const ch = html[cursor];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      cursor += 1;
    }
    if (cursor >= length) break;
    const selfClosing = !isClose && html[cursor - 1] === '/';
    index = cursor + 1;
    if (isClose) {
      if (stack.length === 0) return true;
      if (stack[stack.length - 1] === tag) {
        stack.pop();
        continue;
      }
      let found = stack.lastIndexOf(tag);
      if (found < 0) return true;
      for (let above = stack.length - 1; above > found; above -= 1) {
        if (!HTML_OPTIONAL_CLOSE_TAGS.has(stack[above])) return true;
      }
      stack.length = found;
      continue;
    }
    if (!isClose && HTML_RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closeMatch = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = html.slice(index);
      const close = closeMatch.exec(rest);
      index = close ? index + close.index + close[0].length : length;
      continue;
    }
    if (!HTML_VOID_TAGS.has(tag) && !selfClosing) stack.push(tag);
  }
  return false;
}

function prepareHtmlSource(rawHtml: string): PreparedHtmlSource {
  if (typeof DOMParser === 'undefined') return { native: false, source: rawHtml, restore: (html) => html };
  if (/<template\b/i.test(rawHtml)) return { native: false, source: rawHtml, restore: (html) => html };
  if (hasMalformedTagNesting(rawHtml)) return { native: false, source: rawHtml, restore: (html) => html };
  const opens = (rawHtml.match(/<noscript\b/gi) ?? []).length;
  const closes = (rawHtml.match(/<\/noscript\s*>/gi) ?? []).length;
  if (opens !== closes) return { native: false, source: rawHtml, restore: (html) => html };
  if (opens === 0) return { native: true, source: rawHtml, restore: (html) => html };
  const blocks: string[] = [];
  let tokenPrefix = '__wm_noscript_raw_';
  while (rawHtml.includes(tokenPrefix)) tokenPrefix += '_';
  const source = rawHtml.replace(/(<noscript\b[^>]*>)([\s\S]*?)(<\/noscript\s*>)/gi, (match, open, inner, close) => {
    if (!inner) return match;
    const token = `${tokenPrefix}${blocks.length}__`;
    blocks.push(inner);
    return `${open}${token}${close}`;
  });
  if (blocks.length === 0) return { native: true, source: rawHtml, restore: (html) => html };
  return {
    native: true,
    source,
    restore: (html) => {
      let out = html;
      for (let index = 0; index < blocks.length; index += 1) {
        out = out.replace(`${tokenPrefix}${index}__`, () => blocks[index]);
      }
      return out;
    },
  };
}

function parseDocument(rawHtml: string, native: boolean): any {
  if (native && typeof DOMParser !== 'undefined') {
    return new DOMParser().parseFromString(rawHtml, 'text/html');
  }
  if (!nodeHtmlParser) throw new Error('HTML parser is not ready');
  return nodeHtmlParser.parse(rawHtml, HTML_PARSE_OPTIONS);
}

function parseFragment(fragment: string, native: boolean, options?: Record<string, unknown>): any {
  if (native && typeof DOMParser !== 'undefined') {
    return new DOMParser().parseFromString(fragment, 'text/html');
  }
  if (!nodeHtmlParser) throw new Error('HTML parser is not ready');
  return nodeHtmlParser.parse(fragment, options ?? HTML_PARSE_OPTIONS);
}

function attributeEntries(el: HTMLElement): Array<[string, string]> {
  const attributes = el.attributes;
  if (!attributes) return [];
  if (typeof attributes.length === 'number' && typeof attributes.item === 'function') {
    return Array.from(attributes as ArrayLike<Attr>).map((attr) => [attr.name, attr.value]);
  }
  return Object.entries(attributes as Record<string, string>).map(([name, value]) => [name, String(value)]);
}

function setElementContent(el: HTMLElement, content: string): void {
  if (typeof el.set_content === 'function') el.set_content(content);
  else el.textContent = content;
}

function serializeDocument(doc: any, sourceHtml: string, prepared: PreparedHtmlSource): string {
  if (prepared.native) {
    const doctype = sourceHtml.match(/<!doctype[^>]*>/i);
    return prepared.restore(`${doctype ? doctype[0] : ''}${doc.documentElement?.outerHTML ?? ''}`);
  }
  return doc.toString();
}

const MAX_SNAPSHOT_CHARS = 42_000_000;
const MAX_RAW_BYTES = 36_000_000;
const MAX_PACK_FETCHES = 180;
const MAX_MODULE_ASSETS = 96;
const MAX_DYNAMIC_SCRIPT_CHUNKS = 36;
const MAX_MODULE_PRELOADS = 8;
const MAX_STYLESHEETS = 20;
const MAX_RUNTIME_ENDPOINTS = 24;
const FETCH_TIMEOUT_MS = 6_000;
const PACK_ASSET_TIMEOUT_MS = 5_000;
const HTML_DATA_ASSET_TIMEOUT_MS = 1_500;
const PACK_DEADLINE_MS = 28_000;
const MAX_IMPORT_DEPTH = 5;
const ADVANCED_MAX_PACK_FETCHES = 480;
const ADVANCED_MAX_MODULE_ASSETS = 140;
const ADVANCED_MAX_DYNAMIC_SCRIPT_CHUNKS = 72;
const ADVANCED_MAX_RUNTIME_ENDPOINTS = 48;
const ADVANCED_MAX_RAW_BYTES = 56_000_000;
const ADVANCED_ASSET_CAP = 280;
const MAX_PACK_FRAMES = 8;
const ADVANCED_MAX_PACK_FRAMES = 14;
const MAX_PACK_FRAME_DEPTH = 3;
const ADVANCED_MAX_PACK_FRAME_DEPTH = 4;
const MAX_FRAME_HTML_CHARS = 2_500_000;
const MAX_PACKED_FRAMES_BYTES = 6_000_000;

export type ResourceKind = 'css' | 'js' | 'image' | 'font' | 'icon' | 'media' | 'data';

interface KindLimit {
  perFile: number;
  total: number;
  maxFetches: number;
}

const KIND_LIMITS: Record<ResourceKind, KindLimit> = {
  css: { perFile: 5_000_000, total: 8_000_000, maxFetches: 24 },
  js: { perFile: 8_000_000, total: 12_000_000, maxFetches: 110 },
  data: { perFile: 3_000_000, total: 4_000_000, maxFetches: 32 },
  image: { perFile: 6_000_000, total: 18_000_000, maxFetches: 90 },
  font: { perFile: 1_200_000, total: 2_500_000, maxFetches: 18 },
  icon: { perFile: 300_000, total: 600_000, maxFetches: 4 },
  media: { perFile: 5_000_000, total: 4_000_000, maxFetches: 6 },
};

const ADVANCED_KIND_LIMITS: Record<ResourceKind, KindLimit> = {
  css: { perFile: 6_000_000, total: 12_000_000, maxFetches: 36 },
  js: { perFile: 10_000_000, total: 18_000_000, maxFetches: 180 },
  data: { perFile: 12_000_000, total: 10_000_000, maxFetches: 96 },
  image: { perFile: 9_000_000, total: 22_000_000, maxFetches: 150 },
  font: { perFile: 3_000_000, total: 5_000_000, maxFetches: 28 },
  icon: { perFile: 600_000, total: 800_000, maxFetches: 10 },
  media: { perFile: 14_000_000, total: 22_000_000, maxFetches: 60 },
};

const TRACKER_RE =
  /(google-analytics\.com|googletagmanager\.com|doubleclick\.net|googleadservices\.com|googlesyndication\.com|pagead2\.googlesyndication|adsbygoogle|facebook\.net|facebook\.com\/tr|platform\.twitter\.com|syndication\.twitter\.com|cdn\.syndication\.twimg\.com|platform\.linkedin\.com|assets\.pinterest\.com|buttons\.pinterest\.com|w\.sharethis\.com|addthis\.com|disqus\.com|mc\.yandex\.ru|hm\.baidu\.com|hotjar\.com|clarity\.ms|segment\.io|segment\.com|mixpanel\.com|amplitude\.com|sentry\.io|newrelic\.com|nr-data\.net|fullstory\.com|mouseflow\.com|quantserve\.com|scorecardresearch\.com|criteo\.com|taboola\.com|outbrain\.com|hubspot\.com|intercom\.io|drift\.com|cloudflareinsights\.com|plausible\.io|statcounter\.com|matomo|pubnation\.com|fuseplatform\.net|googletagservices\.com|adsafeprotected\.com|moatads\.com|amazon-adsystem\.com)/i;

const TRACKER_PATH_RE =
  /(\/g\/collect|\/collect\?|\/analytics\.js|\/gtag\/js|\/beacon(\?|$)|\/simple\.gif(?:\?|$)|plugin\/ga\.js|\/tracking\/)/i;

const TEXT_MIME_RE =
  /^(text\/|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|ld\+json|rss\+xml|atom\+xml|graphql-response\+json|x-javascript)|image\/svg\+xml)/i;

const FONT_EXT_RE = /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i;
const MEDIA_EXT_RE = /\.(?:mp3|mp4|m4a|webm|ogg|oga|wav|flac|mov|glb|gltf|ktx2|hdr)(?:[?#]|$)/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|apng)(?:[?#]|$)/i;

const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi;
const CSS_IMPORT_RE =
  /@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^)\s;]+))\s*\)?\s*([^;]*);/gi;
const FONT_FACE_RE = /@font-face\s*\{[^{}]*\}/gi;
const SCRIPT_END_RE = /<\/script/gi;
const STYLE_END_RE = /<\/style/gi;

interface ResourceResult {
  ok: boolean;
  url: string;
  finalUrl: string;
  kind: ResourceKind;
  status: number;
  mime: string;
  bytes: number;
  text?: string;
  base64?: string;
  dataUrl?: string;
  reason?: string;
}

interface RuntimeEntry {
  status: number;
  mime: string;
  text?: string;
  b64?: string;
}

interface ProgressCounter {
  planned: Set<string>;
  done: Set<string>;
}

interface PackContext {
  pageUrl: string;
  baseUrl: string;
  deadline: number;
  fetchCount: number;
  runFetches: number;
  runFetchLimit: number;
  stalledCount: number;
  slowestStallMs: number;
  pending: Set<string>;
  deferred: { count: number };
  pendingTokens: { asset: number; script: number };
  rawBytes: number;
  notes: string[];
  stats: SnapshotStats;
  cache: Map<string, Promise<ResourceResult>>;
  anyByUrl: Map<string, ResourceResult>;
  kindBytes: Record<ResourceKind, number>;
  kindFetches: Record<ResourceKind, number>;
  assetDataUrls: Map<string, string>;
  pendingAssets: PendingAsset[];
  cssAssets: Map<string, ResourceKind>;
  runtimeEntries: Record<string, RuntimeEntry>;
  runtimeUrls: string[];
  scriptChunks: Map<string, string>;
  dynamicCssChunks: Map<string, string>;
  packedCssUrls: Set<string>;
  packedScriptUrls: Set<string>;
  inlinedScriptUrls: Set<string>;
  workers: Map<string, string>;
  workerRefs: Map<string, WorkerRef>;
  workerLoading: Set<string>;
  scannedData: Set<string>;
  apiBases: Set<string>;
  apiPaths: Set<string>;
  moduleSources: Map<string, { code: string; baseUrl: string; transformed?: string }>;
  importMap: Map<string, string>;
  moduleLoading: Set<string>;
  runtimePathPrefixes: Set<string>;
  advanced: boolean;
  trackerWarned: boolean;
  limitWarned: boolean;
  skippedAssets: Set<string>;
  onProgress?: (progress: PackProgress) => void;
  progress: Record<'styles' | 'scripts' | 'data', ProgressCounter>;
  lastProgress: Map<PackStage, string>;
}

function emptyStats(): SnapshotStats {
  return {
    stylesheets: 0,
    styleBlocks: 0,
    scripts: 0,
    inlineScripts: 0,
    moduleScripts: 0,
    images: 0,
    fonts: 0,
    icons: 0,
    media: 0,
    runtimeData: 0,
    workers: 0,
    wasm: 0,
    skipped: 0,
    bytes: 0,
  };
}

function addNote(ctx: PackContext, note: string): void {
  if (!ctx.notes.includes(note)) ctx.notes.push(note);
}

const KIND_STAGE: Partial<Record<ResourceKind, 'styles' | 'scripts' | 'data'>> = {
  css: 'styles',
  js: 'scripts',
  data: 'data',
};
const PROGRESS_STAGES: Array<'styles' | 'scripts' | 'data'> = ['styles', 'scripts', 'data'];

function reportStageProgress(
  ctx: PackContext,
  stage: 'styles' | 'scripts' | 'data',
): void {
  if (!ctx.onProgress) return;
  const counter = ctx.progress[stage];
  const done = counter.done.size;
  const total = counter.planned.size;
  if (total <= 0) return;
  const key = `${done}/${total}`;
  if (ctx.lastProgress.get(stage) === key) return;
  ctx.lastProgress.set(stage, key);
  ctx.onProgress({ stage, done, total });
}

function isNetlifyHudUrl(url: string): boolean {
  return /(?:^|\/)\.netlify\/scripts\/hud(?:[?#]|$)/i.test(url);
}

// License and notice text files show up as string literals in bundled JS.
// Fetching them during pack waits on slow third-party hosts for data no app
// needs to start.
function isStaticDocNoiseUrl(url: string): boolean {
  if (/\.txt(?:[?#]|$)/i.test(url)) return true;
  if (/(?:^|\/)(?:licenses?|notices?|copying|copyright|authors|readme)(?:[.\-_/]|$)/i.test(url)) return true;
  return false;
}

function isTrackerUrl(url: string): boolean {
  return TRACKER_RE.test(url) || TRACKER_PATH_RE.test(url);
}

function tagOf(el: HTMLElement): string {
  return (el.rawTagName || el.tagName || '').toLowerCase();
}

function parseHttpUrl(raw: string, base: URL | string): URL | null {
  const value = (raw || '').trim();
  if (!value || value.startsWith('#')) return null;
  if (/^(?:data|blob|about|javascript|mailto|tel|sms):/i.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url;
}

function resolveHttp(raw: string, base: URL | string): string | null {
  const url = parseHttpUrl(raw, base);
  if (!url) return null;
  if (!isPublicHost(url.hostname)) return null;
  url.hash = '';
  return url.href;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeScriptText(text: string, hazardsFixed = false): string {
  const code = hazardsFixed ? text : fixInlineScriptHtmlHazards(text).code;
  return code.replace(SCRIPT_END_RE, '<\\/script');
}

function jsRegexStart(prev: string): boolean {
  if (!prev) return true;
  if (/^[({[;,:=!?&|^~+\-*%<>]$/.test(prev)) return true;
  return /^(?:return|throw|case|delete|void|typeof|instanceof|in|of|new|else|do|yield|await)$/.test(prev);
}

function scriptHtmlHazardLength(text: string, index: number): number {
  if (text.startsWith('<!--', index)) return 4;
  if (text.slice(index, index + 7).toLowerCase() === '<script') {
    const next = text[index + 7] ?? '';
    if (!next || /[\s/>]/.test(next)) return 7;
  }
  return 0;
}

/**
 * HTML closes a script early or enters escaped/double-escaped script data when
 * inline text contains `</script>`, `<!--` or `<script`. External page scripts
 * can contain these safely; once packed inline they break HTML parsing (LOC's
 * Adobe script swallowed site.js). Inside JS strings/comments/regex, replace
 * the `<` with the equivalent `\x3c`. If a hazard sits in code, mark it unsafe
 * so the caller can keep the script as a data URL instead of inlining it.
 */
function fixInlineScriptHtmlHazards(text: string): { code: string; unsafe: boolean } {
  if (!text.includes('<')) return { code: text, unsafe: false };
  let out = '';
  let unsafe = false;
  let state: 'code' | 'sq' | 'dq' | 'tpl' | 'line' | 'block' | 'regex' | 'regexClass' = 'code';
  let prev = '';
  let i = 0;
  const length = text.length;
  while (i < length) {
    const ch = text[i];
    if (ch === '<') {
      const hazard = scriptHtmlHazardLength(text, i);
      if (hazard > 0) {
        if (state === 'code') {
          unsafe = true;
          out += ch;
          i += 1;
          continue;
        }
        out += '\\x3c';
        i += 1;
        continue;
      }
    }
    if (state === 'code') {
      if (ch === "'" || ch === '"') {
        state = ch === "'" ? 'sq' : 'dq';
        out += ch;
        prev = 'x';
        i += 1;
        continue;
      }
      if (ch === '`') {
        state = 'tpl';
        out += ch;
        prev = 'x';
        i += 1;
        continue;
      }
      if (ch === '/') {
        const next = text[i + 1] ?? '';
        if (next === '/') {
          state = 'line';
          out += '//';
          i += 2;
          continue;
        }
        if (next === '*') {
          state = 'block';
          out += '/*';
          i += 2;
          continue;
        }
        if (jsRegexStart(prev)) {
          state = 'regex';
          out += '/';
          i += 1;
          continue;
        }
        out += '/';
        prev = '/';
        i += 1;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < length && /[\w$]/.test(text[j])) j += 1;
        const token = text.slice(i, j);
        out += token;
        prev = /^(?:return|throw|case|delete|void|typeof|instanceof|in|of|new|else|do|yield|await)$/.test(token) ? token : 'x';
        i = j;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < length && /[\w.]/.test(text[j])) j += 1;
        out += text.slice(i, j);
        prev = 'x';
        i = j;
        continue;
      }
      if (!/\s/.test(ch)) {
        if (ch === ')' || ch === ']') prev = 'x';
        else prev = ch;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'sq' || state === 'dq') {
      if (ch === '\\' && i + 1 < length) {
        out += ch + text[i + 1];
        i += 2;
        continue;
      }
      if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"')) {
        state = 'code';
        prev = 'x';
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'tpl') {
      if (ch === '\\' && i + 1 < length) {
        out += ch + text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '`') {
        state = 'code';
        prev = 'x';
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'line') {
      if (ch === '\n' || ch === '\r') state = 'code';
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && text[i + 1] === '/') {
        out += '*/';
        i += 2;
        state = 'code';
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'regex') {
      if (ch === '\\' && i + 1 < length) {
        out += ch + text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '[') {
        state = 'regexClass';
        out += ch;
        i += 1;
        continue;
      }
      if (ch === '/') {
        state = 'code';
        prev = 'x';
        out += ch;
        i += 1;
        while (i < length && /[a-z]/i.test(text[i])) {
          out += text[i];
          i += 1;
        }
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'regexClass') {
      if (ch === '\\' && i + 1 < length) {
        out += ch + text[i + 1];
        i += 2;
        continue;
      }
      if (ch === ']') state = 'regex';
      out += ch;
      i += 1;
      continue;
    }
  }
  return { code: out, unsafe };
}

function replaceDocumentCurrentScriptRefs(text: string, replacement: string): string {
  if (!text.includes('currentScript')) return text;
  let out = '';
  let state: 'code' | 'sq' | 'dq' | 'tpl' | 'line' | 'block' | 'regex' | 'regexClass' = 'code';
  let prev = '';
  let i = 0;
  const length = text.length;
  while (i < length) {
    const ch = text[i];
    if (state === 'code') {
      if (ch === 'd' && /^document\s*(?:\?\.|\.)\s*currentScript\b/.test(text.slice(i, i + 64))) {
        const match = /^document\s*(?:\?\.|\.)\s*currentScript\b/.exec(text.slice(i, i + 64));
        if (match) {
          out += replacement;
          i += match[0].length;
          prev = 'x';
          continue;
        }
      }
      if (ch === "'" || ch === '"') {
        state = ch === "'" ? 'sq' : 'dq';
        out += ch;
        prev = 'x';
        i += 1;
        continue;
      }
      if (ch === '`') {
        state = 'tpl';
        out += ch;
        prev = 'x';
        i += 1;
        continue;
      }
      if (ch === '/') {
        const next = text[i + 1] ?? '';
        if (next === '/') {
          state = 'line';
          out += '//';
          i += 2;
          continue;
        }
        if (next === '*') {
          state = 'block';
          out += '/*';
          i += 2;
          continue;
        }
        if (jsRegexStart(prev)) {
          state = 'regex';
          out += '/';
          i += 1;
          continue;
        }
        out += '/';
        prev = '/';
        i += 1;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < length && /[\w$]/.test(text[j])) j += 1;
        const token = text.slice(i, j);
        out += token;
        prev = /^(?:return|throw|case|delete|void|typeof|instanceof|in|of|new|else|do|yield|await)$/.test(token) ? token : 'x';
        i = j;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < length && /[\w.]/.test(text[j])) j += 1;
        out += text.slice(i, j);
        prev = 'x';
        i = j;
        continue;
      }
      if (!/\s/.test(ch)) {
        if (ch === ')' || ch === ']') prev = 'x';
        else prev = ch;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'sq' || state === 'dq') {
      if (ch === '\\' && i + 1 < length) {
        out += ch + text[i + 1];
        i += 2;
        continue;
      }
      if ((state === 'sq' && ch === "'") || (state === 'dq' && ch === '"')) {
        state = 'code';
        prev = 'x';
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'tpl') {
      if (ch === '\\' && i + 1 < length) {
        out += ch + text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '`') {
        state = 'code';
        prev = 'x';
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'line') {
      if (ch === '\n' || ch === '\r') state = 'code';
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && text[i + 1] === '/') {
        out += '*/';
        i += 2;
        state = 'code';
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'regex') {
      if (ch === '\\' && i + 1 < length) {
        out += ch + text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '[') {
        state = 'regexClass';
        out += ch;
        i += 1;
        continue;
      }
      if (ch === '/') {
        state = 'code';
        prev = 'x';
        out += ch;
        i += 1;
        while (i < length && /[a-z]/i.test(text[i])) {
          out += text[i];
          i += 1;
        }
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'regexClass') {
      if (ch === '\\' && i + 1 < length) {
        out += ch + text[i + 1];
        i += 2;
        continue;
      }
      if (ch === ']') state = 'regex';
      out += ch;
      i += 1;
      continue;
    }
  }
  return out;
}

function escapeStyleText(text: string): string {
  return text.replace(STYLE_END_RE, '<\\/style');
}

function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function cleanText(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function encodeTextBase64(text: string): string {
  return toBase64(new TextEncoder().encode(text));
}

function decodeBytes(bytes: Uint8Array, mime: string): string {
  // Some servers send UTF-16LE JavaScript with only a BOM and no charset
  // (NPS does this for app.early/late.min.js). Decode by BOM first so the
  // inlined script does not parse as NUL-separated UTF-8.
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      try {
        return new TextDecoder('utf-16le').decode(bytes);
      } catch {
        // Use the normal path below.
      }
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      try {
        return new TextDecoder('utf-16be').decode(bytes);
      } catch {
        // Use the normal path below.
      }
    }
  }
  const charset = mime.match(/charset=([^;]+)/i)?.[1]?.trim().replace(/["']/g, '');
  if (charset && !/^utf-?8$/i.test(charset)) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // Use UTF-8 below.
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function extensionMime(url: string): string {
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return url.toLowerCase();
    }
  })();
  if (path.endsWith('.css')) return 'text/css';
  if (path.endsWith('.js') || path.endsWith('.mjs')) return 'text/javascript';
  if (path.endsWith('.json')) return 'application/json';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.jpg') || path.endsWith('.jpeg')) return 'image/jpeg';
  if (path.endsWith('.gif')) return 'image/gif';
  if (path.endsWith('.webp')) return 'image/webp';
  if (path.endsWith('.avif')) return 'image/avif';
  if (path.endsWith('.ico')) return 'image/x-icon';
  if (path.endsWith('.bmp')) return 'image/bmp';
  if (path.endsWith('.woff2')) return 'font/woff2';
  if (path.endsWith('.woff')) return 'font/woff';
  if (path.endsWith('.ttf')) return 'font/ttf';
  if (path.endsWith('.otf')) return 'font/otf';
  if (path.endsWith('.eot')) return 'application/vnd.ms-fontobject';
  if (path.endsWith('.mp3')) return 'audio/mpeg';
  if (path.endsWith('.mp4')) return 'video/mp4';
  if (path.endsWith('.webm')) return 'video/webm';
  if (path.endsWith('.ogg') || path.endsWith('.oga')) return 'audio/ogg';
  if (path.endsWith('.wav')) return 'audio/wav';
  if (path.endsWith('.m4a')) return 'audio/mp4';
  if (path.endsWith('.flac')) return 'audio/flac';
  if (path.endsWith('.wasm')) return 'application/wasm';
  if (path.endsWith('.vtt')) return 'text/vtt';
  if (path.endsWith('.xml')) return 'application/xml';
  if (path.endsWith('.csv')) return 'text/csv';
  if (path.endsWith('.txt')) return 'text/plain';
  if (path.endsWith('.html') || path.endsWith('.htm')) return 'text/html';
  return '';
}

function guessKind(url: string, hint?: ResourceKind): ResourceKind {
  if (FONT_EXT_RE.test(url)) return 'font';
  if (MEDIA_EXT_RE.test(url)) return 'media';
  if (IMAGE_EXT_RE.test(url)) return hint === 'icon' ? 'icon' : 'image';
  if (/\.(?:wasm|json|html?|txt|xml|csv|geojson|css)(?:[?#]|$)/i.test(url)) return 'data';
  if (hint) return hint;
  return 'image';
}

function acceptFor(kind: ResourceKind): string {
  switch (kind) {
    case 'css':
      return 'text/css,*/*;q=0.1';
    case 'js':
      return 'application/javascript,text/javascript,application/json;q=0.8,*/*;q=0.1';
    case 'image':
    case 'icon':
      return 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.5';
    case 'font':
      return 'font/woff2,font/woff,font/ttf,font/otf,*/*;q=0.5';
    case 'media':
      return 'video/*,audio/*,*/*;q=0.5';
    default:
      return 'application/json,application/wasm,text/plain,text/csv,text/xml,application/xml,*/*;q=0.4';
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function failure(
  code: SnapshotErrorCode,
  message: string,
  url: string,
  finalUrl?: string,
): SnapshotFailure {
  return { ok: false, code, message, url, ...(finalUrl ? { finalUrl } : {}) };
}

async function fetchResource(
  ctx: PackContext,
  url: string,
  kind: ResourceKind,
): Promise<ResourceResult> {
  const key = `${kind}:${url}`;
  const stage = KIND_STAGE[kind];
  const counter = stage ? ctx.progress[stage] : null;
  if (stage && counter && !counter.planned.has(url)) {
    counter.planned.add(url);
    reportStageProgress(ctx, stage);
  }
  const markDone = () => {
    if (!stage || !counter || counter.done.has(url)) return;
    counter.done.add(url);
    reportStageProgress(ctx, stage);
  };
  const cached = ctx.cache.get(key);
  if (cached) {
    if (stage) void cached.then(markDone, markDone);
    return cached;
  }

  // Cloudflare Workers allow only a small number of subrequests per invocation.
  // Stop before that limit, leave the URL uncached, and let the next worker
  // invocation continue from the same resource cache.
  if (ctx.runFetches >= ctx.runFetchLimit) {
    ctx.pending.add(url);
    ctx.deferred.count += 1;
    return {
      ok: false,
      url,
      finalUrl: url,
      kind,
      status: 0,
      mime: '',
      bytes: 0,
      reason: 'deferred',
    };
  }

  const pending = (async (): Promise<ResourceResult> => {
    const failResult = (reason: string): ResourceResult => ({
      ok: false,
      url,
      finalUrl: url,
      kind,
      status: 0,
      mime: '',
      bytes: 0,
      reason,
    });

    if (isTrackerUrl(url)) return failResult('tracker');
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return failResult('invalid');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return failResult('invalid');
    if (!isPublicHost(parsed.hostname)) return failResult('private');
    if (Date.now() > ctx.deadline) return failResult('timeout');
    const maxPackFetches = ctx.advanced ? ADVANCED_MAX_PACK_FETCHES : MAX_PACK_FETCHES;
    const maxRawBytes = ctx.advanced ? ADVANCED_MAX_RAW_BYTES : MAX_RAW_BYTES;
    const limit = (ctx.advanced ? ADVANCED_KIND_LIMITS : KIND_LIMITS)[kind];
    if (ctx.fetchCount >= maxPackFetches) {
      if (!ctx.limitWarned) {
        ctx.limitWarned = true;
        addNote(ctx, `Some resources were left out after ${maxPackFetches} downloads.`);
      }
      return failResult('fetch-limit');
    }
    if (ctx.kindFetches[kind] >= limit.maxFetches) return failResult('kind-limit');
    if (ctx.kindBytes[kind] >= limit.total) return failResult('budget');
    if (ctx.rawBytes >= maxRawBytes) {
      if (!ctx.limitWarned) {
        ctx.limitWarned = true;
        addNote(ctx, 'Some resources were left out to keep the snapshot under its size limit.');
      }
      return failResult('size-limit');
    }

    ctx.fetchCount += 1;
    ctx.runFetches += 1;
    ctx.kindFetches[kind] += 1;

    let response: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remaining = ctx.deadline - Date.now();
      if (remaining <= 0) return failResult('timeout');
      const assetTimeout = Math.max(250, Math.min(PACK_ASSET_TIMEOUT_MS, remaining));
      const itemStarted = Date.now();
      try {
        const fetchHeaders: Record<string, string> = {
          'User-Agent': USER_AGENT,
          Accept: acceptFor(kind),
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
          Referer: ctx.pageUrl,
        };
        if (packFetchImpl) fetchHeaders['X-WM-Kind'] = kind;
        const next = await (packFetchImpl || fetch)(url, {
          method: 'GET',
          redirect: 'follow',
          headers: fetchHeaders,
          signal: AbortSignal.timeout(assetTimeout),
        });
        if (
          (next.status === 502 || next.status === 503 || next.status === 504) &&
          attempt === 0 &&
          ctx.deadline - Date.now() > 1000
        ) {
          try {
            await next.body?.cancel();
          } catch {
            // Nothing to clean up.
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
        response = next;
        break;
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        if (name === 'TimeoutError' || name === 'AbortError') {
          if (assetTimeout >= PACK_ASSET_TIMEOUT_MS - 100) {
            ctx.stalledCount += 1;
            ctx.slowestStallMs = Math.max(ctx.slowestStallMs, Date.now() - itemStarted);
          }
          return failResult('timeout');
        }
        if (attempt === 0 && ctx.deadline - Date.now() > 1000) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
        return failResult('fetch-error');
      }
    }
    if (!response) return failResult('fetch-error');

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to clean up.
      }
      return failResult(`http-${response.status}`);
    }

    const lengthHeader = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(lengthHeader) && lengthHeader > limit.perFile) {
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to clean up.
      }
      return failResult('too-large');
    }

    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch {
      return failResult('read-error');
    }
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > limit.perFile) return failResult('too-large');
    if (ctx.kindBytes[kind] + bytes.byteLength > limit.total) return failResult('budget');
    if (ctx.rawBytes + bytes.byteLength > maxRawBytes) {
      if (!ctx.limitWarned) {
        ctx.limitWarned = true;
        addNote(ctx, 'Some resources were left out to keep the snapshot under its size limit.');
      }
      return failResult('size-limit');
    }

    const headerMime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const mime = headerMime && headerMime !== 'application/octet-stream' ? headerMime : extensionMime(url) || 'application/octet-stream';
    const rawFinalUrl = response.headers.get('x-wm-final-url');
    let finalUrl = response.url || url;
    if (rawFinalUrl) {
      try {
        finalUrl = decodeURIComponent(rawFinalUrl);
      } catch {
        finalUrl = rawFinalUrl;
      }
    }
    const textual =
      kind === 'css' || kind === 'js' || TEXT_MIME_RE.test(mime) || (kind === 'data' && /json|text|xml|csv|javascript/i.test(mime));

    const result: ResourceResult = {
      ok: true,
      url,
      finalUrl,
      kind,
      status: response.status,
      mime,
      bytes: bytes.byteLength,
    };

    ctx.rawBytes += bytes.byteLength;
    ctx.kindBytes[kind] += bytes.byteLength;
    if (mime === 'application/wasm') ctx.stats.wasm = (ctx.stats.wasm ?? 0) + 1;

    if (textual) {
      result.text = decodeBytes(bytes, response.headers.get('content-type') ?? mime);
    } else {
      result.base64 = toBase64(bytes);
    }

    ctx.anyByUrl.set(url, result);
    return result;
  })();

  ctx.cache.set(key, pending);
  if (stage) void pending.then(markDone, markDone);
  return pending;
}

function replaceAsync(
  input: string,
  regex: RegExp,
  replacer: (...args: string[]) => Promise<string>,
): Promise<string> {
  const matches: Array<{ match: RegExpExecArray; index: number }> = [];
  const copy = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let match: RegExpExecArray | null;
  while ((match = copy.exec(input)) !== null) {
    matches.push({ match, index: match.index });
    if (match[0].length === 0) copy.lastIndex += 1;
  }
  if (matches.length === 0) return Promise.resolve(input);
  return (async () => {
    let out = '';
    let last = 0;
    for (const item of matches) {
      out += input.slice(last, item.index);
      const args = item.match.slice(0);
      args.push(String(item.index), input);
      out += await replacer(...(args as string[]));
      last = item.index + item.match[0].length;
    }
    out += input.slice(last);
    return out;
  })();
}

function fontFaceRanges(css: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = new RegExp(FONT_FACE_RE.source, FONT_FACE_RE.flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function insideRanges(index: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

function fontFormatRank(raw: string): number {
  if (/\.woff2(?:[?#]|$)/i.test(raw)) return 4;
  if (/\.woff(?:[?#]|$)/i.test(raw)) return 3;
  if (/\.(?:ttf|otf)(?:[?#]|$)/i.test(raw)) return 2;
  if (/\.eot(?:[?#]|$)/i.test(raw)) return 1;
  return 0;
}

function stripLegacyFontFallbacks(css: string): string {
  return css.replace(FONT_FACE_RE, (block) => {
    const urls = [...block.matchAll(CSS_URL_RE)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
    if (urls.length < 2) return block;
    let best = 0;
    for (const raw of urls) best = Math.max(best, fontFormatRank(raw));
    if (best === 0) return block;
    return block.replace(CSS_URL_RE, (full, dq: string, sq: string, bare: string) => {
      const raw = dq ?? sq ?? bare ?? '';
      return fontFormatRank(raw) < best ? 'url("data:,")' : full;
    });
  });
}

async function collectCss(
  ctx: PackContext,
  cssText: string,
  cssBaseUrl: string,
  depth = 0,
  seen = new Set<string>(),
): Promise<string> {
  let out = stripLegacyFontFallbacks(cssText);
  if (depth <= MAX_IMPORT_DEPTH) {
    out = await replaceAsync(out, CSS_IMPORT_RE, async (...args: string[]) => {
      const dq = args[1];
      const sq = args[2];
      const bare = args[3];
      const media = (args[4] ?? '').trim();
      const raw = dq || sq || bare;
      if (!raw || /^(?:data:|blob:)/i.test(raw)) return '';
      if (isTrackerUrl(raw)) return '';
      const resolvedBase = raw.startsWith('//') ? `https:${raw}` : raw;
      const url = resolveHttp(resolvedBase, cssBaseUrl);
      if (!url || seen.has(url)) return '';
      seen.add(url);
      const res = await fetchResource(ctx, url, 'css');
      if (!res.ok || !res.text) {
        ctx.stats.skipped += 1;
        return '';
      }
      ctx.stats.stylesheets += 1;
      const nested = await collectCss(ctx, res.text, res.finalUrl || url, depth + 1, seen);
      if (media && !/^(?:all|screen)$/i.test(media)) return `@media ${media} {${nested}}`;
      return nested;
    });
  }

  const fontRanges = fontFaceRanges(out);
  out = out.replace(CSS_URL_RE, (full, dq: string, sq: string, bare: string, offset: number) => {
    const raw = dq ?? sq ?? bare ?? '';
    if (!raw || /^(?:data:|blob:|#|about:|javascript:)/i.test(raw)) return full;
    if (isTrackerUrl(raw)) return 'url("data:,")';
    const url = resolveHttp(raw, cssBaseUrl);
    if (!url) return 'url("data:,")';
    const kind: ResourceKind = insideRanges(offset, fontRanges) ? 'font' : 'image';
    const existing = ctx.cssAssets.get(url);
    if (!existing || existing === 'image') ctx.cssAssets.set(url, kind);
    return `url("${url}")`;
  });
  return out;
}

function finalizeCss(css: string, assets: Map<string, string>): string {
  const out = css.replace(CSS_URL_RE, (full, dq: string, sq: string, bare: string) => {
    const raw = dq ?? sq ?? bare ?? '';
    if (!raw) return full;
    if (/^(?:data:|blob:|#|about:|javascript:)/i.test(raw)) return full;
    const mapped = assets.get(raw);
    return mapped ? `url("${mapped}")` : 'url("data:,")';
  });
  // An empty font face makes Chromium's text shaper fail when the page tries
  // to render text with it. Drop only faces that have no real font data.
  return out.replace(/@font-face\s*\{[^{}]*\}/gi, (rule) =>
    /url\(\s*["']?data:,\s*["']?\s*\)/i.test(rule) ? '' : rule,
  );
}

function looksLikeTrackerScript(code: string): boolean {
  // Large inline scripts are usually the app bootstrap or its preloaded
  // state. They can mention analytics domains in their config, so do not drop
  // them just because a tracker domain appears in the text.
  if (code.trim().length > 40_000) return false;
  // Strip comments first: page scripts often explain ad setup in comments
  // (Marble Maze does). Dropping those scripts removes their page handlers.
  const live = code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  // Selectors such as $('.ad-section > .adsbygoogle:visible') are page layout,
  // not ad loaders. Only drop the real adsbygoogle loader assignment or push.
  const trackerScan = live.replace(/\badsbygoogle\b/g, 'adslot');
  return (
    TRACKER_RE.test(trackerScan) ||
    /\bgtag\s*\(\s*['"]config['"]/.test(live) ||
    /\bfbq\s*\(\s*['"](?:init|track)/.test(live) ||
    /\b_hsq\.push\b/.test(live) ||
    /\badsbygoogle\s*(?:=|\.[ \t]*push\b)/.test(live)
  );
}

interface RuntimeCandidate {
  url: string;
  method: string;
}

function scanRuntimeCandidates(
  code: string,
  documentBase: string,
  ctx: PackContext,
  out: Map<string, RuntimeCandidate>,
): void {
  const runtimeCap = (ctx.advanced ? ADVANCED_MAX_RUNTIME_ENDPOINTS : MAX_RUNTIME_ENDPOINTS) * 2;
  if (!code || out.size >= runtimeCap) return;
  const add = (raw: string, method = 'GET') => {
    if (out.size >= runtimeCap) return;
    if (!raw || raw.length > 500) return;
    if (/[\s`${}<>"'\\]/.test(raw)) return;
    if (/^(?:data:|blob:|about:|javascript:|mailto:|tel:)/i.test(raw)) return;
    if (/\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|woff2?|ttf|otf|mp[34]|webm|ogg|wav)(?:[?#]|$)/i.test(raw)) return;
    const resolved = resolveHttp(raw.startsWith('//') ? `https:${raw}` : raw, documentBase);
    if (!resolved) return;
    if (resolved === ctx.pageUrl || resolved === ctx.baseUrl) return;
    if (isTrackerUrl(resolved) || isStaticDocNoiseUrl(resolved)) return;
    if (out.has(resolved)) return;
    out.set(resolved, { url: resolved, method: method.toUpperCase() });
  };

  const getPatterns = [
    /\bfetch\s*\(\s*(['"`])([^'"`\n]{1,400})\1/g,
    /\bnew\s+Request\s*\(\s*(['"`])([^'"`\n]{1,400})\1/g,
    /\b(?:axios|got|ky|request|http)\s*\.\s*get\s*\(\s*(['"`])([^'"`\n]{1,400})\1/g,
    /\b(?:jQuery|\$)\.(?:getJSON|getScript|get)\s*\(\s*(['"`])([^'"`\n]{1,400})\1/g,
    /\b(?:loadJSON|loadStrings|loadTable|loadXML|d3\.json|d3\.csv|d3\.tsv|d3\.text)\s*\(\s*(['"`])([^'"`\n]{1,400})\1/g,
  ];
  for (const re of getPatterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(code)) !== null) {
      const tail = code.slice(match.index, match.index + 260);
      if (/\bmethod\s*:\s*['"](?!GET['"])/i.test(tail)) continue;
      add(match[2]);
    }
  }

  const templatePrefixRe = /`([A-Za-z0-9_\-./]{1,160}\/)\$\{/g;
  let tpl: RegExpExecArray | null;
  while ((tpl = templatePrefixRe.exec(code)) !== null) {
    if (ctx.runtimePathPrefixes.size < 8) ctx.runtimePathPrefixes.add(tpl[1]);
  }

  const xhrRe = /\.open\s*\(\s*(['"`])\s*([A-Za-z]+)\s*\1\s*,\s*(['"`])([^'"`\n]{1,400})\3/g;
  let xhr: RegExpExecArray | null;
  while ((xhr = xhrRe.exec(code)) !== null) {
    if (xhr[2].toUpperCase() !== 'GET') continue;
    add(xhr[4]);
  }

  const jsonLikeRe = /(['"`])([^'"`\s]{1,300}?\.(?:json|geojson|topojson|csv|tsv|xml|txt)(?:\?[^'"`\s]*)?)\1/g;
  let jm: RegExpExecArray | null;
  while ((jm = jsonLikeRe.exec(code)) !== null) {
    add(jm[2]);
  }

  // Next.js and other apps often put API paths in variables before fetch(),
  // so a direct fetch('literal') scan misses them. Capture same-origin API
  // path literals as GET boot data; runtime lookup then serves them offline.
  const apiLiteralRe = /["'`](\/(?:api|graphql|v\d+|ajax)\/[A-Za-z0-9_\-./?=&%:]{1,180})["'`]/g;
  let am: RegExpExecArray | null;
  while ((am = apiLiteralRe.exec(code)) !== null) {
    add(am[1]);
  }

  // Some sites keep an API base on another host such as api.example.org and
  // pass relative paths like "/proxy/featured" to their request helper. Collect
  // those pieces so the offline shim can serve boot data from the same site.
  try {
    const pageHost = new URL(ctx.pageUrl).hostname;
    const baseRe = /https?:\/\/api\.[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::\d+)?/gi;
    let baseMatch: RegExpExecArray | null;
    while ((baseMatch = baseRe.exec(code)) !== null) {
      const resolvedBase = resolveHttp(baseMatch[0], documentBase);
      if (!resolvedBase) continue;
      try {
        const baseHost = new URL(resolvedBase).hostname;
        if (siteDomain(baseHost) !== siteDomain(pageHost)) continue;
      } catch {
        continue;
      }
      if (ctx.apiBases.size < 4) ctx.apiBases.add(resolvedBase.replace(/\/+$/, ''));
    }
    const apiPathRe = /["'`](\/(?:proxy|api|v\d+|graphql|ajax)[A-Za-z0-9_\-./?=&%:]{1,120})["'`]/g;
    let pathMatch: RegExpExecArray | null;
    while ((pathMatch = apiPathRe.exec(code)) !== null) {
      if (ctx.apiPaths.size < 16) ctx.apiPaths.add(pathMatch[1]);
    }
  } catch {
    // Keep scanning other candidates.
  }
}

function looksLikeAssetString(value: string): boolean {
  return (
    IMAGE_EXT_RE.test(value) ||
    MEDIA_EXT_RE.test(value) ||
    FONT_EXT_RE.test(value) ||
    /\.(?:json|html?|wasm|txt|xml|csv|geojson)(?:[?#]|$)/i.test(value)
  );
}

function collectRuntimeAssetRefs(
  ctx: PackContext,
  text: string,
  refs: Map<string, ResourceKind>,
  baseUrl: string = ctx.baseUrl,
): void {
  const cap = ctx.advanced ? 160 : 48;
  if (!text || refs.size >= cap) return;
  let nodes = 0;
  const addCandidate = (rawValue: string) => {
    if (refs.size >= cap) return;
    const value = rawValue.trim();
    if (!value || value.length > 400) return;
    if (/^(?:data:|blob:|javascript:|#)/i.test(value)) return;
    if (isTrackerUrl(value)) return;
    if (!looksLikeAssetString(value)) return;
    const candidates: string[] = [];
    const direct = resolveHttp(value, baseUrl);
    const plainName = !value.includes('/') && !/^https?:/i.test(value);
    if (!plainName && direct) candidates.push(direct);
    if (plainName) {
      if (direct) candidates.push(direct);
      let added = 0;
      for (const prefix of baseUrl === ctx.baseUrl ? ctx.runtimePathPrefixes : []) {
        if (added >= 2) break;
        const joined = resolveHttp(`${prefix}${value}`, ctx.baseUrl);
        if (joined && !candidates.includes(joined)) {
          candidates.push(joined);
          added += 1;
        }
      }
    }
    if (candidates.length === 0 && direct) candidates.push(direct);
    for (const url of candidates) {
      if (/\.wasm(?:[?#]|$)/i.test(url)) {
        if (!refs.has(url)) refs.set(url, 'data');
      } else if (!refs.has(url)) {
        refs.set(url, guessKind(url));
      }
    }
  };
  const visit = (value: unknown) => {
    if (nodes > 2500 || refs.size >= cap) return;
    nodes += 1;
    if (typeof value === 'string') {
      addCandidate(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 400)) visit(item);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>).slice(0, 400)) visit(item);
    }
  };
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    parsed = null;
  }
  if (parsed !== null) {
    visit(parsed);
    return;
  }
  if (/<html|<body|<div/i.test(text) && text.length > 100_000) return;
  const re = /(?:https?:\/\/[^\s"'<>]+|(?:\.{0,2}\/|\/)?[A-Za-z0-9_\-./]+\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp3|mp4|webm|ogg|oga|wav|m4a|glb|gltf|ktx2|hdr|json|html?|wasm))/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null && refs.size < cap) {
    addCandidate(match[0]);
  }
}

function collectScriptAssetRefs(
  ctx: PackContext,
  code: string,
  sourceBase: string,
  refs: Map<string, ResourceKind>,
): void {
  const cap = ctx.advanced ? 300 : 140;
  if (!code || refs.size >= cap) return;
  // Large vendor bundles can be several megabytes. Scan their head and tail;
  // app asset paths live near the entry code and manifest table, not deep in
  // minified library bodies.
  const scanCode =
    code.length <= 1_200_000 ? code : `${code.slice(0, 600_000)}\n${code.slice(-600_000)}`;
  const ext = ctx.advanced
    ? 'png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|m4a|webm|ogg|oga|wav|flac|mov|glb|gltf|ktx2|hdr|json|html?|xml|csv|geojson|css'
    : 'png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|m4a|webm|ogg|oga|wav|flac|mov|glb|gltf|ktx2|hdr|css';
  const re = new RegExp(
    "[\"'`]([^\"'\\s<>]{1,360}?\\.(?:" + ext + ")(?:[?#][^\"'`\\s<>]*)?)[\"'`]",
    "gi",
  );
  let match: RegExpExecArray | null;
  while ((match = re.exec(scanCode)) !== null && refs.size < cap) {
    const raw = match[1];
    if (!raw || raw.length > 360) continue;
    if (/^(?:data:|blob:|about:|javascript:|#)/i.test(raw)) continue;
    if (raw.includes('${') || raw.includes('\\')) continue;
    // Minified bundles contain template fragments with code punctuation inside
    // apparent asset strings. They turn into bogus fetch-assets requests.
    if (/[`"'<>(){}\[\]\s]|%60/.test(raw)) continue;
    if (/\.html?(?:[?#]|$)/i.test(raw) && /^(?:\/\/|https?:)/i.test(raw) === false && raw.includes('://')) continue;
    const base = raw.startsWith('./') || raw.startsWith('../') ? sourceBase : ctx.baseUrl;
    const resolved = resolveHttp(raw, base);
    if (!resolved || isTrackerUrl(resolved) || isStaticDocNoiseUrl(resolved)) continue;
    if (/\.wasm(?:[?#]|$)/i.test(resolved)) continue;
    if (/\.rtl\.(?:min\.)?css(?:[?#]|$)/i.test(resolved)) continue;
    if (/\/$/.test(resolved)) continue;
    const kind: ResourceKind = /\.wasm(?:[?#]|$)/i.test(resolved)
      ? 'data'
      : /\.(?:json|html?|txt|xml|csv|geojson)(?:[?#]|$)/i.test(resolved)
        ? 'data'
        : /\.css(?:[?#]|$)/i.test(resolved)
          ? 'css'
          : guessKind(resolved);
    const existing = refs.get(resolved);
    if (!existing || existing === 'image') refs.set(resolved, kind);
  }
}

interface WorkerRef {
  url: string;
  module: boolean;
}

function collectWorkerRefs(
  ctx: PackContext,
  code: string,
  sourceBase: string,
  out: Map<string, WorkerRef>,
): void {
  if (!ctx.advanced || !code || !/Worker/.test(code) || out.size >= 16) return;
  const add = (raw: string, base: string, tail: string) => {
    if (out.size >= 16) return;
    const resolved = resolveHttp(raw, base);
    if (!resolved || isTrackerUrl(resolved)) return;
    if (!/\.m?js(?:[?#]|$)/i.test(resolved)) return;
    if (/\.(?:html?|css|json|png|jpe?g|gif|webp|svg|wasm|mp3|ogg|wav|woff2?)(?:[?#]|$)/i.test(resolved)) return;
    const module = /type\s*:\s*["']module["']/i.test(tail);
    const existing = out.get(resolved);
    if (existing) existing.module = existing.module || module;
    else out.set(resolved, { url: resolved, module });
  };
  const newUrlRe =
    /new\s+Worker\s*\(\s*new\s+URL\s*\(\s*(["'`])([^"'`\n]{1,300})\1\s*,\s*import\.meta\.url(?:\s*\.\s*href)?\s*\)([\s\S]{0,160})/g;
  let match: RegExpExecArray | null;
  while ((match = newUrlRe.exec(code)) !== null) {
    add(match[2], sourceBase, match[3] || '');
  }
  const plainRe = /new\s+Worker\s*\(\s*(["'`])([^"'`\n]{1,300})\1([\s\S]{0,160})/g;
  while ((match = plainRe.exec(code)) !== null) {
    const raw = match[2];
    const base = raw.startsWith('./') || raw.startsWith('../') ? sourceBase : ctx.baseUrl;
    add(raw, base, match[3] || '');
  }
}

interface ImportSpecifier {
  spec: string;
  dynamic: boolean;
}

async function collectWorkerScript(ctx: PackContext, ref: WorkerRef): Promise<void> {
  if (!ctx.advanced || ctx.workers.has(ref.url) || ctx.workerLoading.has(ref.url)) return;
  if (ctx.workers.size >= 16) return;
  ctx.workerLoading.add(ref.url);
  let code = '';
  let baseUrl = ref.url;
  let isModule = ref.module;
  if (isModule) {
    const ok = await collectModule(ctx, ref.url, 0);
    const entry = ctx.moduleSources.get(ref.url);
    if (ok && entry) {
      code = rewriteModuleSpecifiers(entry.code, entry.baseUrl || ref.url, ctx.importMap);
      baseUrl = entry.baseUrl || ref.url;
    }
  } else {
    const res = await fetchResource(ctx, ref.url, 'js');
    if (res.ok && res.text) {
      code = res.text;
      baseUrl = res.finalUrl || ref.url;
      collectWorkerRefs(ctx, code, baseUrl, ctx.workerRefs);
    }
  }
  if (code && ctx.workers.size < 16) {
    ctx.workers.set(ref.url, encodeInlineJsDataUrl(code));
    ctx.stats.workers = (ctx.stats.workers ?? 0) + 1;
  }
  ctx.workerLoading.delete(ref.url);
}

function extractImportSpecifiers(code: string): ImportSpecifier[] {
  const specs: ImportSpecifier[] = [];
  const seen = new Map<string, number>();
  const add = (spec: string, dynamic: boolean) => {
    const value = spec.trim();
    if (!value) return;
    if (/^(?:data:|blob:|node:)/i.test(value)) return;
    const existing = seen.get(value);
    if (existing !== undefined) {
      if (!dynamic) specs[existing].dynamic = false;
      return;
    }
    seen.set(value, specs.length);
    specs.push({ spec: value, dynamic });
  };
  const staticPatterns = [
    /\bimport\s+(['"])([^'"\n]+)\1/g,
    /\b(?:import|export)\b[^;'"`]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
  ];
  for (const re of staticPatterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(code)) !== null) add(match[2], false);
  }
  const dynamicRe = /\bimport\s*\(\s*(['"`])([^'"`\n]+)\1/g;
  let dynamicMatch: RegExpExecArray | null;
  while ((dynamicMatch = dynamicRe.exec(code)) !== null) {
    if (dynamicMatch[2].includes('${')) continue;
    add(dynamicMatch[2], true);
  }
  return specs;
}

function isLocaleChunk(url: string): boolean {
  return /\/(?:locales?|i18n|translations?|lang)\//i.test(url) || /\/(?:locales?|i18n|translations?)[-_.]/i.test(url);
}

function rewriteVitePreloadHelper(code: string): string | null {
  if (!code.includes('vite:preloadError') || !code.includes('modulepreload')) return null;
  const exp = code.match(/export\s*\{\s*([^}]*)\}/);
  if (!exp) return null;
  const parts = exp[1].split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length !== 1) return null;
  const alias = parts[0].match(/^([A-Za-z_$][\w$]*)\s+as\s+_$/);
  if (!alias) return null;
  // Vite's preload helper inserts live-origin <link> tags for lazy chunks and
  // CSS. Those links fail inside the offline CSP and reject the lazy import.
  // Load packed CSS as a data URL instead, and let dynamic import() use the
  // import map for the JS chunks.
  return (
    'globalThis.process??={};globalThis.process.env??={};' +
    'async function __wmOfflinePreload(importer,deps){' +
    'try{if(Array.isArray(deps)){for(const dep of deps){try{' +
    'if(typeof dep==="string"&&/\\.css(?:[?#]|$)/.test(dep)&&typeof window.__wmLoadPackedStyle==="function"){await window.__wmLoadPackedStyle(dep);}' +
    '}catch(e){}}}}catch(e){}return importer();}' +
    'export{__wmOfflinePreload as _};'
  );
}

function resolveImportMapSpecifier(
  spec: string,
  baseUrl: string,
  importMap?: Map<string, string>,
): string | null {
  if (!importMap || importMap.size === 0) return null;
  if (/^(?:\.{0,2}\/|https?:\/\/|data:|blob:)/i.test(spec)) return null;
  let matchedKey = '';
  let matchedValue = '';
  for (const [key, value] of importMap) {
    if (key === spec) {
      matchedKey = key;
      matchedValue = value;
      break;
    }
    if (key.endsWith('/') && spec.startsWith(key) && key.length > matchedKey.length) {
      matchedKey = key;
      matchedValue = value;
    }
  }
  if (!matchedValue) return null;
  const rest = matchedKey.endsWith('/') ? spec.slice(matchedKey.length) : '';
  const target = matchedKey.endsWith('/') ? `${matchedValue}${rest}` : matchedValue;
  try {
    return new URL(target, baseUrl).href;
  } catch {
    return null;
  }
}

function resolveModuleSpecifier(spec: string, baseUrl: string, importMap?: Map<string, string>): string | null {
  if (/^(?:\.{0,2}\/|https?:\/\/)/i.test(spec)) {
    try {
      return new URL(spec, baseUrl).href;
    } catch {
      return null;
    }
  }
  return resolveImportMapSpecifier(spec, baseUrl, importMap);
}

function rewriteDynamicImportExpressions(code: string, moduleUrl: string): string {
  const isIdent = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
  const out: string[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < code.length) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      out.push(code.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      let j = i + 2;
      while (j < code.length && code[j] !== '\n') j += 1;
      out.push(code.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      let j = i + 2;
      while (j < code.length && !(code[j] === '*' && code[j + 1] === '/')) j += 1;
      j = Math.min(code.length, j + 2);
      out.push(code.slice(i, j));
      i = j;
      continue;
    }
    if (ch === 'i' && code.startsWith('import', i)) {
      const prev = i > 0 ? code[i - 1] : '';
      let j = i + 6;
      while (j < code.length && /\s/.test(code[j])) j += 1;
      if ((!prev || (!isIdent(prev) && prev !== '.' && prev !== '$')) && code[j] === '(') {
        let depth = 0;
        let quote = '';
        let k = j;
        for (; k < code.length; k += 1) {
          const c = code[k];
          if (quote) {
            if (c === '\\') {
              k += 1;
              continue;
            }
            if (c === quote) quote = '';
            continue;
          }
          if (c === '"' || c === "'" || c === '`') {
            quote = c;
            continue;
          }
          if (c === '/' && code[k + 1] === '/') {
            while (k < code.length && code[k] !== '\n') k += 1;
            continue;
          }
          if (c === '/' && code[k + 1] === '*') {
            k += 2;
            while (k < code.length && !(code[k] === '*' && code[k + 1] === '/')) k += 1;
            k += 1;
            continue;
          }
          if (c === '(') depth += 1;
          else if (c === ')') {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        if (k < code.length) {
          const arg = code.slice(j + 1, k).trim();
          const simpleLiteral =
            /^(['"])(?:[^'"\\]|\\.)*\1$/.test(arg) ||
            (/^`(?:[^`\\]|\\.)*`$/.test(arg) && !arg.includes('${'));
          if (arg && !simpleLiteral) {
            out.push(`window.__wmImport((${arg}), ${JSON.stringify(moduleUrl)})`);
            i = k + 1;
            continue;
          }
        }
      }
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

/**
 * Packed pages run inside a cross-origin player iframe. Some site scripts
 * assume they are the top frame and read top.document or top.location; those
 * reads throw SecurityError and break the page's own startup. Keep the reads
 * inside a safe fallback to the current document/location so the packed page
 * does not touch frame internals it cannot read, while keeping top !== self
 * intact for sites that check their own embed policy.
 */
export function guardCrossOriginFrameAccess(code: string): string {
  if (!code) return code;
  // The API and the browser packer can both run this guard on one script.
  // Once guarded, leave the fallback wrappers alone so nested reads are not
  // generated around the same expression.
  if (code.includes('_wmFrameRead')) return code;
  if (
    !/\.(?:top|parent)\.(?:document|location)\b/.test(code) &&
    !/location\.search\s*:\s*[A-Za-z_$]/.test(code) &&
    !/\.parentNode\.replaceChild\s*\(/.test(code)
  ) {
    return code;
  }
  let out = code;
  // Some sites schedule a node swap with setTimeout while another site
  // script has already detached that placeholder. Skip the swap when the
  // placeholder has no parent, instead of throwing a TypeError at the timer.
  out = out.replace(
    /\b([A-Za-z_$][\w$]*)\.parentNode\.replaceChild\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*\)/g,
    '($1.parentNode&&$1.parentNode.replaceChild($2,$1))',
  );
  // BBC's dotcom bootstrap reads top.location.search when it thinks it is
  // embedded. The fallback is its own current location search value.
  out = out.replace(
    /\{\s*top\s*:\s*([A-Za-z_$][\w$]*)\s*,\s*self\s*:\s*([A-Za-z_$][\w$]*)\s*\}\s*=\s*window\s*,\s*([A-Za-z_$][\w$]*)\s*=\s*\1\s*!==\s*\2\s*\?\s*\1\.location\.search\s*:\s*([A-Za-z_$][\w$]*)/g,
    (_full, topVar: string, selfVar: string, resultVar: string, fallback: string) =>
      `{top:${topVar},self:${selfVar}}=window,${resultVar}=${fallback}`,
  );
  // Leave document.cookie probes alone: sites often wrap them in their own
  // try/catch to decide whether the top frame is same-origin. Swallowing the
  // throw makes the site return a cross-origin top window as an alias and
  // crash later when it reads .document from that alias.
  // Match the whole dotted owner chain (for example a.j.top.location).
  // Matching only the last identifier leaves a dangling prefix such as
  // "a.(function(){...})()", which makes YouTube's packed scripts fail to
  // parse with "Unexpected token '('".
  out = out.replace(
    /\b((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\.(top|parent)\.document\b(?!\s*\.cookie\b)/g,
    (full, owner: string, side: string, offset: number, whole: string) => {
      // A bare `parent.document;` statement is usually a same-origin probe
      // inside the site's own try/catch (HubSpot walks parent frames this
      // way). Let it throw as before so the site's catch stops the walk.
      const before = whole.slice(Math.max(0, offset - 16), offset);
      const after = whole.slice(offset + full.length, offset + full.length + 8);
      if (/^\s*;/.test(after) && /(?:^|[;{}])\s*$/.test(before)) return full;
      return `(function(){try{return ${owner}.${side}.document}catch(_wmFrameRead){return document}})()`;
    },
  );
  out = out.replace(
    /\b((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\.(top|parent)\.location\b/g,
    (_full, owner: string, side: string) =>
      `(function(){try{var _wmL=${owner}.${side}.location;if(_wmL.href)return _wmL}catch(_wmFrameRead){}return location})()`,
  );
  return out;
}

function rewriteModuleSpecifiers(code: string, moduleUrl: string, importMap?: Map<string, string>): string {
  const preloadHelper = rewriteVitePreloadHelper(code);
  if (preloadHelper) return guardCrossOriginFrameAccess(preloadHelper);
  const rewriteSpec = (spec: string): string => {
    if (/^(?:\.{0,2}\/|https?:\/\/)/i.test(spec)) {
      const resolved = spec.startsWith('//')
        ? `https:${spec}`
        : (() => {
            try {
              return new URL(spec, moduleUrl).href;
            } catch {
              return spec;
            }
          })();
      if (!resolved || isTrackerUrl(resolved)) return spec;
      return resolved;
    }
    const mapped = resolveImportMapSpecifier(spec, moduleUrl, importMap);
    if (mapped && !isTrackerUrl(mapped)) return mapped;
    return spec;
  };
  let out = code.replace(
    /(\b(?:import|export)\b[^;'"`]*?\bfrom\s*)(['"])([^'"\n]+)\2/g,
    (_full, pre: string, quote: string, spec: string) => {
      const next = rewriteSpec(spec);
      return `${pre}${quote}${next}${quote}`;
    },
  );
  out = out.replace(
    /(\bimport\s*)(['"])([^'"\n]+)\2/g,
    (_full, pre: string, quote: string, spec: string) => {
      const next = rewriteSpec(spec);
      return `${pre}${quote}${next}${quote}`;
    },
  );
  out = out.replace(
    /(\bimport\s*\(\s*)(['"`])([^'"`\n]+)\2(\s*\))/g,
    (_full, pre: string, quote: string, spec: string, post: string) => {
      if (spec.includes('${')) return `${pre}${quote}${spec}${quote}${post}`;
      const next = rewriteSpec(spec);
      return `${pre}${quote}${next}${quote}${post}`;
    },
  );
  // Native import() resolves relative to the data: URL module base, which has
  // no path. Dynamic webpack chunk imports such as import("./" + p.u(e)) must
  // resolve against the original module URL and then go through the capture
  // helper, which can serve packed or on-demand chunks as data: modules.
  out = rewriteDynamicImportExpressions(out, moduleUrl);
  // Data-URL modules have a non-hierarchical base, so import.meta.resolve()
  // fails for root-relative paths such as Vite's preload chunks. Resolve them
  // against the original page URL through the runtime shim instead.
  out = out.replace(/\bimport\.meta\.resolve\b/g, 'window.__wmResolveSpecifier');
  // Keep the original module address so new URL('./worker.js', import.meta.url)
  // still resolves the packed worker instead of throwing on the data: URL.
  out = out.split('import.meta.url').join(JSON.stringify(moduleUrl));
  return guardCrossOriginFrameAccess(out);
}

async function collectModule(ctx: PackContext, url: string, depth: number, staticGraph = true): Promise<boolean> {
  const moduleCap = ctx.advanced ? ADVANCED_MAX_MODULE_ASSETS : MAX_MODULE_ASSETS;
  if (ctx.moduleSources.has(url)) return true;
  if (depth > 6 || ctx.moduleSources.size >= moduleCap) return false;
  if (ctx.moduleLoading.has(url)) return true;
  const normalized = resolveHttp(url, ctx.pageUrl);
  if (!normalized || isTrackerUrl(normalized)) return false;
  if (ctx.moduleSources.has(normalized)) return true;
  if (ctx.moduleLoading.has(normalized)) return true;
  if (ctx.moduleSources.size >= moduleCap) return false;
  ctx.moduleLoading.add(normalized);
  const res = await fetchResource(ctx, normalized, 'js');
  if (!res.ok || !res.text) {
    ctx.moduleLoading.delete(normalized);
    return false;
  }
  ctx.moduleSources.set(normalized, { code: res.text, baseUrl: res.finalUrl || normalized });
  const specs = extractImportSpecifiers(res.text);
  const ordered = [...specs.filter((item) => !item.dynamic), ...specs.filter((item) => item.dynamic)];
  const childTasks: Array<Promise<boolean>> = [];
  for (const item of ordered) {
    if (ctx.moduleSources.size >= moduleCap) break;
    if (Date.now() >= ctx.deadline) break;
    // Entry/static-graph modules may lazy-load route chunks. A lazy chunk's
    // own dynamic imports usually point at optional catalogs (icons, starter
    // packs, editor toys) that are not needed to render the current page, so
    // only follow static imports inside lazy chunks.
    if (item.dynamic && !staticGraph) continue;
    const resolved = resolveModuleSpecifier(item.spec, res.finalUrl || normalized, ctx.importMap);
    if (!resolved) continue;
    const httpResolved = resolveHttp(resolved, ctx.pageUrl);
    if (!httpResolved) continue;
    if (item.dynamic && isLocaleChunk(httpResolved)) continue;
    childTasks.push(collectModule(ctx, httpResolved, depth + 1, staticGraph && !item.dynamic));
  }
  await Promise.all(childTasks);
  ctx.moduleLoading.delete(normalized);
  return true;
}

function ensureModuleSourcesTransformed(ctx: PackContext): void {
  for (const [url, entry] of ctx.moduleSources) {
    if (entry.transformed === undefined) {
      entry.transformed = rewriteModuleSpecifiers(entry.code, entry.baseUrl || url, ctx.importMap);
    }
  }
}

// Percent-encode only the characters that change meaning in a data URL. This
// keeps inline module scripts about 25% smaller than base64.
function encodeInlineJsDataUrl(code: string): string {
  const escaped = code
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/\\/g, '%5C')
    .replace(/"/g, '%22')
    .replace(/</g, '%3C')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/\t/g, '%09')
    .replace(/[^\x20-\x7E]/g, (ch) => {
      try {
        return encodeURIComponent(ch);
      } catch {
        return '';
      }
    });
  return `data:text/javascript,${escaped}`;
}

function buildImportMap(ctx: PackContext): string {
  if (ctx.moduleSources.size === 0) return '';
  ensureModuleSourcesTransformed(ctx);
  const imports: Record<string, string> = {};
  for (const [url, entry] of ctx.moduleSources) {
    const transformed = entry.transformed ?? entry.code;
    imports[url] = encodeInlineJsDataUrl(transformed);
  }
  // Keep the page's bare specifier names (react-dom, scheduler, ...) so
  // dynamically captured chunks can import the packed module copies.
  for (const [spec, resolved] of ctx.importMap) {
    if (Object.prototype.hasOwnProperty.call(imports, spec)) continue;
    if (Object.prototype.hasOwnProperty.call(imports, resolved)) imports[spec] = imports[resolved];
  }
  return `<script type="importmap">${escapeJsonForScript({ imports })}</script>`;
}

function collectDynamicScriptChunkUrls(
  ctx: PackContext,
  sources: Array<{ code: string; base: string; module?: boolean }>,
): { scripts: string[]; styles: string[]; hotScripts: string[] } {
  const urls = new Set<string>();
  const styleUrls = new Set<string>();
  const hotUrls = new Set<string>();
  const chunkLimit = ctx.advanced ? ADVANCED_MAX_DYNAMIC_SCRIPT_CHUNKS : MAX_DYNAMIC_SCRIPT_CHUNKS;
  const styleLimit = ctx.advanced ? 36 : 16;
  const pageDomain = (() => {
    try {
      return siteDomain(new URL(ctx.pageUrl).hostname);
    } catch {
      return '';
    }
  })();
  const add = (raw: string, base: string, allowedHostSuffix = '', allowOverLimit = false) => {
    if (!allowOverLimit && urls.size >= chunkLimit) return false;
    if (!raw) return false;
    const resolved = resolveHttp(raw, base);
    if (!resolved || isTrackerUrl(resolved) || resolved === ctx.pageUrl) return false;
    if (!/\.m?js(?:[?#]|$)/i.test(resolved)) return false;
    if (/\/(?:locales?|i18n|translations?|pages)\//i.test(resolved)) return false;
    try {
      const host = new URL(resolved).hostname.toLowerCase();
      const suffix = allowedHostSuffix.toLowerCase();
      const hostAllowed = Boolean(suffix) && (host === suffix || host.endsWith(`.${suffix}`));
      if (!hostAllowed && pageDomain && siteDomain(host) !== pageDomain) return false;
    } catch {
      return false;
    }
    urls.add(resolved);
    return true;
  };
  const webpackRe =
    /["']([^"']*static\/chunks\/)["']\s*\+\s*\(\(\{([^{}]{0,6000})\}\)\[e\]\s*\|\|\s*e\)\s*\+\s*["']([^"']{0,8})["']\s*\+\s*\(\{([^{}]{0,8000})\}\)\[e\]\s*\+\s*["']([^"']{1,12})["']/g;
  const genericRe = /["'`]((?:https?:\/\/|\/|\.{1,2}\/)[^"'`\s<>]{1,220}\.m?js(?:[?#][^"'`\s<>]*)?)["'`]/g;
  for (const source of sources) {
    const { code, base, module: isModuleSource } = source;
    let chunkBase = ctx.baseUrl;
    try {
      const sourceUrl = new URL(base);
      const marker = sourceUrl.pathname.indexOf('/static/chunks/');
      if (marker >= 0) chunkBase = sourceUrl.origin + sourceUrl.pathname.slice(0, marker + 1);
      else chunkBase = sourceUrl.origin + '/';
    } catch {
      chunkBase = ctx.baseUrl;
    }
    let match: RegExpExecArray | null;
    // webpack 4 runtimes name chunks with a single map, for example:
    //   function o(e){return c.p+""+({1:"Home",2:"Root"}[e]||e)+".js"}
    // CSS chunks are loaded separately as `<id>.main.css`.
    const webpack4Re =
      /\b([A-Za-z_$][\w$]{0,40})\.p\s*\+\s*""\s*\+\s*\(\{([^{}]{1,12000})\}\s*\[\s*([A-Za-z_$][\w$]{0,40})\s*\]\s*\|\|\s*\3\s*\)\s*\+\s*["']([^"']{1,200})["']/g;
    const webpack4 = new RegExp(webpack4Re.source, webpack4Re.flags);
    // Cheap prefilter: the full pattern is very costly on large minified
    // scripts that do not contain a webpack 4 chunk map (NPS app.late.js).
    while (/\.p\s*\+\s*""\s*\+\s*\(\{/.test(code) && (match = webpack4.exec(code)) !== null && urls.size < chunkLimit) {
      const publicVar = match[1];
      const nameMap = match[2];
      const suffix = match[4];
      let publicBase = '';
      try {
        const pubRe = new RegExp(`\\b${publicVar}\\.p\\s*=\\s*(["'])([^"']+)\\1`);
        const pubMatch = pubRe.exec(code);
        if (pubMatch) publicBase = resolveHttp(pubMatch[2], base) ?? '';
      } catch {
        publicBase = '';
      }
      if (!publicBase) {
        try { publicBase = new URL(base).origin + '/'; } catch { publicBase = ctx.baseUrl; }
      }
      const baseDir = publicBase.endsWith('/') ? publicBase : `${publicBase}/`;
      const numericIds: string[] = [];
      for (const entry of nameMap.matchAll(/([A-Za-z0-9_-]+)\s*:\s*["']([^"']+)["']/g)) {
        if (urls.size >= chunkLimit) break;
        numericIds.push(entry[1]);
        add(`${baseDir}${entry[2]}${suffix}`, ctx.pageUrl);
      }
      if (/\.main\.css/i.test(code)) {
        for (const id of numericIds) {
          if (styleUrls.size >= styleLimit) break;
          const resolved = resolveHttp(`${baseDir}${id}.main.css`, ctx.pageUrl);
          if (resolved && !isTrackerUrl(resolved) && !styleUrls.has(resolved)) styleUrls.add(resolved);
        }
      }
    }
    // webpack 5 function-style runtimes name chunks with one object map:
    //   r.u=function(e){return({55:"locale-en-us",7888:"locale-en"}[e]||e)+".js"}
    // Only collect chunks that the entry bundle references often, plus the
    // default en/en-US locale data; other lazy route chunks stay on demand.
    const functionMapRe =
      /\b([A-Za-z_$][\w$]{0,40})\.u\s*=\s*function\(\s*([A-Za-z_$][\w$]{0,40})\s*\)\s*\{\s*return\s*\(\s*\{([^{}]{1,16000})\}\s*\[\s*\2\s*\]\s*\|\|\s*\2\s*\)\s*\+\s*(["'])([^"']{1,200})\4/g;
    const functionMap = new RegExp(functionMapRe.source, functionMapRe.flags);
    const hasFunctionMap = functionMapRe.test(code);
    functionMapRe.lastIndex = 0;
    while (hasFunctionMap && (match = functionMap.exec(code)) !== null && urls.size < chunkLimit) {
      const publicVar = match[1];
      const mapRaw = match[3];
      const suffix = match[5];
      let publicBase = '';
      try {
        const marker = `${publicVar}.p=`;
        const at = code.indexOf(marker);
        if (at >= 0) {
          const quote = code[at + marker.length];
          if (quote === '"' || quote === "'") {
            const end = code.indexOf(quote, at + marker.length + 1);
            if (end > at) publicBase = resolveHttp(code.slice(at + marker.length + 1, end), base) ?? '';
          }
        }
      } catch {
        publicBase = '';
      }
      if (!publicBase) {
        try { publicBase = new URL(base).origin + '/'; } catch { publicBase = ctx.baseUrl; }
      }
      const baseDir = publicBase.endsWith('/') ? publicBase : `${publicBase}/`;
      const counts = new Map<string, number>();
      try {
        const callPrefix = `${publicVar}.e(`;
        let pos = 0;
        while ((pos = code.indexOf(callPrefix, pos)) >= 0) {
          const rest = code.slice(pos + callPrefix.length, pos + callPrefix.length + 16);
          const idMatch = /^(\d+)\)/.exec(rest);
          if (idMatch) counts.set(idMatch[1], (counts.get(idMatch[1]) ?? 0) + 1);
          pos += callPrefix.length;
        }
      } catch {
        // Keep the default set if the reference scan fails.
      }
      const mapIds = new Set<string>();
      const mapValues = new Map<string, string>();
      const hotIds = new Set<string>();
      const addHotId = (id: string, chunkUrl: string) => {
        if (!add(chunkUrl, ctx.pageUrl, 'hsappstatic.net', true)) return;
        const resolved = resolveHttp(chunkUrl, ctx.pageUrl);
        if (!resolved) return;
        hotIds.add(id);
        hotUrls.add(resolved);
      };
      for (const entry of mapRaw.matchAll(/([A-Za-z0-9_$-]+)\s*:\s*["']([^"']+)["']/g)) {
        if (urls.size >= chunkLimit + 12) break;
        const id = entry[1];
        const value = entry[2];
        mapIds.add(id);
        mapValues.set(id, value);
        const isDefaultLocale = /(?:^|[-_/])en(?:-us)?$/i.test(value);
        if ((counts.get(id) ?? 0) >= 8 || isDefaultLocale) {
          addHotId(id, `${baseDir}${value}${suffix}`);
        }
      }
      for (const [id, count] of counts) {
        if (count < 8 || mapIds.has(id)) continue;
        if (urls.size >= chunkLimit + 12) break;
        addHotId(id, `${baseDir}${id}${suffix}`);
      }
      // A small Promise.all([r.e(id), ...]) loader group with the most heavily
      // referenced chunks is the default route's chunk set. Prefetch that group
      // too, so the first screen does not wait for a late fetch-assets roundtrip.
      try {
        const loaderRe = new RegExp(`Promise\\.all\\(\\[((?:${publicVar}\\.e\\(\\d+\\),?)+)\\]\\)`, 'g');
        const callRe = new RegExp(`${publicVar}\\.e\\((\\d+)\\)`, 'g');
        let bestGroup: string[] = [];
        let bestScore = -1;
        let groupMatch: RegExpExecArray | null;
        while ((groupMatch = loaderRe.exec(code)) !== null) {
          const ids = [...groupMatch[1].matchAll(callRe)].map((item) => item[1]);
          if (ids.length < 4 || ids.length > 12) continue;
          const score = ids.filter((id) => hotIds.has(id)).length;
          if (score > bestScore || (score === bestScore && ids.length < bestGroup.length)) {
            bestScore = score;
            bestGroup = ids;
          }
        }
        if (bestScore >= 2) {
          for (const id of bestGroup) {
            if (hotUrls.size >= 16) break;
            if (hotIds.has(id)) continue;
            addHotId(id, `${baseDir}${mapValues.get(id) ?? id}${suffix}`);
          }
        }
      } catch {
        // Keep the default hot set if the loader scan fails.
      }
    }
    const genericChunkRe =
      /\.u\s*=\s*([A-Za-z_$][\w$]{0,40})\s*=>\s*\1\s*\+\s*(["'])([^"']*)\2\s*\+\s*\{([^{}]{1,3000})\}\s*\[\s*\1\s*\]\s*\+\s*(["'])([^"']*)\5/g;
    const genericCopy = new RegExp(genericChunkRe.source, genericChunkRe.flags);
    while (/\.u\s*=\s*[A-Za-z_$][\w$]{0,40}\s*=>/.test(code) && (match = genericCopy.exec(code)) !== null && urls.size < chunkLimit) {
      const leading = match[3];
      const tail = match[6];
      for (const entry of match[4].matchAll(/([A-Za-z0-9_-]+)\s*:\s*["']([^"']+)["']/g)) {
        if (urls.size >= chunkLimit) break;
        const id = entry[1];
        const value = entry[2];
        const file = value.includes('.') ? `${leading}${value}` : `${id}${leading}${value}${tail}`;
        add(`${chunkBase}${file}`, ctx.pageUrl);
      }
    }
    const copy = new RegExp(webpackRe.source, webpackRe.flags);
    while (code.includes('static/chunks/') && (match = copy.exec(code)) !== null && urls.size < chunkLimit) {
      const prefix = match[1];
      const nameMap = new Map<string, string>();
      for (const entry of match[2].matchAll(/["']?([A-Za-z0-9_$-]+)["']?\s*:\s*["']([^"']+)["']/g)) {
        nameMap.set(entry[1], entry[2]);
      }
      const hashMap = new Map<string, string>();
      for (const entry of match[4].matchAll(/["']?([A-Za-z0-9_$-]+)["']?\s*:\s*["']([^"']+)["']/g)) {
        hashMap.set(entry[1], entry[2]);
      }
      for (const [id, hash] of hashMap) {
        if (urls.size >= chunkLimit) break;
        const name = nameMap.get(id) ?? id;
        add(`${chunkBase}${prefix}${name}${match[3]}${hash}${match[5]}`, ctx.pageUrl);
      }
    }
    if (!isModuleSource) {
      const genericCopy = new RegExp(genericRe.source, genericRe.flags);
      while ((match = genericCopy.exec(code)) !== null && urls.size < chunkLimit) {
        if (match[1].includes('${')) continue;
        add(match[1], base);
      }
    }
  }
  return { scripts: [...urls], styles: [...styleUrls], hotScripts: [...hotUrls] };
}

const LOCAL_IMAGE_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function parseSrcset(value: string): Array<{ url: string; descriptor: string }> {
  const out: Array<{ url: string; descriptor: string }> = [];
  const trimmed = value.trim();
  if (!trimmed) return out;
  let index = 0;
  while (index < trimmed.length && out.length < 6) {
    while (index < trimmed.length && /[\s,]/.test(trimmed[index])) index += 1;
    if (index >= trimmed.length) break;
    const start = index;
    while (index < trimmed.length && !/\s/.test(trimmed[index])) index += 1;
    let url = trimmed.slice(start, index);
    if (url.endsWith(',')) url = url.replace(/,+$/, '');
    if (!url) continue;
    let descriptor = '';
    if (index < trimmed.length && trimmed[index] !== ',') {
      const descStart = index;
      while (index < trimmed.length && trimmed[index] !== ',') index += 1;
      descriptor = trimmed.slice(descStart, index).trim();
    }
    out.push({ url, descriptor });
  }
  return out;
}

function ensureHeadAndBody(doc: HTMLElement, native: boolean): { head: HTMLElement; body: HTMLElement } {
  let html = doc.querySelector('html');
  if (!html) {
    const parsed = parseFragment('<!DOCTYPE html><html><head></head><body></body></html>', native);
    const newHtml = parsed.querySelector('html');
    if (newHtml) {
      const targetHead = newHtml.querySelector('head');
      const targetBody = newHtml.querySelector('body');
      if (targetHead && targetBody) {
        for (const child of [...doc.childNodes]) {
          if (child.nodeType === 1) {
            const tag = tagOf(child as HTMLElement);
            if (tag === 'head') {
              for (const hc of [...(child as HTMLElement).childNodes]) targetHead.appendChild(hc);
              continue;
            }
            if (tag === 'body') {
              for (const bc of [...(child as HTMLElement).childNodes]) targetBody.appendChild(bc);
              continue;
            }
          }
          targetBody.appendChild(child);
        }
        for (const child of [...doc.childNodes]) doc.removeChild(child);
        doc.appendChild(newHtml);
        html = newHtml;
      }
    }
  }
  let head = html?.querySelector('head') ?? null;
  let body = html?.querySelector('body') ?? null;
  if (html && !head) {
    html.insertAdjacentHTML('afterbegin', '<head></head>');
    head = html.querySelector('head');
  }
  if (html && !body) {
    const bodyEl = parseFragment('<body></body>', native).querySelector('body');
    if (bodyEl) {
      html.appendChild(bodyEl);
      body = html.querySelector('body');
    }
  }
  return {
    head: head ?? html ?? doc,
    body: body ?? html ?? doc,
  };
}

function buildRuntimeShim(
  pageUrl: string,
  entries: Record<string, RuntimeEntry>,
  assets: Record<string, string>,
  scripts: Record<string, string>,
  workers: Record<string, string>,
  advanced: boolean,
  inlinedScripts: string[],
): string {
  const pageJson = JSON.stringify(pageUrl).replace(/</g, '\\u003c');
  const entriesJson = escapeJsonForScript(entries);
  const assetsJson = escapeJsonForScript(assets);
  const scriptsJson = escapeJsonForScript(scripts);
  const workersJson = escapeJsonForScript(workers);
  const inlinedScriptsJson = escapeJsonForScript(inlinedScripts);
  return `<script id="wm-snapshot-runtime">(function(){
var PAGE_URL=${pageJson};
var WM_ADVANCED=${advanced ? 'true' : 'false'};
try{ if(typeof window.gtag!=='function') window.gtag=function(){}; }catch(e){}
var WM_DATA=${entriesJson};
var WM_ASSETS=${assetsJson};
var WM_SCRIPTS=${scriptsJson};
var WM_WORKERS=${workersJson};
var WM_INLINED_SCRIPTS=${inlinedScriptsJson};
var WM_INLINED_PATH={}, WM_INLINED_NAME={};
(function(){ try{ for(var i=0;i<WM_INLINED_SCRIPTS.length;i++){ var u=WM_INLINED_SCRIPTS[i]; var pu=new URL(u); WM_INLINED_PATH[pu.pathname+pu.search]=u; var bn=decodeURIComponent(pu.pathname.split('/').pop()||''); if(bn) WM_INLINED_NAME[bn]=u; } }catch(e){} })();
var WM_TRACKER_RE=/(google-analytics\\.com|googletagmanager\\.com|doubleclick\\.net|googleadservices\\.com|googlesyndication\\.com|adsbygoogle|facebook\\.net|platform\\.twitter\\.com|platform\\.linkedin\\.com|pinterest\\.com\\/ct|bat\\.bing\\.com|analytics\\.tiktok\\.com|heapanalytics\\.com|hs-scripts\\.com|hs-analytics\\.net|impactcdn\\.com|byspotify\\.com|zi-scripts\\.com|bzrcdn\\.openai\\.com\\/sdk\\/oaiq|hotjar\\.com|clarity\\.ms|segment\\.io|mixpanel\\.com|amplitude\\.com|sentry\\.io|newrelic\\.com|fullstory\\.com|mouseflow\\.com|quantserve\\.com|scorecardresearch\\.com|criteo\\.com|taboola\\.com|outbrain\\.com|intercom\\.io|drift\\.com|cloudflareinsights\\.com|plausible\\.io|statcounter\\.com|matomo|eventbrite\\.com\\/metrics\\/)/i;
var WM_TRACKER_PATH_RE=/(\\/g\\/collect|\\/collect\\?|\\/analytics\\.js|\\/gtag\\/js|\\/beacon(\\?|$)|\\/simple\\.gif(?:\\?|$)|plugin\\/ga\\.js|\\/tracking\\/)/i;
function wmIsTrackerUrl(value){ var s=String(value||''); return WM_TRACKER_RE.test(s) || WM_TRACKER_PATH_RE.test(s); }
var wmEmbedRefusalSent=false;
var wmLastRuntimeError='';
function wmRememberRuntimeError(message){
  var text=String(message||'').replace(/\s+/g,' ').trim();
  if(text) wmLastRuntimeError=text.slice(0,180);
}
function wmReportEmbedRefusal(message){
  if(wmEmbedRefusalSent) return;
  var text=String(message||'');
  if(!/unlegal embed|refused to display .* in a frame|x-frame-options|frame-ancestors/i.test(text)) return;
  wmEmbedRefusalSent=true;
  try{parent.postMessage({source:'webmapper-snapshot-frame',type:'site-error',code:'blocked',heading:'This site does not allow embedding',message:'This site refuses to run inside another page frame ('+text.slice(0,140)+'). Webmapper stopped the offline player and did not try to get around the site rule. Open the live page to use it.',url:String(PAGE_URL||location.href)},'*');}catch(e){}
}
try{window.addEventListener('error',function(ev){var msg=(ev&&ev.error&&ev.error.message)||(ev&&ev.message)||'';wmRememberRuntimeError(msg);wmReportEmbedRefusal(msg);});}catch(e){}
try{window.addEventListener('unhandledrejection',function(ev){var reason=ev&&ev.reason;var msg=(reason&&reason.message)||String(reason||'');wmRememberRuntimeError(msg);wmReportEmbedRefusal(msg);});}catch(e){}
function wmWatchFrameErrors(){
  try{
    var frames=document.querySelectorAll('iframe');
    for(var i=0;i<frames.length;i++){
      try{
        var win=frames[i].contentWindow;
        if(!win||win.__wmErrorWatched) continue;
        win.__wmErrorWatched=true;
        win.addEventListener('error',function(ev){var msg=(ev&&ev.error&&ev.error.message)||(ev&&ev.message)||'';wmRememberRuntimeError(msg);});
        win.addEventListener('unhandledrejection',function(ev){var reason=ev&&ev.reason;var msg=(reason&&reason.message)||String(reason||'');wmRememberRuntimeError(msg);});
      }catch(e){}
    }
  }catch(e){}
}
try{new MutationObserver(wmWatchFrameErrors).observe(document.documentElement||document,{childList:true,subtree:true});}catch(e){}
setInterval(wmWatchFrameErrors,250);
var WM_PENDING=(window.__wmPending&&typeof window.__wmPending==='object')?window.__wmPending:{};
var WM_PENDING_CSS={};
function wmStripEmptyFontFaces(){
  try{
    var sheets=document.styleSheets;
    if(!sheets) return;
    for(var si=0;si<sheets.length;si++){
      var rules; try{rules=sheets[si].cssRules;}catch(e){continue;}
      if(!rules) continue;
      for(var ri=rules.length-1;ri>=0;ri--){
        try{
          var rule=rules[ri];
          var isFace=rule.type===5 || (window.CSSFontFaceRule && rule instanceof CSSFontFaceRule) || (rule.constructor&&rule.constructor.name==='CSSFontFaceRule');
          if(!isFace) continue;
          var src=(rule.style&&rule.style.getPropertyValue('src'))||'';
          if(/url\(\s*["']?data:,\s*["']?\s*\)/i.test(src)) sheets[si].deleteRule(ri);
        }catch(e){}
      }
    }
  }catch(e){}
}
wmStripEmptyFontFaces();
try{
  new MutationObserver(function(){ wmStripEmptyFontFaces(); }).observe(document.documentElement,{childList:true,subtree:true});
}catch(e){}
try{
  document.addEventListener('DOMContentLoaded',wmStripEmptyFontFaces);
  window.addEventListener('load',wmStripEmptyFontFaces);
  setTimeout(wmStripEmptyFontFaces,50);
  setTimeout(wmStripEmptyFontFaces,500);
  setTimeout(wmStripEmptyFontFaces,2000);
}catch(e){}
try{setInterval(function(){try{parent.postMessage({source:'webmapper-snapshot-frame',type:'heartbeat'},'*');}catch(e){}},1000);}catch(e){}
try{
  // The snapshot HTML is itself parsed through document.write in the frame
  // shell. A nested native document.write from a page script corrupts that
  // parser ("Unexpected token ..."), so page writes are ignored safely.
  document.open=function(){ return document; };
  document.write=function(){ return; };
  document.writeln=function(){ return; };
}catch(e){}
var wmSawDomReady=false;
try{document.addEventListener('DOMContentLoaded',function(){wmSawDomReady=true;});}catch(e){}
var wmDclTries=0;
var wmEnsureDomReady=function(){
  wmDclTries++;
  try{
    if(!wmSawDomReady && document.readyState!=='loading'){
      wmSawDomReady=true;
      document.dispatchEvent(new Event('DOMContentLoaded',{bubbles:true}));
      try{window.dispatchEvent(new Event('load'));}catch(e){}
      return;
    }
  }catch(e){}
  if(wmDclTries<24) setTimeout(wmEnsureDomReady,250);
};
setTimeout(wmEnsureDomReady,250);
function resolvePendingValue(value){
  if(typeof value!=='string') return value;
  if(value.indexOf('data:,wm-pending-')===0) value=value.slice(6);
  if(value.indexOf('wm-pending-')===0){
    if(!Object.prototype.hasOwnProperty.call(WM_PENDING,value)) return value;
    var pendingValue=WM_PENDING[value];
    if(typeof pendingValue==='string' && /^https?:/i.test(pendingValue)) reportMissingAsset(pendingValue);
    return pendingValue;
  }
  if(value.indexOf('data:text/css')===0 && value.indexOf('wm-pending-')>=0){
    if(Object.prototype.hasOwnProperty.call(WM_PENDING_CSS,value)) return WM_PENDING_CSS[value];
    try{
      var comma=value.indexOf(',');
      if(comma<0) return value;
      var head=value.slice(0,comma+1); var body=value.slice(comma+1);
      var isB64=/;base64$/i.test(value.slice(0,comma));
      var css=isB64?atob(body):decodeURIComponent(body);
      css=css.replace(/(?:data:,)?wm-pending-(?:asset|script)-[0-9]+/g,function(t){ if(t.indexOf('data:,')===0) t=t.slice(6); if(!Object.prototype.hasOwnProperty.call(WM_PENDING,t)) return 'data:,'; var pv=WM_PENDING[t]; if(typeof pv==='string' && /^https?:/i.test(pv)){ reportMissingAsset(pv); return 'data:,'; } return pv;});
      var resolved=head+(isB64?btoa(css):encodeURIComponent(css));
      WM_PENDING_CSS[value]=resolved;
      return resolved;
    }catch(e){ return value; }
  }
  return value;
}
try{
  var __wmBoot=window.__wmCaptured;
  if(__wmBoot&&typeof __wmBoot==='object'){
    if(__wmBoot.data&&typeof __wmBoot.data==='object') Object.keys(__wmBoot.data).forEach(function(u){ if(__wmBoot.data[u]) WM_DATA[u]=__wmBoot.data[u]; });
    if(__wmBoot.assets&&typeof __wmBoot.assets==='object') Object.keys(__wmBoot.assets).forEach(function(u){ if(typeof __wmBoot.assets[u]==='string') WM_ASSETS[u]=__wmBoot.assets[u]; });
    if(__wmBoot.scripts&&typeof __wmBoot.scripts==='object') Object.keys(__wmBoot.scripts).forEach(function(u){ if(typeof __wmBoot.scripts[u]==='string') WM_SCRIPTS[u]=__wmBoot.scripts[u]; });
    if(__wmBoot.workers&&typeof __wmBoot.workers==='object') Object.keys(__wmBoot.workers).forEach(function(u){ if(typeof __wmBoot.workers[u]==='string') WM_WORKERS[u]=__wmBoot.workers[u]; });
  }
}catch(e){}
var pathAssetIndex={};
var scriptPathIndex={};
var scriptNameIndex={};
var workerPathIndex={};
var missingAssets={};
var missingCount=0;
var blocked=[];
var blockedSent=0;
var scrollOnly=window.__wmStartScrollOnly===true;
var wmScrollStyle=null;
var pathIndex={};
var wmAbsCache={},wmAbsCacheCount=0;
function absoluteUrl(raw){
  var str;
  try{
    str=String(raw);
    if(str.indexOf('data:,wm-pending-')===0) str=str.slice(6);
    if(Object.prototype.hasOwnProperty.call(wmAbsCache,str)) return wmAbsCache[str];
    var resolved=new URL(str, PAGE_URL);
    // Scripts that build API URLs from location.origin see the frame-shell
    // address instead of the source site. Map those requests back to the
    // original page origin so live API calls reach the right host.
    try{
      var pageOrigin=new URL(PAGE_URL).origin;
      if(/^https?:$/i.test(resolved.protocol) && location && location.origin && location.origin!==pageOrigin && resolved.origin===location.origin){
        resolved=new URL(resolved.pathname+resolved.search+resolved.hash,PAGE_URL);
      }
    }catch(e){}
    var resolvedHref=resolved.href.split('#')[0];
    if(wmAbsCacheCount<600){ wmAbsCache[str]=resolvedHref; wmAbsCacheCount+=1; }
    return resolvedHref;
  }catch(e){return '';}
}
function addPathIndex(target, url){
  try{var p=new URL(url); var k=p.pathname+p.search; if(!target[k]) target[k]=url; else if(target[k]!==url) target[k]=null;}catch(e){}
}
function rebuildResourceIndexes(){
  pathIndex={};pathAssetIndex={};scriptPathIndex={};scriptNameIndex={};workerPathIndex={};
  Object.keys(WM_DATA).forEach(function(u){addPathIndex(pathIndex,u);});
  Object.keys(WM_ASSETS).forEach(function(u){addPathIndex(pathAssetIndex,u);});
  Object.keys(WM_SCRIPTS).forEach(function(u){
    addPathIndex(scriptPathIndex,u);
    try{
      var n=decodeURIComponent(new URL(u).pathname.split('/').pop()||'');
      if(n){ if(Object.prototype.hasOwnProperty.call(scriptNameIndex,n)&&scriptNameIndex[n]!==u) scriptNameIndex[n]=null; else scriptNameIndex[n]=u; }
    }catch(e){}
  });
  Object.keys(WM_WORKERS).forEach(function(u){addPathIndex(workerPathIndex,u);});
}
rebuildResourceIndexes();
function guessKindFromUrl(url){
  if(/\\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|apng)(?:[?#]|$)/i.test(url)) return 'image';
  if(/\\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i.test(url)) return 'font';
  if(/\\.(?:mp3|mp4|m4a|webm|ogg|oga|wav|flac|mov)(?:[?#]|$)/i.test(url)) return 'media';
  if(/\\.css(?:[?#]|$)/i.test(url)) return 'css';
  if(/\\.m?js(?:[?#]|$)/i.test(url)) return 'js';
  if(/\\.wasm(?:[?#]|$)/i.test(url)) return 'wasm';
  return 'data';
}
var captureSeq=0;
var captureWaiters={};
var capturePending={};
var captureCount=0;
var MAX_CAPTURES=140;
function requestCapture(raw, kind, method){
  if(!WM_ADVANCED) return Promise.resolve(null);
  var m=String(method||'GET').toUpperCase();
  if(m!=='GET'&&m!=='HEAD') return Promise.resolve(null);
  var u=absoluteUrl(raw);
  if(!u||!/^https?:/i.test(u)) return Promise.resolve(null);
  if(wmIsTrackerUrl(u)) return Promise.resolve(null);
  if(Object.prototype.hasOwnProperty.call(capturePending,u)) return capturePending[u];
  if(captureCount>=MAX_CAPTURES) return Promise.resolve(null);
  captureCount+=1;
  var resolvedKind=kind||guessKindFromUrl(u);
  if(resolvedKind==='js' && u.indexOf('youtube.com/s/_/ytmainappweb/_/js/')>=0){
    var wmYtM=u.match(new RegExp('/m=([^/]+)'));
    if(wmYtM){ var wmYtMods=wmYtM[1].split(','); if(wmYtMods.indexOf('late')>=0 || wmYtMods.indexOf('app')>=0) return Promise.resolve(null); }
  }
  var promise=new Promise(function(resolve){
    var id=++captureSeq;
    var timer=setTimeout(function(){
      if(captureWaiters[id]){
        delete captureWaiters[id]; delete capturePending[u];
        reportBlocked(u,m,'fetch'); resolve(null);
      }
    },15000);
    captureWaiters[id]={url:u,kind:resolvedKind,resolve:function(dataUrl){
      clearTimeout(timer);
      delete captureWaiters[id]; delete capturePending[u];
      if(dataUrl){
        WM_ASSETS[u]=dataUrl;
        if(resolvedKind==='js'||resolvedKind==='worker'||/\\.m?js(?:[?#]|$)/i.test(u)){
          WM_SCRIPTS[u]=dataUrl;
          if(resolvedKind==='worker') WM_WORKERS[u]=dataUrl;
        }
        rebuildResourceIndexes();
        resolve({dataUrl:dataUrl,url:u});
      } else {
        reportBlocked(u,m,'fetch');
        resolve(null);
      }
    }};
    try{
      parent.postMessage({source:'webmapper-snapshot-frame',type:'capture-request',id:id,url:u,kind:resolvedKind,method:m},'*');
    }catch(e){ captureWaiters[id].resolve(null); }
  });
  capturePending[u]=promise;
  return promise;
}
function liveTextToBytes(text){ return new TextEncoder().encode(String(text)); }
function liveBytesToBase64(bytes){
  var out='';
  for(var i=0;i<bytes.length;i+=32768){ out += String.fromCharCode.apply(null, bytes.subarray(i,i+32768)); }
  return btoa(out);
}
function liveBase64ToBytes(b64){
  var bin=atob(b64||''); var len=bin.length; var bytes=new Uint8Array(len);
  for(var i=0;i<len;i++) bytes[i]=bin.charCodeAt(i);
  return bytes;
}
function liveHeaders(headers){
  var out={};
  try{
    if(!headers) return out;
    if(typeof Headers!=='undefined' && headers instanceof Headers){
      headers.forEach(function(v,k){ out[String(k).toLowerCase()]=String(v); });
    } else if(Array.isArray(headers)){
      headers.forEach(function(pair){ if(pair&&pair.length>=2) out[String(pair[0]).toLowerCase()]=String(pair[1]); });
    } else if(typeof headers==='object'){
      Object.keys(headers).forEach(function(k){ out[String(k).toLowerCase()]=String(headers[k]); });
    }
  }catch(e){}
  return out;
}
function liveEscapeHeader(s){
  return String(s).replace(/["\\r\\n]/g,function(c){ return c==='"'?'%22':''; });
}
function liveMultipartBody(fd){
  var boundary='----WebmapperBoundary'+Math.random().toString(16).slice(2)+Date.now().toString(16);
  var entries=[];
  try{ fd.forEach(function(v,k){ entries.push({name:k,value:v}); }); }catch(e){ return Promise.resolve(null); }
  var chunks=[]; var enc=new TextEncoder();
  function pushText(t){ chunks.push(enc.encode(t)); }
  function pushBytes(b){ chunks.push(b); }
  var chain=Promise.resolve();
  entries.forEach(function(entry){
    chain=chain.then(function(){
      var name=liveEscapeHeader(entry.name);
      var v=entry.value;
      if(typeof Blob!=='undefined' && v instanceof Blob){
        var filename=typeof v.name==='string'&&v.name?liveEscapeHeader(v.name):'blob';
        var ctype=v.type||'application/octet-stream';
        pushText('--'+boundary+'\\r\\nContent-Disposition: form-data; name=\"'+name+'\"; filename=\"'+filename+'\"\\r\\nContent-Type: '+ctype+'\\r\\n\\r\\n');
        return v.arrayBuffer().then(function(buf){ pushBytes(new Uint8Array(buf)); pushText('\\r\\n'); });
      }
      pushText('--'+boundary+'\\r\\nContent-Disposition: form-data; name=\"'+name+'\"\\r\\n\\r\\n');
      pushText(String(v));
      pushText('\\r\\n');
      return null;
    });
  });
  return chain.then(function(){
    pushText('--'+boundary+'--\\r\\n');
    var total=0; chunks.forEach(function(c){ total+=c.length; });
    var out=new Uint8Array(total); var off=0;
    chunks.forEach(function(c){ out.set(c,off); off+=c.length; });
    return {base64:liveBytesToBase64(out),contentType:'multipart/form-data; boundary='+boundary};
  }).catch(function(){return null;});
}
function liveBodyInfo(body){
  if(body==null) return Promise.resolve(null);
  try{
    if(typeof body==='string'){ return Promise.resolve({base64:liveBytesToBase64(liveTextToBytes(body))}); }
    if(typeof URLSearchParams!=='undefined' && body instanceof URLSearchParams){
      var form=body.toString();
      return Promise.resolve({base64:liveBytesToBase64(liveTextToBytes(form)),contentType:'application/x-www-form-urlencoded;charset=UTF-8'});
    }
    if(typeof ArrayBuffer!=='undefined' && body instanceof ArrayBuffer){
      return Promise.resolve({base64:liveBytesToBase64(new Uint8Array(body))});
    }
    if(typeof ArrayBuffer!=='undefined' && ArrayBuffer.isView && ArrayBuffer.isView(body)){
      return Promise.resolve({base64:liveBytesToBase64(new Uint8Array(body.buffer,body.byteOffset,body.byteLength))});
    }
    if(typeof Blob!=='undefined' && body instanceof Blob){
      return body.arrayBuffer().then(function(buf){ return {base64:liveBytesToBase64(new Uint8Array(buf)),contentType:body.type||undefined}; },function(){ return null; });
    }
    if(typeof FormData!=='undefined' && body instanceof FormData){
      return liveMultipartBody(body);
    }
    return Promise.resolve({base64:liveBytesToBase64(liveTextToBytes(String(body)))});
  }catch(e){ return Promise.resolve(null); }
}
function liveToEntry(result){
  var bytes=liveBase64ToBytes(result.bodyBase64||'');
  var text=''; try{ text=new TextDecoder().decode(bytes); }catch(e){}
  var hdrs={};
  if(result.contentRange) hdrs['content-range']=String(result.contentRange);
  if(result.acceptRanges) hdrs['accept-ranges']=String(result.acceptRanges);
  if(result.contentLength) hdrs['content-length']=String(result.contentLength);
  return {status:result.status||200,statusText:result.statusText||'',mime:result.mime||'application/octet-stream',bytes:bytes,text:text,url:result.url||'',headers:hdrs};
}
var liveSeq=0;
var liveWaiters={};
var liveCount=0;
var MAX_LIVE_REQUESTS=160;
var MAX_LIVE_BODY_CHARS=1400000;
function isLiveMethod(m){ return m==='GET'||m==='HEAD'||m==='POST'||m==='PUT'||m==='PATCH'||m==='DELETE'; }
function requestLive(raw, method, headers, body){
  if(!WM_ADVANCED) return Promise.resolve(null);
  var m=String(method||'GET').toUpperCase();
  if(!isLiveMethod(m)) return Promise.resolve(null);
  var u=absoluteUrl(raw);
  if(!u||!/^https?:/i.test(u)) return Promise.resolve(null);
  if(liveCount>=MAX_LIVE_REQUESTS) return Promise.resolve(null);
  liveCount+=1;
  return liveBodyInfo(body).then(function(info){
    if(info&&info.base64&&info.base64.length>MAX_LIVE_BODY_CHARS) return null;
    var hdrs=liveHeaders(headers);
    if(!hdrs['cookie']){ try{var ck=document.cookie; if(ck) hdrs['cookie']=ck;}catch(e){} }
    if(info&&info.contentType&&!hdrs['content-type']) hdrs['content-type']=info.contentType;
    return new Promise(function(resolve){
      var id=++liveSeq;
      var done=false;
      var timer=setTimeout(function(){ finish(null); },15000);
      function finish(result){
        if(done) return; done=true;
        clearTimeout(timer);
        delete liveWaiters[id];
        resolve(result);
      }
      liveWaiters[id]=function(result){
        if(done) return;
        if(result&&result.ok){
          finish({ok:true,status:Number(result.status)||200,statusText:String(result.statusText||''),mime:String(result.mime||'application/octet-stream'),url:String(result.url||u),bodyBase64:String(result.bodyBase64||''),redirected:result.redirected===true,finalMethod:String(result.finalMethod||''),contentRange:result.contentRange?String(result.contentRange):'',acceptRanges:result.acceptRanges?String(result.acceptRanges):'',contentLength:result.contentLength?String(result.contentLength):''});
        } else {
          finish(null);
        }
      };
      var msg={source:'webmapper-snapshot-frame',type:'live-request',id:id,url:u,method:m,headers:hdrs};
      if(info&&info.base64) msg.bodyBase64=info.base64;
      try{ parent.postMessage(msg,'*'); }catch(e){ finish(null); }
    });
  });
}
function lookup(raw, method){
  if(String(method||'GET').toUpperCase()!=='GET'&&String(method||'GET').toUpperCase()!=='HEAD') return null;
  var u=absoluteUrl(raw);
  if(!u) return null;
  if(Object.prototype.hasOwnProperty.call(WM_DATA,u)) return WM_DATA[u];
  if(Object.prototype.hasOwnProperty.call(WM_ASSETS,u)) return {status:200,mime:'',dataUrl:resolvePendingValue(WM_ASSETS[u])};
  try{var p=new URL(u); var k=p.pathname+p.search; if(p.origin===new URL(PAGE_URL).origin&&pathIndex[k]) return WM_DATA[pathIndex[k]];}catch(e){}
  try{var p2=new URL(u); var k2=p2.pathname+p2.search; if(pathAssetIndex[k2]) return {status:200,mime:'',dataUrl:resolvePendingValue(WM_ASSETS[pathAssetIndex[k2]])};}catch(e){}
  return null;
}
function reportBlocked(url, method, transport){
  if(/(?:googletagmanager\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|google-analytics\.com|facebook\.net|amazon-adsystem\.com)/i.test(String(url||''))) return;
  var item={url:String(url||''),method:String(method||'GET'),transport:transport};
  if(blocked.length<40) blocked.push(item);
  window.__wmBlocked=blocked;
  window.__wmCspBlocked=false;
  try{document.addEventListener('securitypolicyviolation',function(ev){if(ev&&ev.violatedDirective&&ev.violatedDirective.indexOf('script-src')===0){window.__wmCspBlocked=true;}});}catch(e){}
  if(blockedSent<20){
    blockedSent++;
    try{parent.postMessage({source:'webmapper-snapshot-frame',type:'blocked',url:item.url,method:item.method,transport:transport},'*');}catch(e){}
  }
}
function decodeB64(b64){
  var bin=atob(b64||''); var len=bin.length; var bytes=new Uint8Array(len);
  for(var i=0;i<len;i++) bytes[i]=bin.charCodeAt(i);
  return bytes;
}
function parseDataUrl(dataUrl){
  var comma=dataUrl.indexOf(',');
  if(dataUrl.indexOf('data:')!==0||comma<0) return {mime:'application/octet-stream',bytes:new Uint8Array(0),text:''};
  var meta=dataUrl.slice(5,comma);
  var isB64=/;base64$/i.test(meta);
  var mime=meta.replace(/;base64$/i,'')||'application/octet-stream';
  var bytes;
  if(isB64){bytes=decodeB64(dataUrl.slice(comma+1));}
  else{
    try{var decoded=decodeURIComponent(dataUrl.slice(comma+1)); bytes=new TextEncoder().encode(decoded);}catch(e){bytes=new TextEncoder().encode(dataUrl.slice(comma+1));}
  }
  var text='';
  try{text=new TextDecoder().decode(bytes);}catch(e){}
  return {mime:mime,bytes:bytes,text:text};
}
function entryData(entry){
  if(entry.bytes){
    return {mime:entry.mime||'application/octet-stream',bytes:entry.bytes,text:entry.text!=null?entry.text:''};
  }
  if(entry.dataUrl){
    var parsed=parseDataUrl(entry.dataUrl);
    return {mime:entry.mime||parsed.mime||'application/octet-stream',bytes:parsed.bytes,text:parsed.text};
  }
  var bytes=entry.b64!=null?decodeB64(entry.b64):null;
  var text=entry.text!=null?entry.text:(bytes?new TextDecoder().decode(bytes):'');
  return {mime:entry.mime||'application/octet-stream',bytes:bytes,text:text};
}
function entryToResponse(entry){
  var d=entryData(entry);
  var headers={'Content-Type':d.mime};
  if(entry.headers){for(var hk in entry.headers){if(Object.prototype.hasOwnProperty.call(entry.headers,hk)&&entry.headers[hk]) headers[hk]=entry.headers[hk];}}
  var status=entry.status||200;
  var statusText=entry.statusText||'';
  if(status===204||status===205||status===304) return new Response(null,{status:status,statusText:statusText,headers:headers});
  if(d.bytes) return new Response(d.bytes,{status:status,statusText:statusText,headers:headers});
  return new Response(d.text,{status:status,statusText:statusText,headers:headers});
}
function makeStorage(){
  var data={};
  return {
    get length(){return Object.keys(data).length;},
    key:function(i){var k=Object.keys(data);return i>=0&&i<k.length?k[i]:null;},
    getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(data,k)?data[k]:null;},
    setItem:function(k,v){data[String(k)]=String(v);},
    removeItem:function(k){delete data[String(k)];},
    clear:function(){data={};}
  };
}
try{Object.defineProperty(window,'localStorage',{value:makeStorage(),configurable:true});}catch(e){}
try{Object.defineProperty(window,'sessionStorage',{value:makeStorage(),configurable:true});}catch(e){}
try{
  // Clerk adds listeners with skipInitialEmit. If the instance finishes loading
  // before a subscriber (for example the React store hook) attaches, that
  // subscriber waits forever. Send it the current resources once on attach.
  var __wmPatchClerk=function(c){
    if(!c||typeof c.addListener!=='function') return false;
    if(c.addListener.__wmPatched) return true;
    var orig=c.addListener;
    var wrapped=function(listener,options){
      var unsub=orig.call(this,listener,options);
      if(typeof listener==='function'){
        var self=this;
        var tries=0;
        var tick=function(){
          try{
            if(self && self.loaded && self.__internal_lastEmittedResources){ listener(self.__internal_lastEmittedResources); return; }
          }catch(e){}
          tries++;
          if(tries<120) setTimeout(tick,25);
        };
        setTimeout(tick,0);
      }
      return unsub;
    };
    wrapped.__wmPatched=true;
    try{c.addListener=wrapped;}catch(e){}
    return true;
  };
  try{
    var __wmClerkValue=window.Clerk;
    Object.defineProperty(window,'Clerk',{
      configurable:true,
      enumerable:true,
      get:function(){return __wmClerkValue;},
      set:function(v){__wmClerkValue=v;try{__wmPatchClerk(v);}catch(e){}}
    });
  }catch(e){}
  var __wmClerkTimer=setInterval(function(){
    try{if(__wmPatchClerk(window.Clerk)) clearInterval(__wmClerkTimer);}catch(e){}
  },5);
  setTimeout(function(){try{clearInterval(__wmClerkTimer);}catch(e){}},30000);
}catch(e){}
try{
  var cookieJar={};
  Object.defineProperty(Document.prototype,'cookie',{
    configurable:true,
    get:function(){return Object.keys(cookieJar).map(function(k){return k+'='+cookieJar[k];}).join('; ');},
    set:function(v){var parts=String(v).split(';');var kv=parts[0].split('=');if(kv[0])cookieJar[kv[0].trim()]=kv.slice(1).join('=').trim();}
  });
}catch(e){}
// Keep real browser IndexedDB available so offline apps that store tasks and
// state in it can finish startup. It stays inside browser storage only.
try{
  // Some telemetry SDKs wrap console methods; inside the offline frame an
  // instrumentation error can recurse through their own console.error wrapper.
  // Keep native console methods in place so that loop can never start.
  var consoleMethods=['log','warn','error','info','debug','trace','dir','dirxml','table','group','groupCollapsed','groupEnd','assert','count','countReset','time','timeEnd','timeLog','profile','profileEnd','clear']; 
  for(var ci=0;ci<consoleMethods.length;ci++){
    var cm=consoleMethods[ci];
    if(typeof console[cm]!=='function') continue;
    var cf=console[cm].bind(console);
    try{Object.defineProperty(console,cm,{configurable:true,enumerable:true,get:function(){return cf;},set:function(){}});}catch(e){}
  }
}catch(e){}
try{
  window.__wmBlobUrls=window.__wmBlobUrls||{};
  if(window.URL&&!URL.__wmBlobPatched){
    var wmOrigCreateObjectURL=URL.createObjectURL;
    var wmOrigRevokeObjectURL=URL.revokeObjectURL;
    if(typeof wmOrigCreateObjectURL==='function'){
      URL.createObjectURL=function(obj){
        var u=wmOrigCreateObjectURL.call(URL,obj);
        try{ if(window.__wmBlobUrls&&Object.keys(window.__wmBlobUrls).length<160) window.__wmBlobUrls[u]=obj; }catch(e){}
        return u;
      };
      URL.revokeObjectURL=function(u){
        try{ if(window.__wmBlobUrls) delete window.__wmBlobUrls[u]; }catch(e){}
        if(typeof wmOrigRevokeObjectURL==='function'){ try{ return wmOrigRevokeObjectURL.call(URL,u); }catch(e){} }
      };
      try{ URL.__wmBlobPatched=true; }catch(e){}
    }
  }
}catch(e){}
var nativeFetch=window.fetch;
window.fetch=function(input,init){
  var method=(init&&init.method)||(input&&input.method)||'GET';
  var raw=(input&&typeof input==='object'&&input.url)?input.url:String(input);
  if(/^blob:/i.test(raw)){
    var wmFetchBlob=window.__wmBlobUrls&&window.__wmBlobUrls[raw];
    if(wmFetchBlob&&typeof wmFetchBlob.arrayBuffer==='function'){
      return wmFetchBlob.arrayBuffer().then(function(buf){
        return new Response(buf,{status:200,statusText:'OK',headers:{'Content-Type':wmFetchBlob.type||'application/octet-stream'}});
      },function(){ return new Response('',{status:404,statusText:'Not Found'}); });
    }
  }
  var entry=lookup(raw,method);
  if(entry){return Promise.resolve(entryToResponse(entry));}
  var m=String(method||'GET').toUpperCase();
  var headers=(init&&init.headers)||(input&&typeof input==='object'&&input.headers);
  var body=init&&Object.prototype.hasOwnProperty.call(init,'body')?init.body:undefined;
  if(WM_ADVANCED&&isLiveMethod(m)){
    var u=absoluteUrl(raw)||raw;
    var bodyPromise=Promise.resolve(body);
    if(body===undefined&&m!=='GET'&&m!=='HEAD'&&input&&typeof input==='object'&&typeof input.url==='string'&&typeof input.clone==='function'&&input.body!=null){
      try{ bodyPromise=input.clone().arrayBuffer().catch(function(){return undefined;}); }catch(e){}
    }
    return bodyPromise.then(function(resolvedBody){
      return requestLive(raw,m,headers,resolvedBody).then(function(live){
        if(live){
          var resp=entryToResponse(liveToEntry(live));
          try{Object.defineProperty(resp,'url',{value:live.url||u});}catch(e){}
          return resp;
        }
        reportBlocked(u,m,'fetch');
        return new Response('',{status:504,statusText:'Offline snapshot',headers:{'Content-Type':'text/plain'}});
      });
    });
  }
  reportBlocked(absoluteUrl(raw)||raw,m,'fetch');
  return Promise.resolve(new Response('',{status:504,statusText:'Offline snapshot',headers:{'Content-Type':'text/plain'}}));
};
function FakeXHR(){
  this._readyState=0;this._status=0;this._statusText='';this._responseText='';this._response='';this._responseType='';this._responseURL='';this._responseXML=null;this._upload={};this._withCredentials=false;this._timeout=0;this._headers={};this._listeners={};this._method='GET';this._url='';
  this.onreadystatechange=null;this.onload=null;this.onerror=null;this.onloadend=null;this.onprogress=null;this.onabort=null;this.ontimeout=null;
}
FakeXHR.prototype.open=function(method,url){
  this._method=String(method||'GET').toUpperCase();this._url=absoluteUrl(url)||String(url);this._readyState=1;
  if(typeof this.onreadystatechange==='function'){try{this.onreadystatechange();}catch(e){}}
};
FakeXHR.prototype.setRequestHeader=function(k,v){this._headers[String(k).toLowerCase()]=String(v);};
FakeXHR.prototype.getAllResponseHeaders=function(){
  var out='content-type: '+(this._mime||'application/octet-stream')+'\\r\\n';
  if(this._headersOut){for(var k in this._headersOut){if(Object.prototype.hasOwnProperty.call(this._headersOut,k)&&this._headersOut[k]) out+=k+': '+this._headersOut[k]+'\\r\\n';}}
  return out;
};
FakeXHR.prototype.getResponseHeader=function(k){
  var key=String(k).toLowerCase();
  if(key==='content-type') return this._mime||'application/octet-stream';
  if(this._headersOut&&Object.prototype.hasOwnProperty.call(this._headersOut,key)) return this._headersOut[key];
  return null;
};
FakeXHR.prototype.overrideMimeType=function(){};
FakeXHR.prototype.abort=function(){};
FakeXHR.prototype.addEventListener=function(type,fn){if(!fn)return;(this._listeners[type]=this._listeners[type]||[]).push(fn);};
FakeXHR.prototype.removeEventListener=function(type,fn){if(this._listeners[type])this._listeners[type]=this._listeners[type].filter(function(f){return f!==fn;});};
FakeXHR.prototype._fire=function(type){
  var ev={type:type,target:this,currentTarget:this};
  var h=this['on'+type];if(typeof h==='function'){try{h.call(this,ev);}catch(e){}}
  (this._listeners[type]||[]).forEach(function(fn){try{fn.call(this,ev);}catch(e){}});
};
FakeXHR.prototype._deliver=function(entry){
  var self=this;
  if(!entry){
    self._readyState=4;self._status=0;self._statusText='';self._responseText='';self._response='';
    self._fire('readystatechange');self._fire('error');self._fire('loadend');
    return;
  }
  setTimeout(function(){
    var d=entryData(entry);
    var mime=d.mime;
    var bytes=d.bytes;
    var text=d.text;
    self._mime=mime;self._status=entry.status||200;self._statusText=entry.statusText||'OK';self._responseURL=entry.url||self._url;self._headersOut=entry.headers||{};
    self._readyState=2;self._fire('readystatechange');
    self._readyState=3;self._responseText=text;self._response=text;self._fire('progress');
    var type=self._responseType;
    if(type==='json'){try{self._response=JSON.parse(text);}catch(e){self._response=null;}}
    else if(type==='arraybuffer'){self._response=bytes?bytes.slice().buffer:(new TextEncoder().encode(text)).buffer;}
    else if(type==='blob'){self._response=new Blob([bytes||text],{type:mime});}
    else if(type!=='text'){self._response=text;}
    self._readyState=4;self._fire('readystatechange');self._fire('load');self._fire('loadend');
  },0);
};
FakeXHR.prototype.send=function(body){
  var self=this;
  if(/^blob:/i.test(this._url)){
    var wmXhrBlob=window.__wmBlobUrls&&window.__wmBlobUrls[this._url];
    if(wmXhrBlob&&typeof wmXhrBlob.arrayBuffer==='function'){
      wmXhrBlob.arrayBuffer().then(function(buf){
        self._deliver({status:200,mime:wmXhrBlob.type||'application/octet-stream',bytes:new Uint8Array(buf),text:''});
      },function(){ self._deliver(null); });
      return;
    }
  }
  var entry=lookup(this._url,this._method);
  if(entry){this._deliver(entry);return;}
  var m=String(this._method||'GET').toUpperCase();
  if(WM_ADVANCED&&isLiveMethod(m)){
    requestLive(this._url,m,this._headers,body).then(function(live){
      if(live) self._deliver(liveToEntry(live));
      else {
        reportBlocked(self._url,m,'xhr');
        self._readyState=4;self._status=0;self._statusText='';self._responseText='';self._response='';
        self._fire('readystatechange');self._fire('error');self._fire('loadend');
      }
    });
    return;
  }
  reportBlocked(this._url,this._method,'xhr');
  this._readyState=4;this._status=0;this._statusText='';this._responseText='';this._response='';
  this._fire('readystatechange');this._fire('error');this._fire('loadend');
};
(function(){
  var props={readyState:['_readyState',false],status:['_status',false],statusText:['_statusText',false],responseURL:['_responseURL',false],response:['_response',false],responseText:['_responseText',false],responseXML:['_responseXML',false],responseType:['_responseType',true],withCredentials:['_withCredentials',true],timeout:['_timeout',true],upload:['_upload',false]};
  for(var name in props){
    (function(n,p){
      var desc={configurable:true,enumerable:true,get:function(){return this[p[0]];}};
      if(p[1]) desc.set=function(v){ if(n==='withCredentials') this[p[0]]=Boolean(v); else if(n==='timeout') this[p[0]]=Number(v)||0; else this[p[0]]=String(v); };
      Object.defineProperty(FakeXHR.prototype,n,desc);
    })(name,props[name]);
  }
})();
FakeXHR.UNSENT=0;FakeXHR.OPENED=1;FakeXHR.HEADERS_RECEIVED=2;FakeXHR.LOADING=3;FakeXHR.DONE=4;
FakeXHR.prototype.UNSENT=0;FakeXHR.prototype.OPENED=1;FakeXHR.prototype.HEADERS_RECEIVED=2;FakeXHR.prototype.LOADING=3;FakeXHR.prototype.DONE=4;
window.XMLHttpRequest=FakeXHR;
var wmWsSeq=0;
var wmWsPending={};
function wmWsPost(msg){
  try{ parent.postMessage(msg,'*'); return true; }catch(e){ return false; }
}
function ApiWebSocket(url,protocols){
  this.url=absoluteUrl(url)||String(url);
  this.readyState=0; this.binaryType='blob';
  this.protocol=Array.isArray(protocols)?String(protocols[0]||''):String(protocols||'');
  this.extensions='';
  this.onopen=null; this.onmessage=null; this.onerror=null; this.onclose=null;
  this._listeners={}; this._closed=false; this._id=++wmWsSeq;
  wmWsPending[this._id]=this;
  var origin=''; try{ origin=new URL(PAGE_URL).origin; }catch(e){}
  if(!wmWsPost({source:'webmapper-snapshot-frame',type:'ws-request',id:this._id,url:this.url,origin:origin,action:'open'})){
    var self=this; setTimeout(function(){ self._relayResult({ok:false}); },0);
  }
}
ApiWebSocket.prototype._fire=function(type,extra){
  var ev={type:type,target:this,currentTarget:this};
  if(extra){ for(var k in extra){ if(Object.prototype.hasOwnProperty.call(extra,k)) ev[k]=extra[k]; } }
  var h=this['on'+type]; if(typeof h==='function'){ try{ h.call(this,ev); }catch(e){} }
  var list=(this._listeners[type]||[]).slice();
  for(var i=0;i<list.length;i++){ try{ list[i].call(this,ev); }catch(e){} }
};
ApiWebSocket.prototype.addEventListener=function(type,fn){ if(fn){ (this._listeners[type]=this._listeners[type]||[]).push(fn); } };
ApiWebSocket.prototype.removeEventListener=function(type,fn){ if(this._listeners[type]) this._listeners[type]=this._listeners[type].filter(function(f){return f!==fn;}); };
ApiWebSocket.prototype._message=function(m){
  if(this._closed||!m) return;
  var data='';
  if(typeof m.base64==='string'&&m.base64){
    var bytes=liveBase64ToBytes(m.base64);
    data=this.binaryType==='arraybuffer'?bytes.buffer:new Blob([bytes],{type:'application/octet-stream'});
  } else { data=String(m.data!=null?m.data:''); }
  this._fire('message',{data:data,origin:''});
};
ApiWebSocket.prototype._relayResult=function(res){
  if(this._closed) return;
  if(this.readyState===0){
    if(res&&res.ok){
      this.readyState=1; this._fire('open',{});
      var msgs=res.messages||[]; for(var i=0;i<msgs.length;i++) this._message(msgs[i]);
    } else {
      this.readyState=3; this._closed=true; delete wmWsPending[this._id];
      this._fire('error',{});
      this._fire('close',{code:1006,reason:'WebSocket relay failed',wasClean:false});
    }
    return;
  }
  if(res&&res.ok){ var more=res.messages||[]; for(var j=0;j<more.length;j++) this._message(more[j]); }
  else { this._fire('error',{}); }
};
ApiWebSocket.prototype._sendPayload=function(payload){
  var pid=++wmWsSeq; wmWsPending[pid]=this;
  if(!wmWsPost({source:'webmapper-snapshot-frame',type:'ws-request',id:pid,url:this.url,action:'send',message:payload.message||'',messageBase64:payload.messageBase64||'',binary:payload.binary===true})){
    delete wmWsPending[pid]; this._fire('error',{});
  }
};
ApiWebSocket.prototype.send=function(data){
  if(this.readyState!==1) return;
  if(typeof data==='string'){ this._sendPayload({message:data}); return; }
  if(typeof ArrayBuffer!=='undefined'&&data instanceof ArrayBuffer){ this._sendPayload({messageBase64:liveBytesToBase64(new Uint8Array(data)),binary:true}); return; }
  if(typeof ArrayBuffer!=='undefined'&&ArrayBuffer.isView&&ArrayBuffer.isView(data)){ this._sendPayload({messageBase64:liveBytesToBase64(new Uint8Array(data.buffer,data.byteOffset,data.byteLength)),binary:true}); return; }
  if(typeof Blob!=='undefined'&&data instanceof Blob){ var self=this; data.arrayBuffer().then(function(buf){ if(self.readyState===1) self._sendPayload({messageBase64:liveBytesToBase64(new Uint8Array(buf)),binary:true}); }); return; }
  this._sendPayload({message:String(data)});
};
ApiWebSocket.prototype.close=function(code,reason){
  if(this.readyState===3) return;
  this.readyState=2; this._closed=true; delete wmWsPending[this._id];
  this.readyState=3; this._fire('close',{code:Number(code)||1000,reason:String(reason||''),wasClean:true});
};
ApiWebSocket.CONNECTING=0; ApiWebSocket.OPEN=1; ApiWebSocket.CLOSING=2; ApiWebSocket.CLOSED=3;
ApiWebSocket.prototype.CONNECTING=0; ApiWebSocket.prototype.OPEN=1; ApiWebSocket.prototype.CLOSING=2; ApiWebSocket.prototype.CLOSED=3;
window.WebSocket=ApiWebSocket;
var wmEsSeq=0;
var wmEsMap={};
function WMEventSource(url,options){
  this.url=absoluteUrl(url)||String(url);
  this.readyState=0; this.withCredentials=!!(options&&options.withCredentials);
  this.onopen=null; this.onmessage=null; this.onerror=null;
  this._listeners={}; this._closed=false; this._lastEventId=''; this._id=++wmEsSeq;
  wmEsMap[this._id]=this;
  var self=this;
  if(!wmWsPost({source:'webmapper-snapshot-frame',type:'event-source',id:this._id,url:this.url,pageUrl:PAGE_URL})){
    setTimeout(function(){ self._finish(true); },0);
  }
}
WMEventSource.prototype._fire=function(type,extra){
  var ev={type:type,target:this,currentTarget:this};
  if(extra){ for(var k in extra){ if(Object.prototype.hasOwnProperty.call(extra,k)) ev[k]=extra[k]; } }
  var h=this['on'+type]; if(typeof h==='function'){ try{ h.call(this,ev); }catch(e){} }
  var list=(this._listeners[type]||[]).slice();
  for(var i=0;i<list.length;i++){ try{ list[i].call(this,ev); }catch(e){} }
};
WMEventSource.prototype.addEventListener=function(type,fn){ if(fn){ (this._listeners[type]=this._listeners[type]||[]).push(fn); } };
WMEventSource.prototype.removeEventListener=function(type,fn){ if(this._listeners[type]) this._listeners[type]=this._listeners[type].filter(function(f){return f!==fn;}); };
WMEventSource.prototype._open=function(){
  if(this._closed) return;
  this.readyState=1; this._fire('open',{});
};
WMEventSource.prototype._message=function(eventName,data,lastEventId){
  if(this._closed) return;
  if(lastEventId){ this._lastEventId=String(lastEventId); }
  var name=eventName?String(eventName):'message';
  this._fire(name,{data:String(data==null?'':data),lastEventId:this._lastEventId,origin:''});
};
WMEventSource.prototype._end=function(){
  if(this._closed) return;
  this._closed=true; this.readyState=2; delete wmEsMap[this._id];
};
WMEventSource.prototype._finish=function(isError){
  if(this._closed) return;
  this._closed=true; this.readyState=2; delete wmEsMap[this._id];
  if(isError) this._fire('error',{});
};
WMEventSource.prototype.close=function(){
  if(this._closed) return;
  this._closed=true; this.readyState=2; delete wmEsMap[this._id];
  wmWsPost({source:'webmapper-snapshot-frame',type:'event-source-close',id:this._id});
};
WMEventSource.CONNECTING=0; WMEventSource.OPEN=1; WMEventSource.CLOSED=2;
WMEventSource.prototype.CONNECTING=0; WMEventSource.prototype.OPEN=1; WMEventSource.prototype.CLOSED=2;
window.EventSource=WMEventSource;
var WM_FRAMES=(window.__wmFrames&&typeof window.__wmFrames==='object')?window.__wmFrames:{};
var WM_FRAME_REQS={};
var WM_FRAME_RELAYS={};
var WM_FRAME_BLOBS={};
var WM_RELAY_SEQ=0;
var WM_FRAME_SEQ=0;
var wmInternalFrameSet=false;
var WM_FRAME_ATTRS='allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-presentation allow-orientation-lock allow-pointer-lock allow-downloads';
function wmFrameReasonText(reason){
  var r=String(reason||'');
  if(/^http-(?:401|403|407|419|429|451|503)$/.test(r)) return "The frame site refused Webmapper's reader (HTTP "+r.slice(5)+"). Webmapper does not try to get around bot checks.";
  if(r.indexOf('http-')===0) return 'The frame site returned an error (HTTP '+r.slice(5)+').';
  if(r==='fetch-error'||r==='read-error') return 'Webmapper could not reach the frame site.';
  if(r==='timeout') return 'The frame took too long to load.';
  if(r==='blocked') return 'The frame site showed a browser check and blocked Webmapper.';
  if(r==='not_html') return 'The frame address is not a web page.';
  if(r==='too_large'||r==='size-limit'||r==='budget'||r==='fetch-limit'||r==='kind-limit') return 'The frame is too large or too heavy for Webmapper to pack.';
  if(r==='private'||r==='invalid'||r==='tracker') return 'The frame address is not allowed.';
  if(r==='cycle') return 'This frame refers back to itself.';
  if(r==='depth'||r==='limit') return 'This page has too many or too deeply nested frames to pack.';
  if(r==='srcdoc') return 'This frame was written by a script and cannot be packed.';
  return 'Webmapper could not pack this embedded frame.';
}
function wmFrameError(el,reason){
  try{
    if(!el||!el.parentNode) return;
    var card=document.createElement('div');
    card.setAttribute('data-wm-frame-error','true');
    card.setAttribute('role','note');
    var originalClass=el.getAttribute&&el.getAttribute('class');
    if(originalClass) card.setAttribute('class',originalClass);
    card.style.cssText='display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;width:100%;height:100%;min-height:120px;overflow:auto;box-sizing:border-box;padding:16px;text-align:center;background:#f7f8fa;color:#3c4048;font:13px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;border:1px solid #dfe3e8;border-radius:6px;';
    var w=el.getAttribute&&el.getAttribute('width');
    var h=el.getAttribute&&el.getAttribute('height');
    if(w&&/^[0-9]+(%|px)?$/.test(w)) card.style.width=/^[0-9]+$/.test(w)?w+'px':w;
    if(h&&/^[0-9]+(%|px)?$/.test(h)) card.style.height=/^[0-9]+$/.test(h)?h+'px':h;
    var originalStyle=el.getAttribute&&el.getAttribute('style');
    if(originalStyle) card.style.cssText=card.style.cssText+';'+originalStyle;
    var title=document.createElement('strong');
    title.style.cssText='font-weight:600;font-size:13px;color:#252b33;';
    title.textContent='Embedded frame not packed';
    var detail=document.createElement('span');
    detail.textContent=wmFrameReasonText(reason);
    card.appendChild(title); card.appendChild(detail);
    el.parentNode.replaceChild(card,el);
  }catch(e){}
}
function wmFrameBootHtml(html){
  try{
    var boot='<script>window.__wmFrameNested=1;<'+'/script>';
    try{
      if(window.__wmPending&&typeof window.__wmPending==='object'){
        var p=JSON.stringify(window.__wmPending).replace(/</g,function(){return String.fromCharCode(92)+'u003c';});
        boot+='<script>window.__wmPending='+p+';<'+'/script>';
      }
    }catch(e){}
    try{
      if(window.__wmCaptured&&typeof window.__wmCaptured==='object'){
        var c=JSON.stringify(window.__wmCaptured).replace(/</g,function(){return String.fromCharCode(92)+'u003c';});
        boot+='<script>window.__wmCaptured='+c+';<'+'/script>';
      }
    }catch(e){}
    if(boot){
      if(html.indexOf('<script id="wm-snapshot-runtime">')>=0) html=html.replace('<script id="wm-snapshot-runtime">',function(m){return boot+m;});
      else if(/<head[^>]*>/i.test(html)) html=html.replace(/<head[^>]*>/i,function(m){return m+boot;});
      else html=boot+html;
    }
    return html;
  }catch(e){return '';}
}
function wmApplyFrameAttrs(el){
  wmInternalFrameSet=true;
  try{
    origSetAttribute.call(el,'sandbox',WM_FRAME_ATTRS);
    var allow=el.getAttribute('allow')||'';
    if(allow.indexOf('fullscreen')<0) allow=(allow?allow.replace(/;\s*$/,'')+'; ':'')+'autoplay; fullscreen; gamepad; clipboard-read; clipboard-write; encrypted-media; picture-in-picture';
    origSetAttribute.call(el,'allow',allow);
    origSetAttribute.call(el,'allowfullscreen','');
    origSetAttribute.call(el,'referrerpolicy','no-referrer');
  }catch(e){}
  wmInternalFrameSet=false;
}
function wmSetFrameBlob(el,url){
  wmInternalFrameSet=true;
  WM_FRAME_BLOBS[url]=true;
  try{ origSetAttribute.call(el,'src',url); }catch(e){}
  wmInternalFrameSet=false;
}
function wmSetFrameDoc(el,html){
  var doc=wmFrameBootHtml(html);
  if(!doc) return false;
  wmApplyFrameAttrs(el);
  try{ el.setAttribute('data-wm-frame-loaded','true'); }catch(e){}
  wmInternalFrameSet=true;
  var ok=false;
  try{
    var url=URL.createObjectURL(new Blob([doc],{type:'text/html'}));
    WM_FRAME_BLOBS[url]=true;
    el.removeAttribute('srcdoc');
    origSetAttribute.call(el,'src',url);
    ok=true;
  }catch(e){}
  wmInternalFrameSet=false;
  return ok;
}
function wmLoadEmptyFrame(el){
  // Leave an empty frame as about:blank so the page's own scripts can still
  // open and write into it (code editors, game shells and ad frames do this).
  try{ el.setAttribute('data-wm-frame-loaded','true'); }catch(e){}
}
function wmLoadPackedFrame(el,id){
  var html=WM_FRAMES[id];
  if(typeof html!=='string'||!html){ wmFrameError(el,'unpackable'); return; }
  if(!wmSetFrameDoc(el,html)) wmFrameError(el,'unpackable');
}
function wmRequestFrame(el,u){
  if(WM_FRAME_SEQ>=24){ wmFrameError(el,'limit'); return; }
  var id=++WM_FRAME_SEQ;
  var done=false;
  var timer=setTimeout(function(){ if(done)return; done=true; delete WM_FRAME_REQS[id]; wmFrameError(el,'timeout'); },45000);
  WM_FRAME_REQS[id]={el:el,resolve:function(res){
    if(done) return;
    done=true; clearTimeout(timer); delete WM_FRAME_REQS[id];
    if(res&&res.ok&&typeof res.html==='string'&&res.html){
      if(wmSetFrameDoc(el,res.html)) return;
    }
    wmFrameError(el,res&&res.reason?res.reason:'unpackable');
  }};
  try{
    parent.postMessage({source:'webmapper-snapshot-frame',type:'frame-request',id:id,url:u},'*');
  }catch(e){ if(!done){done=true;clearTimeout(timer);delete WM_FRAME_REQS[id];wmFrameError(el,'fetch-error');} }
}
function wmAssignFrameSource(el,attr,value){
  var raw=value==null?'':String(value).trim();
  if(attr==='src' && WM_FRAME_BLOBS[raw]){
    wmInternalFrameSet=true;
    try{ origSetAttribute.call(el,'src',raw); }catch(e){}
    wmInternalFrameSet=false;
    return;
  }
  if(attr==='srcdoc'){ wmFrameError(el,'srcdoc'); return; }
  if(!raw||/^about:blank/i.test(raw)){ wmLoadEmptyFrame(el); return; }
  if(/^(?:data|blob|javascript):/i.test(raw)){ wmFrameError(el,'invalid'); return; }
  var u=absoluteUrl(raw);
  if(!u||!/^https?:/i.test(u)){ wmFrameError(el,'invalid'); return; }
  wmInternalFrameSet=true;
  try{ el.removeAttribute('src'); }catch(e){}
  wmInternalFrameSet=false;
  wmRequestFrame(el,u);
}
function wmHandleFrameElement(el){
  if(!el||el.nodeType!==1) return;
  var tag=(el.tagName||'').toLowerCase();
  if(tag==='frameset'||tag==='frame'){ wmFrameError(el,'invalid'); return; }
  if(tag!=='iframe') return;
  if(el.getAttribute('data-wm-frame-loaded')==='true') return;
  var id=el.getAttribute('data-wm-frame-id');
  if(id){ wmLoadPackedFrame(el,id); return; }
  if(el.getAttribute('data-wm-frame-empty')==='true'){ wmLoadEmptyFrame(el); return; }
  var raw=(el.getAttribute('src')||'').trim();
  var sd=el.getAttribute('srcdoc');
  if(sd!==null && sd!==undefined && sd!==''){ wmFrameError(el,'srcdoc'); return; }
  if(!raw||/^about:blank/i.test(raw)){ wmLoadEmptyFrame(el); return; }
  wmAssignFrameSource(el,'src',raw);
}
function wmScanFrames(root){
  if(!root) return;
  try{
    if(root.nodeType===1 && /^(iframe|frame|frameset)$/i.test(root.tagName||'')) wmHandleFrameElement(root);
    if(root.querySelectorAll){
      var frames=[].slice.call(root.querySelectorAll('iframe,frame,frameset'));
      for(var i=0;i<frames.length;i++) wmHandleFrameElement(frames[i]);
    }
  }catch(e){}
}
try{
  if(window.MutationObserver && document.documentElement){
    var wmFrameQueue=[],wmFrameQueued=false;
    var wmFlushFrameQueue=function(){
      wmFrameQueued=false;
      var q=wmFrameQueue; wmFrameQueue=[];
      for(var i=0;i<q.length;i++){
        try{ if(q[i].nodeType===1) wmHandleFrameElement(q[i]); }catch(e){}
      }
    };
    var wmQueueFrame=function(el){
      if(!el||el.nodeType!==1) return;
      if(wmFrameQueue.length<120 && wmFrameQueue.indexOf(el)<0) wmFrameQueue.push(el);
      if(!wmFrameQueued){ wmFrameQueued=true; setTimeout(wmFlushFrameQueue,0); }
    };
    var wmFrameObserver=new MutationObserver(function(records){
      for(var i=0;i<records.length;i++){
        var rec=records[i];
        if(rec.type==='attributes'){ if(rec.target&&rec.target.nodeType===1 && /^(iframe|frame|frameset)$/i.test(rec.target.tagName||'')) wmQueueFrame(rec.target); }
        else if(rec.addedNodes){ for(var j=0;j<rec.addedNodes.length;j++){ var n=rec.addedNodes[j]; if(n.nodeType===1 && (/^(iframe|frame|frameset)$/i.test(n.tagName||'') || (n.querySelector&&n.querySelector('iframe,frame,frameset')))) wmScanFrames(n); } }
      }
    });
    wmFrameObserver.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src','srcdoc']});
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',function(){wmScanFrames(document);});
  wmScanFrames(document);
  setTimeout(function(){wmScanFrames(document);},900);
}catch(e){}
try{
  navigator.sendBeacon=function(url,data){
    var target=absoluteUrl(url)||String(url);
    if(!WM_ADVANCED||!/^https?:/i.test(target)){ reportBlocked(target,'POST','beacon'); return false; }
    var headers={};
    if(typeof data==='string') headers['content-type']='text/plain;charset=UTF-8';
    requestLive(target,'POST',headers,data).then(function(live){ if(!live) reportBlocked(target,'POST','beacon'); });
    return true;
  };
}catch(e){}
try{
  var wmHandleRedirect=function(raw,transport){
    var target=absoluteUrl(raw);
    if(target&&/^https?:/i.test(target)&&target!==String(PAGE_URL||'').split('#')[0]){
      try{parent.postMessage({source:'webmapper-snapshot-frame',type:'navigate',url:target,title:'',redirect:true},'*');}catch(e){}
      return true;
    }
    reportBlocked(target||String(raw||''),'GET',transport||'redirect');
    try{parent.postMessage({source:'webmapper-snapshot-frame',type:'popup-blocked',url:String(raw||''),reason:transport||'redirect'},'*');}catch(e){}
    return false;
  };
  window.open=function(url){
    var raw=url==null?'':String(url);
    var target=absoluteUrl(raw);
    if(target&&/^https?:/i.test(target)){
      try{parent.postMessage({source:'webmapper-snapshot-frame',type:'navigate',url:target,title:'',popup:true},'*');}catch(e){}
      return null;
    }
    reportBlocked(raw||'about:blank','GET','popup');
    try{parent.postMessage({source:'webmapper-snapshot-frame',type:'popup-blocked',url:raw,reason:'popup'},'*');}catch(e){}
    return null;
  };
  try{
    Location.prototype.assign=function(u){ wmHandleRedirect(u,'location'); };
    Location.prototype.replace=function(u){ wmHandleRedirect(u,'location'); };
  }catch(e){}
  try{
    if(window.navigation&&typeof window.navigation.addEventListener==='function'){
      window.navigation.addEventListener('navigate',function(ev){
        try{
          if(!ev||ev.hashChange||ev.downloadRequest||ev.formData) return;
          var dest=ev.destination&&ev.destination.url||'';
          if(!dest) return;
          var target=absoluteUrl(dest);
          if(!target||!/^https?:/i.test(target)) return;
          if(target===String(location.href).split('#')[0]) return;
          if(ev.cancelable){ try{ev.preventDefault();}catch(e){} }
          try{parent.postMessage({source:'webmapper-snapshot-frame',type:'navigate',url:target,title:'',redirect:true,intercept:'navigation'},'*');}catch(e){}
        }catch(e){}
      });
    }
  }catch(e){}
  try{
    window.addEventListener('beforeunload',function(){
      try{parent.postMessage({source:'webmapper-snapshot-frame',type:'frame-leave',url:String(PAGE_URL||location.href)},'*');}catch(e){}
    });
  }catch(e){}
  var wmScanMetaRefresh=function(){
    try{
      var metas=document.querySelectorAll('meta[http-equiv]');
      for(var i=0;i<metas.length;i++){
        var m=metas[i];
        if(String(m.getAttribute('http-equiv')||'').toLowerCase()!=='refresh') continue;
        var c=String(m.getAttribute('content')||'');
        var mm=c.match(/url\s*=\s*['"]?([^'";]+)/i);
        if(mm&&mm[1]) wmHandleRedirect(mm[1].trim(),'meta-refresh');
        m.remove();
      }
    }catch(e){}
  };
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',wmScanMetaRefresh); else wmScanMetaRefresh();
  setTimeout(wmScanMetaRefresh,300);
  document.addEventListener('click',function(ev){
    var t=ev.target&&ev.target.closest?ev.target.closest('button,a,[role="button"]'):null;
    if(!t) return;
    var label=((t.innerText||'')+' '+(t.getAttribute&&t.getAttribute('aria-label')||'')).replace(/\s+/g,' ').trim().toLowerCase();
    if(!/(sign in|log in|login|continue with|github|google|apple)/.test(label)) return;
    setTimeout(function(){
      try{
        var bodyTxt=(document.body&&document.body.innerText||'').toLowerCase();
        var hasWidget=!!document.querySelector('[class*="turnstile"],[id*="turnstile"],[name*="cf-turnstile"],iframe[src*="challenges.cloudflare.com"],iframe[src*="turnstile"]');
        if(!hasWidget && /(human verification|verification failed|cloudflare)/.test(bodyTxt) && /(could not load|couldn\'t load|failed|blocking|blocked)/.test(bodyTxt)){
          parent.postMessage({source:'webmapper-snapshot-frame',type:'popup-blocked',url:String(t.getAttribute&&t.getAttribute('href')||''),reason:'verification'},'*');
        }
      }catch(e){}
    },700);
  },true);
}catch(e){}
try{
  if(navigator.serviceWorker&&navigator.serviceWorker.register){
    var wmSwReg={scope:'/',installing:null,waiting:null,active:null,updateViaCache:'none',update:function(){return Promise.resolve();},unregister:function(){return Promise.resolve(true);}};
    navigator.serviceWorker.register=function(){return Promise.resolve(wmSwReg);};
    try{ navigator.serviceWorker.getRegistrations=function(){return Promise.resolve([]);}; }catch(e){}
    try{ navigator.serviceWorker.getRegistration=function(){return Promise.resolve(undefined);}; }catch(e){}
    try{ Object.defineProperty(navigator.serviceWorker,'ready',{configurable:true,get:function(){return Promise.resolve(wmSwReg);}}); }catch(e){}
  }
}catch(e){}
try{
  window.__wmCanvasContexts=[];
  if(window.HTMLCanvasElement&&HTMLCanvasElement.prototype){
    var wmOrigGetContext=HTMLCanvasElement.prototype.getContext;
    if(typeof wmOrigGetContext==='function'){
      HTMLCanvasElement.prototype.getContext=function(type){
        var args=Array.prototype.slice.call(arguments);
        var idx=-1;
        try{ var all=document.getElementsByTagName('canvas'); for(var i=0;i<all.length;i++){ if(all[i]===this){ idx=i; break; } } }catch(e){}
        var ctx=null, err='';
        try{ ctx=wmOrigGetContext.apply(this,args); }catch(e){ err=String(e&&e.message||e); }
        try{ if(window.__wmCanvasContexts.length<60) window.__wmCanvasContexts.push({type:String(type||''),ok:!!ctx,error:err,canvasIndex:idx}); }catch(e){}
        if(!ctx && err) throw new Error(err);
        return ctx;
      };
    }
  }
}catch(e){}
try{
  window.__wmAudioContexts=[];
  var wmNativeAC=window.AudioContext||window.webkitAudioContext;
  var wmAudioGestureBound=false;
  var wmResumeAudio=function(){
    try{
      var list=window.__wmAudioContexts||[];
      for(var i=0;i<list.length;i++){
        var c=list[i];
        if(c&&c.state==='suspended'&&typeof c.resume==='function'){
          try{ var pr=c.resume(); if(pr&&pr.catch) pr.catch(function(){}); }catch(e){}
        }
      }
    }catch(e){}
  };
  var wmBindAudioGesture=function(){
    if(wmAudioGestureBound) return; wmAudioGestureBound=true;
    var types=['pointerdown','mousedown','touchstart','keydown'];
    for(var i=0;i<types.length;i++){
      try{ window.addEventListener(types[i],wmResumeAudio,{capture:true,passive:true}); }catch(e){ try{window.addEventListener(types[i],wmResumeAudio,true);}catch(x){} }
      try{ document.addEventListener(types[i],wmResumeAudio,true); }catch(e){}
    }
  };
  if(typeof wmNativeAC==='function'){
    wmBindAudioGesture();
    var WMAudioContext=function(){
      var args=Array.prototype.slice.call(arguments);
      var ctx;
      try{ ctx=args.length?new wmNativeAC(args[0]):new wmNativeAC(); }catch(e){ ctx=new wmNativeAC(); }
      try{
        ctx.__wmKind='AudioContext';
        window.__wmAudioContexts.push(ctx);
        if(window.__wmAudioContexts.length>16) window.__wmAudioContexts.shift();
        if(ctx.state==='suspended'&&typeof ctx.resume==='function'){ try{ var pr=ctx.resume(); if(pr&&pr.catch) pr.catch(function(){}); }catch(e){} }
      }catch(e){}
      return ctx;
    };
    WMAudioContext.prototype=wmNativeAC.prototype;
    try{ Object.setPrototypeOf(WMAudioContext,wmNativeAC); }catch(e){}
    window.AudioContext=WMAudioContext;
    if(window.webkitAudioContext) window.webkitAudioContext=WMAudioContext;
  }
}catch(e){}
try{
  window.__wmFullscreenEl=null;
  var wmFsPrev=null;
  var wmFsRestore=function(){
    try{ if(wmFsPrev&&wmFsPrev.el&&wmFsPrev.el.style){ wmFsPrev.el.style.cssText=wmFsPrev.css; } }catch(e){}
    wmFsPrev=null;
  };
  var wmFsSet=function(el){
    try{
      if(wmFsPrev&&wmFsPrev.el!==el) wmFsRestore();
      if(el&&el.style){
        if(!wmFsPrev) wmFsPrev={el:el,css:el.style.cssText};
        el.style.position='fixed'; el.style.left='0'; el.style.top='0'; el.style.width='100vw'; el.style.height='100vh'; el.style.maxWidth='none'; el.style.maxHeight='none'; el.style.margin='0'; el.style.zIndex='2147483646'; el.style.background='#000';
      }
      window.__wmFullscreenEl=el||null;
      try{ document.dispatchEvent(new Event('fullscreenchange')); document.dispatchEvent(new Event('webkitfullscreenchange')); }catch(e){}
      try{ if(typeof document.onfullscreenchange==='function') document.onfullscreenchange(new Event('fullscreenchange')); }catch(e){}
    }catch(e){}
  };
  var wmRequestFs=function(){ wmFsSet(this); try{return Promise.resolve();}catch(e){return undefined;} };
  if(window.Element&&Element.prototype){
    try{ Object.defineProperty(Element.prototype,'requestFullscreen',{configurable:true,writable:true,value:wmRequestFs}); }catch(e){ Element.prototype.requestFullscreen=wmRequestFs; }
    try{ Element.prototype.webkitRequestFullscreen=wmRequestFs; }catch(e){}
    try{ Element.prototype.webkitRequestFullScreen=wmRequestFs; }catch(e){}
    try{ Element.prototype.mozRequestFullScreen=wmRequestFs; }catch(e){}
    try{ Element.prototype.msRequestFullscreen=wmRequestFs; }catch(e){}
  }
  var wmExitFs=function(){ wmFsSet(null); wmFsRestore(); try{return Promise.resolve();}catch(e){return undefined;} };
  try{ if(window.Document&&Document.prototype){ Document.prototype.exitFullscreen=wmExitFs; Document.prototype.webkitExitFullscreen=wmExitFs; Document.prototype.webkitCancelFullScreen=wmExitFs; } }catch(e){}
  try{ document.exitFullscreen=wmExitFs; }catch(e){}
  try{ Object.defineProperty(Document.prototype,'fullscreenEnabled',{configurable:true,get:function(){return true;}}); }catch(e){}
  try{ Object.defineProperty(Document.prototype,'webkitFullscreenEnabled',{configurable:true,get:function(){return true;}}); }catch(e){}
  try{ Object.defineProperty(Document.prototype,'fullscreenElement',{configurable:true,get:function(){return window.__wmFullscreenEl;}}); }catch(e){}
  try{ Object.defineProperty(Document.prototype,'webkitFullscreenElement',{configurable:true,get:function(){return window.__wmFullscreenEl;}}); }catch(e){}
}catch(e){}
try{
  window.__wmPointerLockEl=null;
  var wmPointerSet=function(el){
    try{
      window.__wmPointerLockEl=el||null;
      try{ document.dispatchEvent(new Event('pointerlockchange')); document.dispatchEvent(new Event('webkitpointerlockchange')); }catch(e){}
      try{ if(typeof document.onpointerlockchange==='function') document.onpointerlockchange(new Event('pointerlockchange')); }catch(e){}
    }catch(e){}
  };
  if(window.Element&&Element.prototype){
    var wmReqPL=function(){ wmPointerSet(this); try{return Promise.resolve();}catch(e){return undefined;} };
    try{ Object.defineProperty(Element.prototype,'requestPointerLock',{configurable:true,writable:true,value:wmReqPL}); }catch(e){ Element.prototype.requestPointerLock=wmReqPL; }
    try{ Element.prototype.webkitRequestPointerLock=wmReqPL; }catch(e){}
    try{ Element.prototype.mozRequestPointerLock=wmReqPL; }catch(e){}
  }
  var wmExitPL=function(){ wmPointerSet(null); };
  try{ if(window.Document&&Document.prototype){ Document.prototype.exitPointerLock=wmExitPL; Document.prototype.webkitExitPointerLock=wmExitPL; Document.prototype.mozExitPointerLock=wmExitPL; } }catch(e){}
  try{ document.exitPointerLock=wmExitPL; }catch(e){}
  try{ Object.defineProperty(Document.prototype,'pointerLockElement',{configurable:true,get:function(){return window.__wmPointerLockEl;}}); }catch(e){}
  try{ Object.defineProperty(Document.prototype,'webkitPointerLockElement',{configurable:true,get:function(){return window.__wmPointerLockEl;}}); }catch(e){}
}catch(e){}
try{
  document.addEventListener('pointerdown',function(){ try{window.focus();}catch(e){} },true);
  document.addEventListener('mousedown',function(){ try{window.focus();}catch(e){} },true);
}catch(e){}
function installScrollStyle(){
  if(wmScrollStyle) return;
  try{
    wmScrollStyle=document.createElement('style');
    wmScrollStyle.id='wm-scroll-only-style';
    wmScrollStyle.textContent='html.wm-scroll-only a,html.wm-scroll-only button,html.wm-scroll-only input,html.wm-scroll-only select,html.wm-scroll-only textarea,html.wm-scroll-only label,html.wm-scroll-only summary,html.wm-scroll-only [role="button"],html.wm-scroll-only [onclick]{pointer-events:none !important;} html.wm-scroll-only{cursor:default !important;}';
    (document.head||document.documentElement).appendChild(wmScrollStyle);
  }catch(e){}
}
function applyMode(mode){
  scrollOnly=mode==='scroll';
  try{
    if(scrollOnly){ installScrollStyle(); document.documentElement.classList.add('wm-scroll-only'); }
    else { document.documentElement.classList.remove('wm-scroll-only'); }
  }catch(e){}
}
function guardScrollOnly(e){
  if(!scrollOnly) return;
  try{e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();}catch(err){}
}
['click','dblclick','mousedown','mouseup','pointerdown','pointerup','auxclick','contextmenu'].forEach(function(type){
  window.addEventListener(type,guardScrollOnly,true);
});
document.addEventListener('click',function(e){
  if(scrollOnly) return;
  var t=e.target;
  var a=t&&t.closest?t.closest('a[href]'):null;
  if(!a)return;
  var raw=a.getAttribute('href')||'';
  if(!raw||raw.charAt(0)==='#'||/^javascript:/i.test(raw))return;
  e.preventDefault();
  var target=absoluteUrl(raw);
  if(target&&/^https?:/i.test(target)){
    var label=(a.getAttribute('aria-label')||a.getAttribute('title')||a.textContent||'').replace(/\\s+/g,' ').trim().slice(0,160);
    try{parent.postMessage({source:'webmapper-snapshot-frame',type:'navigate',url:target,title:label},'*');}catch(err){}
    return;
  }
  reportBlocked(target||raw,'GET','link');
},true);
function wmShowFormResult(target,status,reason){
  try{
    var old=document.getElementById('wm-form-result'); if(old) old.remove();
    var host='the site'; try{host=new URL(target).hostname.replace(/^www[.]/,'');}catch(e){}
    var wrap=document.createElement('div');
    wrap.id='wm-form-result'; wrap.setAttribute('data-wm-form-result','true'); wrap.setAttribute('role','alert');
    wrap.style.cssText='position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(247,248,250,0.95);color:#3c4048;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;';
    var card=document.createElement('div');
    card.style.cssText='max-width:460px;width:100%;box-sizing:border-box;padding:22px 24px;text-align:center;background:#fff;border:1px solid #dfe3e8;border-radius:10px;box-shadow:0 8px 28px rgba(30,40,55,0.12);';
    var eyebrow=document.createElement('div'); eyebrow.textContent='WEBMAPPER · FORM';
    eyebrow.style.cssText='font-size:10px;letter-spacing:0.08em;font-weight:700;color:#8a929c;margin-bottom:8px;';
    var title=document.createElement('h2'); title.style.cssText='margin:0 0 8px;font-size:19px;line-height:1.25;color:#252b33;font-weight:650;';
    var detail=document.createElement('p'); detail.style.cssText='margin:0 0 16px;font-size:13px;color:#525b66;';
    var btn=document.createElement('button'); btn.type='button'; btn.textContent='Back to form';
    btn.setAttribute('data-wm-form-result-close','true');
    btn.style.cssText='appearance:none;border:1px solid #d5dbe2;background:#fff;color:#252b33;border-radius:7px;padding:7px 12px;font:600 13px system-ui,sans-serif;cursor:pointer;';
    btn.onclick=function(){ try{wrap.remove();}catch(e){} };
    if(reason==='send-failed'){
      title.textContent='Webmapper could not send this form';
      detail.textContent='Webmapper could not reach '+host+' to send the form. Check your connection and try again, or open the live page.';
    } else if(status>=400){
      title.textContent='The site refused the form';
      detail.textContent='The site answered HTTP '+status+'. Your form was sent to '+host+', but the site did not accept it. Check the fields and try again.';
    } else {
      title.textContent='Form sent';
      detail.textContent='Your form was sent to '+host+'. The site answered HTTP '+status+' and did not open a new page, so Webmapper stayed on the form.';
    }
    card.appendChild(eyebrow); card.appendChild(title); card.appendChild(detail); card.appendChild(btn); wrap.appendChild(card);
    (document.body||document.documentElement).appendChild(wrap);
  }catch(e){}
}
try{ window.__wmFormResults=[]; }catch(e){}
function wmFormRecord(entry){
  try{
    if(!Array.isArray(window.__wmFormResults)) window.__wmFormResults=[];
    if(window.__wmFormResults.length<40) window.__wmFormResults.push(entry);
  }catch(e){}
}
function wmSubmitForm(form){
  try{
    if(!form||String(form.tagName||'').toLowerCase()!=='form') return;
    var rawAction=form.getAttribute('action')||PAGE_URL;
    if(/^javascript:/i.test(rawAction)) return;
    var method=String(form.getAttribute('method')||'GET').toUpperCase();
    var fd=new FormData(form);
    var params=new URLSearchParams();
    fd.forEach(function(v,k){ if(typeof v==='string') params.append(k,v); else if(typeof File!=='undefined'&&v instanceof File) params.append(k,v.name||''); });
    var target=absoluteUrl(rawAction)||PAGE_URL;
    if(method==='GET'){
      var qs=params.toString();
      if(qs) target+=(target.indexOf('?')>=0?'&':'?')+qs;
      try{parent.postMessage({source:'webmapper-snapshot-frame',type:'navigate',url:target,title:''},'*');}catch(err){}
      return;
    }
    if(method!=='POST'&&method!=='PUT'&&method!=='PATCH'&&method!=='DELETE') method='POST';
    var enctype=String(form.getAttribute('enctype')||form.enctype||'').toLowerCase();
    var hasFile=false;
    try{ var fileInputs=form.querySelectorAll('input[type=\"file\"]'); for(var fi=0;fi<fileInputs.length;fi++){ if(fileInputs[fi].files&&fileInputs[fi].files.length>0){ hasFile=true; break; } } }catch(e){}
    var headers={}; var body;
    if(enctype==='multipart/form-data'||hasFile){ body=fd; }
    else if(enctype==='text/plain'){ var lines=[]; params.forEach(function(v,k){ lines.push(k+'='+v); }); body=lines.join('\\r\\n'); headers['content-type']='text/plain'; }
    else { body=params.toString(); headers['content-type']='application/x-www-form-urlencoded'; }
    requestLive(target,method,headers,body).then(function(live){
      if(!live){
        wmFormRecord({url:target,method:method,enctype:enctype||(hasFile?'multipart/form-data':'urlencoded'),ok:false,status:0,error:'send-failed'});
        reportBlocked(target,method,'form'); wmShowFormResult(target,0,'send-failed'); return;
      }
      var finalUrl=live.url||target;
      var echoText=''; try{ echoText=new TextDecoder().decode(liveBase64ToBytes(live.bodyBase64||'')).slice(0,4000); }catch(e){}
      wmFormRecord({url:target,method:method,enctype:hasFile?'multipart/form-data':(enctype||'urlencoded'),ok:live.status>=200&&live.status<400,status:Number(live.status)||0,redirected:live.redirected===true,finalUrl:finalUrl,echo:echoText});
      if(live.redirected || finalUrl!==target){
        try{parent.postMessage({source:'webmapper-snapshot-frame',type:'navigate',url:finalUrl,title:'',reload:true},'*');}catch(err){}
        return;
      }
      wmShowFormResult(finalUrl,Number(live.status)||200);
    });
  }catch(err){}
}
document.addEventListener('submit',function(e){
  var form=e.target;
  if(!form||String(form.tagName||'').toLowerCase()!=='form') return;
  var actionAttr=form.getAttribute('action');
  var methodAttr=form.getAttribute('method');
  if((actionAttr===null||actionAttr==='')&&(methodAttr===null||methodAttr==='')) return;
  e.preventDefault();
  try{ e.stopImmediatePropagation(); }catch(err){}
  if(scrollOnly||!WM_ADVANCED) return;
  wmSubmitForm(form);
},true);
try{
  var wmNativeFormSubmit=HTMLFormElement.prototype.submit;
  if(typeof wmNativeFormSubmit==='function'){
    HTMLFormElement.prototype.submit=function(){
      if(!scrollOnly&&WM_ADVANCED){
        var actionAttr=this.getAttribute('action');
        var methodAttr=this.getAttribute('method');
        if((actionAttr===null||actionAttr==='')&&(methodAttr===null||methodAttr==='')){ return wmNativeFormSubmit.apply(this,arguments); }
        wmSubmitForm(this); return;
      }
      return wmNativeFormSubmit.apply(this,arguments);
    };
  }
}catch(e){}
try{Object.defineProperty(Document.prototype,'baseURI',{configurable:true,get:function(){return PAGE_URL;}});}catch(e){}
try{
  ['pushState','replaceState'].forEach(function(method){
    var original=window.history[method];
    if(typeof original==='function'){
      window.history[method]=function(){try{return original.apply(window.history,arguments);}catch(e){return undefined;}};
    }
  });
}catch(e){}
function resolveSpecifier(raw){
  if(typeof raw!=='string') return raw;
  var s=raw.trim();
  if(!s) return raw;
  if(s.indexOf('//')===0 || /^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  try{return new URL(s,PAGE_URL).href;}catch(e){return raw;}
}
window.__wmResolveSpecifier=resolveSpecifier;
window.__wmImport=function(raw,base){
  var spec=String(raw==null?'':raw);
  var target=spec;
  try{ target=new URL(spec, base || PAGE_URL).href; }catch(e){}
  try{
    var mapEl=document.querySelector('script[type="importmap"]');
    if(mapEl){
      var imports=(JSON.parse(mapEl.textContent||'{}').imports)||{};
      if(Object.prototype.hasOwnProperty.call(imports,target) && typeof imports[target]==='string'){
        return import(imports[target]);
      }
    }
  }catch(e){}
  if(WM_SCRIPTS[target]) return import(WM_SCRIPTS[target]);
  if(!WM_ADVANCED) return Promise.reject(new Error('Loading chunk failed: '+target));
  return requestCapture(target,'js','GET').then(function(res){
    var data=res?(res.dataUrl||WM_SCRIPTS[target]):WM_SCRIPTS[target];
    if(!data) throw new Error('Loading chunk failed: '+target);
    return import(data);
  });
};
window.__wmLoadPackedStyle=function(dep){
  return new Promise(function(resolve){
    try{
      var raw=String(dep||'');
      var u=absoluteUrl(raw);
      var href=assetUrl(u);
      if(!href||!/^data:|^blob:/i.test(href)){ resolve(); return; }
      var link=document.createElement('link');
      link.rel='stylesheet';
      link.setAttribute('data-wm-vite-css','true');
      link.href=href;
      var done=false;
      var finish=function(){ if(done)return; done=true; resolve(); };
      link.addEventListener('load',finish);
      link.addEventListener('error',finish);
      setTimeout(finish,2500);
      (document.head||document.documentElement).appendChild(link);
    }catch(e){ resolve(); }
  });
};
function assetUrl(raw){
  if(typeof raw!=='string') return raw;
  var s=raw.trim();
  if(s.indexOf('data:,wm-pending-')===0) s=s.slice(6);
  if(!s||/^(?:data:|blob:|about:|javascript:|#)/i.test(s)) return raw;
  if(s.indexOf('wm-pending-')===0) return resolvePendingValue(s);
  var u=absoluteUrl(s);
  if(!u) return raw;
  if(Object.prototype.hasOwnProperty.call(WM_ASSETS,u)) return resolvePendingValue(WM_ASSETS[u]);
  try{var p=new URL(u); var k=p.pathname+p.search; if(pathAssetIndex[k]) return resolvePendingValue(WM_ASSETS[pathAssetIndex[k]]);}catch(e){}
  if(u && /^https?:/i.test(u) && /\.css(?:[?#]|$)/i.test(u)){ reportMissingAsset(u); return 'data:text/css,'; }
  if(u && /^https?:/i.test(u) && u.indexOf('/_next/image?')>=0){ reportMissingAsset(u); return 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'; }
  if(u && /^https?:/i.test(u) && /\.(?:png|jpe?g|webp|gif|svg|avif|ico|bmp|woff2?|ttf|otf|mp4|webm|mp3|ogg|m4a|oga|wav|flac|mov)(?:[?#]|$)/i.test(u)) reportMissingAsset(u);
  return raw;
}
function reportMissingAsset(u){
  if(!u||wmIsTrackerUrl(u)||missingCount>=160||missingAssets[u]) return;
  var kind='image';
  if(/\.(?:woff2?|ttf|otf)(?:[?#]|$)/i.test(u)) kind='font';
  else if(/\.(?:mp4|webm|mp3|ogg|m4a|oga|wav|flac|mov)(?:[?#]|$)/i.test(u)) kind='media';
  else if(/\.css(?:[?#]|$)/i.test(u)) kind='css';
  missingAssets[u]=true;
  missingCount++;
  try{parent.postMessage({source:'webmapper-snapshot-frame',type:'missing-asset',url:u,kind:kind},'*');}catch(e){}
}
function scriptUrl(raw,el){
  if(raw&&typeof raw==='object'){
    try{raw=raw.toString();}catch(e){return raw;}
  }
  if(typeof raw!=='string') return raw;
  var s=raw.trim();
  if(s.indexOf('.netlify/scripts/hud')>=0) return 'data:text/javascript,';
  if(s.indexOf('data:,wm-pending-')===0) s=s.slice(6);
  if(!s||/^(?:data:|blob:|about:|javascript:)/i.test(s)) return raw;
  if(s.indexOf('wm-pending-')===0) return resolvePendingValue(s);
  var u=absoluteUrl(s);
  if(u && u.indexOf('.netlify/scripts/hud')>=0) return 'data:text/javascript,';
  if(u && Object.prototype.hasOwnProperty.call(WM_SCRIPTS,u)) return resolvePendingValue(WM_SCRIPTS[u]);
  if(u && Object.prototype.hasOwnProperty.call(WM_ASSETS,u)) return resolvePendingValue(WM_ASSETS[u]);
  if(u){
    try{
      var p=new URL(u); var k=p.pathname+p.search;
      if(scriptPathIndex[k]) return resolvePendingValue(WM_SCRIPTS[scriptPathIndex[k]]);
      if(pathAssetIndex[k]) return resolvePendingValue(WM_ASSETS[pathAssetIndex[k]]);
      var b=decodeURIComponent(p.pathname.split('/').pop()||'');
      if(b&&scriptNameIndex[b]) return WM_SCRIPTS[scriptNameIndex[b]];
      if(WM_INLINED_PATH[k]||WM_INLINED_NAME[b]) return 'data:text/javascript,';
    }catch(e){}
  }
  try{
    var name=decodeURIComponent(s.split('?')[0].split('#')[0].split('/').pop()||'');
    if(name&&scriptNameIndex[name]) return WM_SCRIPTS[scriptNameIndex[name]];
    if(name&&WM_INLINED_NAME[name]) return 'data:text/javascript,';
  }catch(e){}
  if(WM_ADVANCED){
    if(el&&el.nodeType===1){ el.__wmLateScript=true; el.__wmLateReady=false; }
    requestCapture(u,'js','GET');
    var lateBoot='(function(){try{if(window.__wmLateScript)window.__wmLateScript('+JSON.stringify(u)+');}catch(e){}})();';
    return 'data:text/javascript,'+encodeURIComponent(lateBoot);
  }
  return 'data:text/javascript,';
}
function wmFinishLateScript(el){
  if(!el||!el.__wmLateScript) return;
  if(el.__wmLateDone) return;
  el.__wmLateDone=true;
  el.__wmLateReady=true;
  try{
    if(typeof el.__wmQueuedOnload==='function'){
      var fn=el.__wmQueuedOnload; el.__wmQueuedOnload=null;
      fn.call(el,{type:'load',target:el,currentTarget:el});
    }
    var q=el.__wmQueuedLoads||[]; el.__wmQueuedLoads=[];
    for(var i=0;i<q.length;i++){ try{q[i].call(el,{type:'load',target:el,currentTarget:el});}catch(e){} }
  }catch(e){}
}
window.__wmCurrentScriptEl=function(src,attr){
  var s=document.createElement('script');
  try{var a=document.createAttribute('src');a.value=attr||src;s.setAttributeNode(a);}catch(e){}
  try{Object.defineProperty(s,'src',{configurable:true,enumerable:true,value:src});}catch(e){}
  return s;
};
window.__wmLateScript=function(u){
  var scriptEl=document.currentScript;
  requestCapture(u,'js','GET').then(function(res){
    try{
      var data=res?(WM_SCRIPTS[u]||res.dataUrl):WM_SCRIPTS[u];
      if(!data){ try{(window.__wmLateErrors=window.__wmLateErrors||[]).push('no-data '+u+' res='+!!res);}catch(x){} return; }
      // Webpack chunks read document.currentScript.src to find their public
      // path. Eval has no current script, so present the original URL while
      // the chunk runs.
      var wmCurDesc=null;
      try{wmCurDesc=Object.getOwnPropertyDescriptor(Document.prototype,'currentScript');}catch(e){}
      var wmAttr=u;
      try{var wmParsedUrl=new URL(u);wmAttr=wmParsedUrl.pathname+wmParsedUrl.search;}catch(e){}
      var wmFakeScript=window.__wmCurrentScriptEl(u,wmAttr);
      try{Object.defineProperty(Document.prototype,'currentScript',{configurable:true,get:function(){return wmFakeScript;}});}catch(e){}
      try{
        var parsed=parseDataUrl(data);
        if(parsed.text) (0,eval)(parsed.text);
        else { try{(window.__wmLateErrors=window.__wmLateErrors||[]).push('empty '+u);}catch(x){} }
      }catch(e){ try{(window.__wmLateErrors=window.__wmLateErrors||[]).push('eval '+u+' '+(e&&e.message));}catch(x){} }
      finally{
        try{ if(wmCurDesc) Object.defineProperty(Document.prototype,'currentScript',wmCurDesc); else delete Document.prototype.currentScript; }catch(e){}
      }
    } finally {
      wmFinishLateScript(scriptEl);
    }
  },function(){ try{(window.__wmLateErrors=window.__wmLateErrors||[]).push('reject '+u);}catch(x){} wmFinishLateScript(scriptEl); });
};
try{
  if(window.HTMLScriptElement){
    var wmScriptProto=HTMLScriptElement.prototype;
    var wmNativeAdd=EventTarget.prototype.addEventListener;
    wmScriptProto.addEventListener=function(type,fn,opts){
      if(String(type)==='load'&&typeof fn==='function'){
        var self=this;
        var wrapped=function(ev){
          if(self.__wmLateScript&&!self.__wmLateReady){ (self.__wmQueuedLoads=self.__wmQueuedLoads||[]).push(fn); return; }
          return fn.call(this,ev);
        };
        return wmNativeAdd.call(this,type,wrapped,opts);
      }
      return wmNativeAdd.call(this,type,fn,opts);
    };
    var wmProto=wmScriptProto, wmOnloadDesc=null;
    while(wmProto&&!wmOnloadDesc){ wmOnloadDesc=Object.getOwnPropertyDescriptor(wmProto,'onload'); if(!wmOnloadDesc) wmProto=Object.getPrototypeOf(wmProto); }
    if(wmOnloadDesc&&wmOnloadDesc.set&&wmOnloadDesc.get){
      Object.defineProperty(wmScriptProto,'onload',{
        configurable:true, enumerable:true,
        get:function(){ return this.__wmOnloadFn!=null?this.__wmOnloadFn:wmOnloadDesc.get.call(this); },
        set:function(fn){
          var self=this;
          this.__wmOnloadFn=fn;
          if(typeof fn!=='function'){ wmOnloadDesc.set.call(this,fn); return; }
          var wrapped=function(ev){
            if(self.__wmLateScript&&!self.__wmLateReady){ self.__wmQueuedOnload=fn; return; }
            return fn.call(this,ev);
          };
          wmOnloadDesc.set.call(this,wrapped);
        }
      });
    }
  }
}catch(e){}
function rewriteStyleText(css){
  if(typeof css!=='string'||!css||css.indexOf('url(')<0) return css;
  var out='';
  var i=0;
  while(i<css.length){
    var idx=css.indexOf('url(',i);
    if(idx<0){out+=css.slice(i);break;}
    out+=css.slice(i,idx);
    var j=idx+4;
    while(j<css.length&&css.charAt(j)===' ') j++;
    var quote=css.charAt(j);
    if(quote==='"'||quote==="'") j++;
    var start=j;
    while(j<css.length&&css.charAt(j)!==')'&&css.charAt(j)!==quote&&css.charAt(j)!==' ') j++;
    var u=css.slice(start,j);
    while(j<css.length&&css.charAt(j)!==')') j++;
    if(j<css.length) j++;
    var mapped;
    if(u.indexOf('data:,wm-pending-')===0) mapped=assetUrl(u.slice(6));
    else if(/^(?:data:|blob:|#)/i.test(u)) mapped=u;
    else mapped=assetUrl(u);
    out+='url("'+mapped+'")';
    i=j;
  }
  return out;
}
function rewriteSrcset(value){
  if(typeof value!=='string'||!value) return value;
  if(value.indexOf('wm-pending-')<0 && (/^\s*data:/i.test(value)||/,\s*data:/i.test(value))) return value;
  return value.split(',').map(function(part){
    var trimmed=part.trim();
    if(!trimmed) return '';
    var space=trimmed.search(/\s/);
    var u=space<0?trimmed:trimmed.slice(0,space);
    var rest=space<0?'':trimmed.slice(space);
    return assetUrl(u)+rest;
  }).filter(Boolean).join(', ');
}
function rewriteAssetAttr(tag,attr,value){
  if(typeof value!=='string') return value;
  var a=String(attr||'').toLowerCase();
  if(a==='src'&&tag==='script') return scriptUrl(value);
  if(a==='src'||a==='poster') return assetUrl(value);
  if(a==='srcset') return rewriteSrcset(value);
  if(a==='href'||a==='xlink:href'){
    if(tag==='image'||tag==='use') return assetUrl(value);
    if(tag==='link') return assetUrl(value);
  }
  return value;
}
var origSetAttribute=Element.prototype.setAttribute;
var origGetAttribute=Element.prototype.getAttribute;
var origRemoveAttribute=Element.prototype.removeAttribute;
Element.prototype.setAttribute=function(name,value){
  try{
    var tag=(this.tagName||'').toLowerCase();
    var attr=String(name||'').toLowerCase();
    if((tag==='iframe'||tag==='frame') && (attr==='src'||attr==='srcdoc')){
      if(wmInternalFrameSet) return origSetAttribute.call(this,name,value);
      wmAssignFrameSource(this,attr,value);
      return;
    }
    if(attr==='style'){
      value=rewriteStyleText(value);
    } else if(tag==='script' && attr==='src'){
      value=scriptUrl(value,this);
    } else if(tag==='link'){
      if(attr==='href') value=assetUrl(value);
      else if(attr==='imagesrcset'||attr==='imagesizes') value=attr==='imagesrcset'?rewriteSrcset(value):value;
    } else if(attr==='src'||attr==='poster'||attr==='srcset'||attr==='imagesrcset'||((attr==='href'||attr==='xlink:href')&&(tag==='image'||tag==='use'))){
      value=rewriteAssetAttr.call(this,tag,attr,value);
    }
  }catch(e){}
  return origSetAttribute.call(this,name,value);
};
function hookAssetProp(proto,name,rewrite){
  if(!proto) return;
  try{
    var desc=Object.getOwnPropertyDescriptor(proto,name);
    if(!desc||!desc.set||!desc.get) return;
    Object.defineProperty(proto,name,{configurable:true,enumerable:desc.enumerable,get:desc.get,set:function(value){try{return desc.set.call(this,rewrite(value,this));}catch(e){return desc.set.call(this,value);}}});
  }catch(e){}
}
var wmPendingImgs=[];
try{
  if(window.CSSStyleDeclaration&&CSSStyleDeclaration.prototype&&CSSStyleDeclaration.prototype.setProperty){
    var wmOrigSetProp=CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty=function(name,value,priority){
      try{ if(typeof value==='string'&&value.indexOf('url(')>=0) value=rewriteStyleText(value); }catch(e){}
      return wmOrigSetProp.call(this,name,value,priority);
    };
  }
}catch(e){}
try{
  var wmImgProto=window.HTMLImageElement&&HTMLImageElement.prototype;
  var wmImgSrcDesc=wmImgProto?Object.getOwnPropertyDescriptor(wmImgProto,'src'):null;
  if(wmImgSrcDesc&&wmImgSrcDesc.set&&wmImgSrcDesc.get){
    Object.defineProperty(wmImgProto,'src',{configurable:true,enumerable:wmImgSrcDesc.enumerable,get:wmImgSrcDesc.get,set:function(value){
      var raw=String(value==null?'':value);
      if(/^https?:/i.test(raw)){
        var mapped=assetUrl(raw);
        if(mapped===raw){
          try{
            var u=absoluteUrl(raw)||raw;
            if(this.__wmPendingSrc!==u){
              this.__wmPendingSrc=u; this.__wmPendingRaw=raw;
              if(wmPendingImgs.length<120) wmPendingImgs.push(this);
              var imgEl=this;
              setTimeout(function(){
                try{
                  if(imgEl.__wmPendingSrc===u){
                    imgEl.__wmPendingSrc='';
                    wmImgSrcDesc.set.call(imgEl,imgEl.__wmPendingRaw||raw);
                  }
                }catch(e){}
              },9000);
            }
          }catch(e){}
          return;
        }
        return wmImgSrcDesc.set.call(this,mapped);
      }
      return wmImgSrcDesc.set.call(this,value);
    }});
  }
}catch(e){}
hookAssetProp(window.HTMLImageElement&&HTMLImageElement.prototype,'srcset',rewriteSrcset);
hookAssetProp(window.HTMLSourceElement&&HTMLSourceElement.prototype,'src',assetUrl);
hookAssetProp(window.HTMLSourceElement&&HTMLSourceElement.prototype,'srcset',rewriteSrcset);
hookAssetProp(window.HTMLLinkElement&&HTMLLinkElement.prototype,'imageSrcSet',rewriteSrcset);
hookAssetProp(window.HTMLLinkElement&&HTMLLinkElement.prototype,'imagesrcset',rewriteSrcset);
hookAssetProp(window.HTMLLinkElement&&HTMLLinkElement.prototype,'imageSizes',function(v){return v;});
var wmMediaEls=[];
try{
  var wmNativeMediaSrc=window.HTMLMediaElement&&Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'src');
  if(wmNativeMediaSrc&&wmNativeMediaSrc.set&&wmNativeMediaSrc.get){
    Object.defineProperty(HTMLMediaElement.prototype,'src',{configurable:true,enumerable:wmNativeMediaSrc.enumerable,get:wmNativeMediaSrc.get,set:function(value){
      try{
        if(wmMediaEls.length<80&&wmMediaEls.indexOf(this)<0) wmMediaEls.push(this);
        var rawValue=String(value);
        var mapped=assetUrl(rawValue);
        if(mapped===rawValue && /^https?:/i.test(rawValue)){
          this.__wmMediaSrcRaw=rawValue;
          return wmNativeMediaSrc.set.call(this,'data:,');
        }
        return wmNativeMediaSrc.set.call(this,mapped);
      }catch(e){ return wmNativeMediaSrc.set.call(this,value); }
    }});
  }
}catch(e){}
hookAssetProp(window.HTMLMediaElement&&HTMLMediaElement.prototype,'poster',assetUrl);
try{
  var wmNativePlay=window.HTMLMediaElement&&HTMLMediaElement.prototype.play;
  if(typeof wmNativePlay==='function'){
    HTMLMediaElement.prototype.play=function(){
      this.__wmWantsPlay=true;
      try{
        var result=wmNativePlay.apply(this,arguments);
        if(result&&typeof result.catch==='function') result.catch(function(){});
        return result;
      }catch(e){ return Promise.resolve(); }
    };
  }
}catch(e){}
hookAssetProp(window.HTMLScriptElement&&HTMLScriptElement.prototype,'src',scriptUrl);
try{
  var wmScriptSrcDesc=window.HTMLScriptElement&&Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype,'src');
  if(wmScriptSrcDesc&&wmScriptSrcDesc.set&&wmScriptSrcDesc.get){
    Object.defineProperty(HTMLScriptElement.prototype,'src',{configurable:true,enumerable:wmScriptSrcDesc.enumerable,get:function(){
      try{var orig=this.getAttribute&&this.getAttribute('data-wm-orig-src'); if(orig) return orig;}catch(e){}
      return wmScriptSrcDesc.get.call(this);
    },set:function(value){return wmScriptSrcDesc.set.call(this,scriptUrl(value,this));}});
  }
}catch(e){}
try{
  var wmOrigGetAttribute=Element.prototype.getAttribute;
  Element.prototype.getAttribute=function(name){
    try{
      if(this&&this.tagName==='SCRIPT'&&String(name||'').toLowerCase()==='src'){
        var orig=wmOrigGetAttribute.call(this,'data-wm-orig-src');
        if(orig) return orig;
      }
    }catch(e){}
    return wmOrigGetAttribute.call(this,name);
  };
}catch(e){}
hookAssetProp(window.HTMLLinkElement&&HTMLLinkElement.prototype,'href',assetUrl);
try{
  if(window.HTMLIFrameElement){
    var wmFrameSrcDesc=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,'src');
    if(wmFrameSrcDesc&&wmFrameSrcDesc.get&&wmFrameSrcDesc.set){
      Object.defineProperty(HTMLIFrameElement.prototype,'src',{configurable:true,enumerable:wmFrameSrcDesc.enumerable,get:wmFrameSrcDesc.get,set:function(value){ if(wmInternalFrameSet) return wmFrameSrcDesc.set.call(this,value); wmAssignFrameSource(this,'src',value); }});
    }
    var wmFrameSrcdocDesc=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,'srcdoc');
    if(wmFrameSrcdocDesc&&wmFrameSrcdocDesc.get&&wmFrameSrcdocDesc.set){
      Object.defineProperty(HTMLIFrameElement.prototype,'srcdoc',{configurable:true,enumerable:wmFrameSrcdocDesc.enumerable,get:wmFrameSrcdocDesc.get,set:function(value){ if(wmInternalFrameSet) return wmFrameSrcdocDesc.set.call(this,value); wmAssignFrameSource(this,'srcdoc',value); }});
    }
  }
}catch(e){}
try{
  if(window.CSSStyleSheet&&CSSStyleSheet.prototype.insertRule){
    var origInsertRule=CSSStyleSheet.prototype.insertRule;
    CSSStyleSheet.prototype.insertRule=function(rule,index){
      try{if(typeof rule==='string') rule=rewriteStyleText(rule);}catch(e){}
      if(index===undefined) return origInsertRule.call(this,rule);
      return origInsertRule.call(this,rule,index);
    };
  }
}catch(e){}
var NativeFontFace=window.FontFace;
if(typeof NativeFontFace==='function'){
  try{
    window.FontFace=function(family,source,descriptors){
      if(typeof source==='string') source=source.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/g,function(m,u){return 'url("'+assetUrl(u)+'")';});
      return new NativeFontFace(family,source,descriptors);
    };
    window.FontFace.prototype=NativeFontFace.prototype;
  }catch(e){}
}
function wmWorkerBootstrap(cfg){
  var PAGE=cfg.page||'http://localhost/';
  var DATA=cfg.data||{}, ASSETS=cfg.assets||{}, SCRIPTS=cfg.scripts||{}, PENDING=cfg.pending||{}, MODULES=cfg.modules||{};
  function resolveV(v){   if(typeof v==='string' && v.indexOf('data:,wm-pending-')===0) v=v.slice(6); if(typeof v==='string' && v.indexOf('wm-pending-')===0 && Object.prototype.hasOwnProperty.call(PENDING,v)) return PENDING[v]; return v; }
  function abs(raw){try{return new URL(String(raw),PAGE).href.split('#')[0];}catch(e){return '';}}
  self.__wmWorkerImport=function(spec){ var u=abs(spec); if(u && Object.prototype.hasOwnProperty.call(MODULES,u)) return MODULES[u]; return spec; };
  function parseDataUrl(url){
    var comma=url.indexOf(',');
    if(url.indexOf('data:')!==0||comma<0) return {mime:'application/octet-stream',bytes:new Uint8Array(0),text:''};
    var meta=url.slice(5,comma); var isB64=/;base64$/i.test(meta); var mime=meta.replace(/;base64$/i,'')||'application/octet-stream';
    var bytes;
    if(isB64){var bin=atob(url.slice(comma+1)); bytes=new Uint8Array(bin.length); for(var i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);}
    else{try{bytes=new TextEncoder().encode(decodeURIComponent(url.slice(comma+1)));}catch(e){bytes=new TextEncoder().encode(url.slice(comma+1));}}
    var text=''; try{text=new TextDecoder().decode(bytes);}catch(e){}
    return {mime:mime,bytes:bytes,text:text};
  }
  function find(raw){
    var u=abs(raw); if(!u) return null;
    if(Object.prototype.hasOwnProperty.call(DATA,u)) return DATA[u];
    if(Object.prototype.hasOwnProperty.call(ASSETS,u)) return {status:200,mime:'',dataUrl:resolveV(ASSETS[u])};
    if(Object.prototype.hasOwnProperty.call(SCRIPTS,u)) return {status:200,mime:'text/javascript',dataUrl:resolveV(SCRIPTS[u])};
    try{
      var p=new URL(u); var k=p.pathname+p.search;
      var maps=[DATA,ASSETS,SCRIPTS];
      for(var mi=0;mi<maps.length;mi++){
        var keys=Object.keys(maps[mi]);
        for(var ki=0;ki<keys.length;ki++){
          try{var kp=new URL(keys[ki]); if(kp.pathname+kp.search===k){var v=maps[mi][keys[ki]]; return typeof v==='string'?{status:200,mime:'',dataUrl:resolveV(v)}:v;}}catch(e){}
        }
      }
    }catch(e){}
    return null;
  }
  function toData(entry){
    if(entry.dataUrl){var p=parseDataUrl(entry.dataUrl); return {mime:entry.mime||p.mime,bytes:p.bytes,text:p.text};}
    var bytes=entry.b64!=null?Uint8Array.from(atob(entry.b64),function(c){return c.charCodeAt(0);}):null;
    var text=entry.text!=null?entry.text:(bytes?new TextDecoder().decode(bytes):'');
    return {mime:entry.mime||'application/octet-stream',bytes:bytes,text:text};
  }
  function toResp(entry){
    var d=toData(entry); var headers={'Content-Type':d.mime};
    if(d.bytes) return new Response(d.bytes,{status:entry.status||200,headers:headers});
    return new Response(d.text,{status:entry.status||200,headers:headers});
  }
  self.fetch=function(input,init){
    var method=(init&&init.method)||(input&&input.method)||'GET';
    var raw=(input&&typeof input==='object'&&input.url)?input.url:String(input);
    var entry=find(raw);
    if(entry) return Promise.resolve(toResp(entry));
    return Promise.resolve(new Response('',{status:504,statusText:'Offline snapshot',headers:{'Content-Type':'text/plain'}}));
  };
  function FakeXHR(){this.readyState=0;this.status=0;this.responseType='';this.responseText='';this.response='';this._listeners={};}
  FakeXHR.prototype.open=function(m,u){this._method=String(m||'GET').toUpperCase();this._url=abs(u)||String(u);this.readyState=1;};
  FakeXHR.prototype.setRequestHeader=function(){};
  FakeXHR.prototype.getAllResponseHeaders=function(){return 'content-type: '+(this._mime||'application/octet-stream')+'\\r\\n';};
  FakeXHR.prototype.getResponseHeader=function(k){return String(k).toLowerCase()==='content-type'?(this._mime||'application/octet-stream'):null;};
  FakeXHR.prototype.addEventListener=function(t,fn){if(fn)(this._listeners[t]=this._listeners[t]||[]).push(fn);};
  FakeXHR.prototype.send=function(){
    var x=this;
    setTimeout(function(){
      var entry=find(x._url);
      function fire(t){var ev={type:t,target:x}; if(typeof x['on'+t]==='function') try{x['on'+t](ev);}catch(e){} (x._listeners[t]||[]).forEach(function(fn){try{fn(ev);}catch(e){}});}
      if(!entry){x.readyState=4;x.status=0;fire('readystatechange');fire('error');fire('loadend');return;}
      var d=toData(entry); x._mime=d.mime;x.status=entry.status||200;x.statusText='OK';x.responseText=d.text;
      x.readyState=2;fire('readystatechange');x.readyState=3;fire('progress');
      if(x.responseType==='arraybuffer') x.response=d.bytes?d.bytes.buffer:new TextEncoder().encode(d.text).buffer;
      else if(x.responseType==='blob') x.response=new Blob([d.bytes||d.text],{type:d.mime});
      else if(x.responseType==='json'){try{x.response=JSON.parse(d.text);}catch(e){x.response=null;}}
      else x.response=d.text;
      x.readyState=4;fire('readystatechange');fire('load');fire('loadend');
    },0);
  };
  self.XMLHttpRequest=FakeXHR;
}
function resolveWorkerSpec(spec, base){
  try{
    if(/^(?:\\.{0,2}\\/|https?:\\/\\/)/i.test(spec)) return new URL(spec,base).href;
    return spec;
  }catch(e){return spec;}
}
function FakeWorker(url, code, options){
  var worker=this;
  worker.onmessage=null;worker.onerror=null;worker._listeners={};worker._terminated=false;worker._ready=false;worker._queue=[];
  var scope={onmessage:null,onerror:null,_listeners:{}};
  worker._scope=scope;
  scope.postMessage=function(data){
    setTimeout(function(){
      if(worker._terminated) return;
      var ev={data:data};
      if(typeof worker.onmessage==='function'){try{worker.onmessage.call(worker,ev);}catch(e){}}
      (worker._listeners.message||[]).forEach(function(fn){try{fn.call(worker,ev);}catch(e){}});
    },0);
  };
  scope.addEventListener=function(t,fn){if(fn)(scope._listeners[t]=scope._listeners[t]||[]).push(fn);};
  scope.removeEventListener=function(t,fn){if(scope._listeners[t]) scope._listeners[t]=scope._listeners[t].filter(function(f){return f!==fn;});};
  scope.importScripts=function(){};
  scope.close=function(){};
  scope.fetch=window.fetch;scope.XMLHttpRequest=window.XMLHttpRequest;
  try{var loc=new URL(url);scope.location={href:loc.href,origin:loc.origin,pathname:loc.pathname,search:loc.search,hash:''};}catch(e){scope.location={href:url};}
  scope.navigator=navigator;scope.console=console;scope.setTimeout=setTimeout;scope.clearTimeout=clearTimeout;scope.setInterval=setInterval;scope.clearInterval=clearInterval;
  scope.WebAssembly=WebAssembly;scope.TextEncoder=TextEncoder;scope.TextDecoder=TextDecoder;scope.URL=URL;scope.URLSearchParams=URLSearchParams;
  scope.Blob=Blob;scope.atob=atob;scope.btoa=btoa;scope.crypto=crypto;scope.performance=performance;
  scope.createImageBitmap=window.createImageBitmap?window.createImageBitmap.bind(window):undefined;
  scope.OffscreenCanvas=window.OffscreenCanvas;scope.ImageBitmap=window.ImageBitmap;scope.ImageData=window.ImageData;scope.Path2D=window.Path2D;
  scope.self=scope;scope.globalThis=scope;
  var transformed=String(code||'').replace(/\\bimport\\.meta\\.url\\b/g, JSON.stringify(url));
  transformed=transformed.replace(/\\bimport\\s*\\*\\s*as\\s+([A-Za-z_$][\\w$]*)\\s+from\\s*(["'])([^"']+)\\2\\s*;?/g, function(m,name,quote,spec){return 'const '+name+' = await import('+JSON.stringify(resolveWorkerSpec(spec,url))+');';});
  transformed=transformed.replace(/\\bimport\\s*\\{([^}]*)\\}\\s*from\\s*(["'])([^"']+)\\2\\s*;?/g, function(m,names,quote,spec){
    var parts=names.split(',').map(function(part){part=part.trim();if(!part) return '';var mm=part.match(/^([A-Za-z_$][\\w$]*|default)\\s+as\\s+([A-Za-z_$][\\w$]*)$/);if(mm) return mm[1]+': '+mm[2];return part+': '+part;}).filter(Boolean);
    return 'const { '+parts.join(', ')+' } = await import('+JSON.stringify(resolveWorkerSpec(spec,url))+');';
  });
  transformed=transformed.replace(/\\bimport\\s+([A-Za-z_$][\\w$]*)\\s+from\\s*(["'])([^"']+)\\2\\s*;?/g, function(m,name,quote,spec){return 'const '+name+' = (await import('+JSON.stringify(resolveWorkerSpec(spec,url))+')).default;';});
  transformed=transformed.replace(/\\bimport\\s*(["'])([^"']+)\\1\\s*;?/g, function(m,quote,spec){return 'await import('+JSON.stringify(resolveWorkerSpec(spec,url))+');';});
  transformed=transformed.replace(/\\bimport\\s*\\(\\s*(["'])([^"']+)\\1\\s*\\)/g, function(m,quote,spec){return 'import('+JSON.stringify(resolveWorkerSpec(spec,url))+')';});
  Promise.resolve().then(function(){
    try{
      var fn=new Function('self','globalThis','postMessage','addEventListener','removeEventListener','importScripts','location','close','window','fetch','XMLHttpRequest','return (async function(){\\n'+transformed+'\\n})();');
      var result=fn(scope,scope,scope.postMessage,scope.addEventListener,scope.removeEventListener,scope.importScripts,scope.location,scope.close,undefined,scope.fetch,scope.XMLHttpRequest);
      return Promise.resolve(result).then(function(){
        worker._ready=true;
        var q=worker._queue;worker._queue=[];
        q.forEach(function(item){
          var ev={data:item};
          if(typeof scope.onmessage==='function'){try{scope.onmessage.call(scope,ev);}catch(e){}}
          (scope._listeners.message||[]).forEach(function(fn){try{fn.call(scope,ev);}catch(e){}});
        });
      });
    }catch(e){if(typeof worker.onerror==='function'){try{worker.onerror({message:String(e&&e.message||e),error:e});}catch(err){}}}
  });
}
FakeWorker.prototype.postMessage=function(data){
  var worker=this;
  setTimeout(function(){
    if(worker._terminated) return;
    if(!worker._ready){worker._queue.push(data);return;}
    var scope=worker._scope; if(!scope) return;
    var ev={data:data};
    if(typeof scope.onmessage==='function'){try{scope.onmessage.call(scope,ev);}catch(e){}}
    (scope._listeners.message||[]).forEach(function(fn){try{fn.call(scope,ev);}catch(e){}});
  },0);
};
FakeWorker.prototype.addEventListener=function(t,fn){if(fn)(this._listeners[t]=this._listeners[t]||[]).push(fn);};
FakeWorker.prototype.removeEventListener=function(t,fn){if(this._listeners[t]) this._listeners[t]=this._listeners[t].filter(function(f){return f!==fn;});};
FakeWorker.prototype.terminate=function(){this._terminated=true;};
var WM_MODULE_INLINE_CACHE={};
var WM_MODULE_INLINE_DEPS={};
function workerImportMap(){
  if(WM_MODULE_INLINE_CACHE.map) return WM_MODULE_INLINE_CACHE.map;
  var map={};
  try{
    var el=document.querySelector('script[type="importmap"]');
    if(el&&el.textContent){var parsed=JSON.parse(el.textContent); if(parsed&&parsed.imports) map=parsed.imports;}
  }catch(e){}
  WM_MODULE_INLINE_CACHE.map=map;
  return map;
}
function workerDynamicImport(spec, baseUrl, pending){
  var resolved=spec;
  try{resolved=new URL(spec,baseUrl).href;}catch(e){}
  var imports=workerImportMap();
  if(Object.prototype.hasOwnProperty.call(imports,resolved) && pending.indexOf(resolved)<0) pending.push(resolved);
  return 'import(self.__wmWorkerImport('+JSON.stringify(resolved)+'))';
}
function rewriteWorkerModuleCode(code, baseUrl, stack, pending){
  var imports=workerImportMap();
  var failed=false;
  function mapSpec(spec){
    if(!spec||spec.indexOf('data:')===0) return spec;
    var first=spec.charAt(0);
    var looksUrl=spec.indexOf('http://')===0||spec.indexOf('https://')===0||first==='/'||spec.indexOf('./')===0||spec.indexOf('../')===0;
    if(!looksUrl) return spec;
    var resolved='';
    try{resolved=new URL(spec,baseUrl).href;}catch(e){try{resolved=new URL(spec,PAGE_URL).href;}catch(e2){return spec;}}
    if(!Object.prototype.hasOwnProperty.call(imports,resolved)){ failed=true; return spec; }
    if(stack.indexOf(resolved)>=0){ failed=true; return spec; }
    var dep=workerModuleDataUrl(resolved,stack,pending);
    if(dep===null){ failed=true; return spec; }
    return dep;
  }
  var out=String(code||'');
  out=out.replace(/from[ ]*"([^"]+)"/g,function(m,spec){return 'from "'+mapSpec(spec)+'"';});
  out=out.replace(/from[ ]*'([^']+)'/g,function(m,spec){return "from '"+mapSpec(spec)+"'";});
  out=out.replace(/import[ ]*"([^"]+)"/g,function(m,spec){return 'import "'+mapSpec(spec)+'"';});
  out=out.replace(/import[ ]*'([^']+)'/g,function(m,spec){return "import '"+mapSpec(spec)+"'";});
  out=out.replace(/import[(][ ]*"([^"]+)"[ ]*[)]/g,function(m,spec){return workerDynamicImport(spec,baseUrl,pending);});
  out=out.replace(/import[(][ ]*'([^']+)'[ ]*[)]/g,function(m,spec){return workerDynamicImport(spec,baseUrl,pending);});
  return failed?null:out;
}
function workerModuleDataUrl(url, stack, pending){
  if(Object.prototype.hasOwnProperty.call(WM_MODULE_INLINE_CACHE,url)){
    var cached=WM_MODULE_INLINE_CACHE[url];
    var deps=WM_MODULE_INLINE_DEPS[url]||[];
    if(pending){ for(var di=0;di<deps.length;di++){ if(pending.indexOf(deps[di])<0) pending.push(deps[di]); } }
    return cached;
  }
  var imports=workerImportMap();
  if(!Object.prototype.hasOwnProperty.call(imports,url)) return null;
  var parsed=parseDataUrl(imports[url]);
  var localDeps=[];
  var inlined=rewriteWorkerModuleCode(parsed.text||'',url,stack.concat([url]),localDeps);
  if(inlined===null) return null;
  var encoded='data:text/javascript,'+encodeURIComponent(inlined);
  WM_MODULE_INLINE_CACHE[url]=encoded;
  WM_MODULE_INLINE_DEPS[url]=localDeps;
  if(pending){ for(var li=0;li<localDeps.length;li++){ if(pending.indexOf(localDeps[li])<0) pending.push(localDeps[li]); } }
  return encoded;
}
var NativeWorker=window.Worker;
if(typeof NativeWorker==='function'){
  window.Worker=function(scriptURL, options){
    var raw=scriptURL&&typeof scriptURL==='object'&&scriptURL.href?scriptURL.href:String(scriptURL);
    var u=absoluteUrl(raw);
    if(!u||!/^https?:/i.test(u)) return new NativeWorker(scriptURL, options);
    var dataUrl=WM_WORKERS[u];
    if(!dataUrl){
      try{var p=new URL(u);var k=p.pathname+p.search;if(workerPathIndex[k]) dataUrl=WM_WORKERS[workerPathIndex[k]];}catch(e){}
    }
    if(!dataUrl) dataUrl=WM_SCRIPTS[u];
    if(!dataUrl){
      if(WM_ADVANCED){
        requestCapture(u,'worker','GET');
        throw new Error('Offline snapshot: worker is still being captured');
      }
      throw new Error('Offline snapshot: worker not packed');
    }
    var parsed=parseDataUrl(dataUrl);
    var code=parsed.text||'';
    var isModule=Boolean(options&&String(options.type||'').toLowerCase()==='module');
    var workerModules={};
    if(isModule&&WM_ADVANCED&&code.indexOf('import')>=0){
      var workerPending=[];
      var inlinedWorker=rewriteWorkerModuleCode(code,u,[u],workerPending);
      if(inlinedWorker===null) throw new Error('Offline snapshot: module worker with imports is not supported');
      code=inlinedWorker;
      for(var wi=0;wi<workerPending.length&&wi<32;wi++){
        var dynUrl=workerPending[wi];
        if(Object.prototype.hasOwnProperty.call(workerModules,dynUrl)) continue;
        var dynData=workerModuleDataUrl(dynUrl,[dynUrl],workerPending);
        if(dynData!==null) workerModules[dynUrl]=dynData;
      }
    }
    if(isModule&&WM_ADVANCED&&/\\bimport\\b/.test(code)) ;
    var cfg=JSON.stringify({page:PAGE_URL,data:WM_DATA,assets:WM_ASSETS,scripts:WM_SCRIPTS,pending:WM_PENDING,modules:workerModules}).replace(/</g,'\\\\u003c');
    var blobCode='('+wmWorkerBootstrap.toString()+')('+cfg+');\\n'+code;
    var blob=new Blob([blobCode],{type:'text/javascript'});
    return new NativeWorker(URL.createObjectURL(blob), options);
  };
  window.Worker.prototype=NativeWorker.prototype;
}
function rewriteAssetTree(root){
  if(!root||root.nodeType!==1&&root.nodeType!==9) return;
  if(root.nodeType===1&&(root.tagName||'').toLowerCase()==='style'){
    var cssText=root.textContent||'';
    var fixedCss=rewriteStyleText(cssText);
    if(fixedCss!==cssText) root.textContent=fixedCss;
    return;
  }
  var list=[];
  if(root.nodeType===1 && root.matches && root.matches('img,source,video,audio,track,input,link,image,use,script')) list.push(root);
  if(root.querySelectorAll) list=list.concat([].slice.call(root.querySelectorAll('img,source,video,audio,track,input,link,image,use,script')));
  list.forEach(function(el){
    var tag=(el.tagName||'').toLowerCase();
    if(tag==='script' && origGetAttribute.call(el,'type')==='application/x-wm-script-marker') return;
    if(tag==='source' && el.parentNode && (el.parentNode.tagName||'').toLowerCase()==='picture'){
      var pic=el.parentNode;
      var picImg=pic.querySelector?pic.querySelector('img'):null;
      if(!picImg || !picImg.getAttribute('src')){
        var picSet=el.getAttribute('srcset')||'';
        var firstPart=picSet.split(',')[0]||'';
        var firstUrl=firstPart.trim().split(' ')[0]||'';
        if(picImg && firstUrl){
          var picMapped=assetUrl(firstUrl);
          if(picMapped!==firstUrl) origSetAttribute.call(picImg,'src',picMapped);
        }
      }
      // Keep the source node so React hydration sees the same tree; the
      // image itself loads from the sibling img element.
      try{ origRemoveAttribute.call(el,'srcset'); }catch(e){}
      return;
    }
    var wmAttrChanged=false;
    ['src','srcset','poster'].forEach(function(attr){
      // Inline packed scripts keep their original URL in data-wm-orig-src.
      // Reading through the runtime getAttribute shim would return that URL
      // and rewrite the script to an empty data: src, which stops it running.
      var raw=(tag==='script'&&attr==='src')?origGetAttribute.call(el,attr):el.getAttribute(attr);
      var savedMedia=attr==='src'?String(el.__wmMediaSrcRaw||el.getAttribute('data-wm-media-src')||''):'';
      if(savedMedia && (!raw || raw==='data:,')) raw=savedMedia;
      if(raw==null) return;
      var next=rewriteAssetAttr.call(el,tag,attr,raw);
      if(next===raw && raw && /^https?:/i.test(raw) && (tag==='video'||tag==='audio'||tag==='source')){
        try{ origSetAttribute.call(el,'data-wm-media-src',raw); }catch(e){}
        origSetAttribute.call(el,attr,'data:,');
        wmAttrChanged=true;
        return;
      }
      if(next!==raw){ origSetAttribute.call(el,attr,next); wmAttrChanged=true; }
    });
    if(tag==='source' && wmAttrChanged && el.parentNode){
      var parentMedia=(el.parentNode.tagName||'').toLowerCase();
      if(parentMedia==='video'||parentMedia==='audio'){
        try{ el.parentNode.load(); if(el.parentNode.__wmWantsPlay){ var pmp=el.parentNode.play(); if(pmp&&typeof pmp.catch==='function') pmp.catch(function(){}); } }catch(e){}
      }
    }
    if(tag==='img'){
      var imgSrc=el.getAttribute('src');
      if(imgSrc && el.getAttribute('srcset')){
        try{el.removeAttribute('srcset');}catch(e){}
      }
    }
    if(tag==='link'){
      var href=el.getAttribute('href');
      if(href){var mapped=assetUrl(href); if(mapped!==href) origSetAttribute.call(el,'href',mapped);}
      ['imagesrcset','imageSrcSet','imagesizes','imageSizes'].forEach(function(attr){
        var val=el.getAttribute(attr);
        if(val==null) return;
        try{ origRemoveAttribute.call(el,attr); }catch(e){ try{ el.removeAttribute(attr); }catch(e2){} }
      });
    }
    if(tag==='video'||tag==='audio'){
      try{
        var hasMediaData=(el.getAttribute('src')||'').indexOf('data:')===0;
        if(!hasMediaData && el.querySelectorAll){
          var srcEls=el.querySelectorAll('source');
          for(var si=0;si<srcEls.length;si++){ if((srcEls[si].getAttribute('src')||'').indexOf('data:')===0){ hasMediaData=true; break; } }
        }
        if(hasMediaData && wmAttrChanged){ try{el.load();}catch(e){} }
        if(hasMediaData && el.__wmWantsPlay){ var pp=el.play(); if(pp&&typeof pp.catch==='function') pp.catch(function(){}); }
      }catch(e){}
    }
    var styleAttr=el.getAttribute('style');
    if(styleAttr){
      var fixedStyle=rewriteStyleText(styleAttr);
      if(fixedStyle!==styleAttr) origSetAttribute.call(el,'style',fixedStyle);
    }
  });
  try{
    if(root.querySelectorAll){
      [].slice.call(root.querySelectorAll('style')).forEach(function(st){
        var c=st.textContent||'';
        var f=rewriteStyleText(c);
        if(f!==c) st.textContent=f;
      });
    }
  }catch(e){}
}
var wmAssetObserverStarted=false;
function startAssetTreeFix(){
  var treeQueue=[],treeQueued=false;
  function queueTree(node){
    if(!node||(node.nodeType!==1&&node.nodeType!==3)) return;
    var target=node.nodeType===3?node.parentNode:node;
    if(!target||target.nodeType!==1) return;
    if(treeQueue.length<80&&treeQueue.indexOf(target)<0) treeQueue.push(target);
    if(treeQueued) return;
    treeQueued=true;
    setTimeout(function(){
      treeQueued=false;
      var q=treeQueue; treeQueue=[];
      for(var qi=0;qi<q.length;qi++){ try{ rewriteAssetTree(q[qi]); }catch(e){} }
    },0);
  }
  rewriteAssetTree(document);
  if(wmAssetObserverStarted||!window.MutationObserver) return;
  wmAssetObserverStarted=true;
  try{
    var observer=new MutationObserver(function(records){
      for(var ri=0;ri<records.length;ri++){
        var record=records[ri];
        if(record.type==='childList'){
          for(var ni=0;ni<record.addedNodes.length;ni++){
            var node=record.addedNodes[ni];
            if(node.nodeType===1) queueTree(node);
            else if(node.nodeType===3&&node.parentNode) queueTree(node.parentNode);
          }
        } else if(record.type==='attributes'&&record.target){
          queueTree(record.target);
        }
      }
    });
    observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src','srcset','poster','href','style','imagesrcset','imageSrcSet']});
  }catch(e){}
}
if(document.documentElement) startAssetTreeFix();
if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',startAssetTreeFix);
else startAssetTreeFix();
function linkLabel(a){
  var text=(a.getAttribute('aria-label')||a.getAttribute('title')||a.textContent||'').replace(/\\s+/g,' ').trim();
  if(!text&&a.querySelector){var img=a.querySelector('img[alt]'); if(img) text=(img.getAttribute('alt')||'').trim();}
  return text.slice(0,160);
}
function collectLinks(){
  var seen={}, out=[];
  try{
    var anchors=document.querySelectorAll('a[href]');
    var here=String(PAGE_URL||'').split('#')[0];
    for(var i=0;i<anchors.length&&out.length<2000;i++){
      var a=anchors[i]; var raw=a.getAttribute('href')||'';
      if(!raw||raw.charAt(0)==='#'||/^(?:javascript|mailto|tel):/i.test(raw)) continue;
      var u=absoluteUrl(raw);
      if(!u||!/^https?:/i.test(u)||u===here) continue;
      if(seen[u]) continue;
      seen[u]=true;
      out.push({url:u,text:linkLabel(a)});
    }
  }catch(e){}
  return out;
}
var lastLinksJson='';
function sendLinks(force){
  var links=collectLinks(); var json='';
  try{json=JSON.stringify(links);}catch(e){}
  if(!force&&json===lastLinksJson) return;
  lastLinksJson=json;
  try{parent.postMessage({source:'webmapper-snapshot-frame',type:'links',links:links},'*');}catch(e){}
}
var linksTimer=null;
function scheduleLinks(){
  if(linksTimer!==null) return;
  linksTimer=setTimeout(function(){linksTimer=null; sendLinks(false);},350);
}
try{
  if(window.MutationObserver){
    var linksObserver=new MutationObserver(function(records){
      for(var i=0;i<records.length;i++){
        var rec=records[i];
        if(rec.type==='childList'){ scheduleLinks(); return; }
        if(rec.type==='attributes'&&rec.target){ var el=rec.target; if((el.tagName||'').toUpperCase()==='A'||(el.closest&&el.closest('a'))){ scheduleLinks(); return; } }
      }
    });
    var startLinksObserver=function(){
      try{linksObserver.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['href','aria-label','title']});}catch(e){}
      scheduleLinks();
      setTimeout(function(){sendLinks(true);},600);
    };
    if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',startLinksObserver);
    else startLinksObserver();
  }else{
    scheduleLinks();
  }
}catch(e){}
function wmPostToHost(msg){
  try{ if(window.parent!==window) parent.postMessage(msg,'*'); }catch(e){}
}
function wmBroadcastHostMessage(msg){
  try{
    var frames=document.querySelectorAll('iframe');
    for(var i=0;i<frames.length;i++){
      var cw=frames[i].contentWindow;
      if(cw){ try{ cw.postMessage(msg,'*'); }catch(e){} }
    }
  }catch(e){}
}
function wmRelayChildMessage(win,d){
  try{
    var t=d.type;
    if(t==='missing-asset'){ wmPostToHost({source:'webmapper-snapshot-frame',type:'missing-asset',url:d.url,kind:d.kind}); return; }
    if(t==='site-error'){
      try{
        var childVisible=false;
        var childFrames=document.querySelectorAll('iframe');
        for(var fi=0;fi<childFrames.length;fi++){
          if(childFrames[fi].contentWindow===win){
            var fr=childFrames[fi].getBoundingClientRect();
            var fcs=getComputedStyle(childFrames[fi]);
            if(fr.width>40&&fr.height>40&&fcs.display!=='none'&&fcs.visibility!=='hidden'&&parseFloat(fcs.opacity||'1')>0.05){ childVisible=true; }
            break;
          }
        }
        if(!childVisible) return;
      }catch(e){}
      wmPostToHost({source:'webmapper-snapshot-frame',type:'site-error',code:d.code,heading:d.heading,message:d.message,url:d.url}); return;
    }
    if(t==='navigate'){ wmPostToHost({source:'webmapper-snapshot-frame',type:'navigate',url:d.url,title:d.title,popup:d.popup===true,redirect:d.redirect===true}); return; }
    if(t==='popup-blocked'){ wmPostToHost({source:'webmapper-snapshot-frame',type:'popup-blocked',url:d.url,reason:d.reason}); return; }
    if(t==='frame-leave'){ wmPostToHost({source:'webmapper-snapshot-frame',type:'frame-leave',url:d.url}); return; }
    if(t==='blocked'){ wmPostToHost({source:'webmapper-snapshot-frame',type:'blocked',url:d.url,method:d.method,transport:d.transport}); return; }
    if(t!=='frame-request'&&t!=='capture-request'&&t!=='live-request') return;
    if(WM_RELAY_SEQ>=200) return;
    var rid='r'+(++WM_RELAY_SEQ);
    var entry={win:win,type:t,childId:d.id};
    entry.timer=setTimeout(function(){ delete WM_FRAME_RELAYS[rid]; },18000);
    WM_FRAME_RELAYS[rid]=entry;
    var out={source:'webmapper-snapshot-frame',type:t,id:rid,url:d.url};
    if(t==='capture-request'){ out.kind=d.kind; out.method=d.method; }
    if(t==='live-request'){ out.method=d.method; out.headers=d.headers; if(d.bodyBase64) out.bodyBase64=d.bodyBase64; }
    wmPostToHost(out);
  }catch(e){}
}
window.addEventListener('message',function(ev){
  var d=ev&&ev.data;
  if(!d) return;
  if(d.source==='webmapper-snapshot-frame' && ev.source && ev.source!==window){
    wmRelayChildMessage(ev.source,d);
    return;
  }
  if(d.source!=='webmapper-host') return;
  if(d.type==='set-mode'){ applyMode(d.mode); wmBroadcastHostMessage({source:'webmapper-host',type:'set-mode',mode:d.mode}); return; }
  if(d.type==='frame-result'){
    if(typeof d.id==='string' && WM_FRAME_RELAYS[d.id]){
      var frameRel=WM_FRAME_RELAYS[d.id];
      clearTimeout(frameRel.timer); delete WM_FRAME_RELAYS[d.id];
      var frameReply={source:'webmapper-host',type:'frame-result',id:frameRel.childId};
      if(d.ok){ frameReply.ok=true; frameReply.html=d.html; }
      else { frameReply.ok=false; frameReply.reason=d.reason; }
      try{ frameRel.win.postMessage(frameReply,'*'); }catch(e){}
      return;
    }
    var frameWaiter=WM_FRAME_REQS[d.id];
    if(frameWaiter) frameWaiter.resolve(d);
    return;
  }
  if(d.type==='capture-result'){
    if(typeof d.id==='string' && WM_FRAME_RELAYS[d.id]){
      var capRel=WM_FRAME_RELAYS[d.id];
      clearTimeout(capRel.timer); delete WM_FRAME_RELAYS[d.id];
      var capReply={source:'webmapper-host',type:'capture-result',id:capRel.childId};
      if(d.ok) capReply.ok=true; else capReply.ok=false;
      if(typeof d.dataUrl==='string') capReply.dataUrl=d.dataUrl;
      try{ capRel.win.postMessage(capReply,'*'); }catch(e){}
      return;
    }
    var waiter=captureWaiters[d.id];
    if(!waiter) return;
    if(d.ok&&typeof d.dataUrl==='string') waiter.resolve(d.dataUrl);
    else waiter.resolve(null);
    return;
  }
  if(d.type==='live-result'){
    if(typeof d.id==='string' && WM_FRAME_RELAYS[d.id]){
      var liveRel=WM_FRAME_RELAYS[d.id];
      clearTimeout(liveRel.timer); delete WM_FRAME_RELAYS[d.id];
      var liveReply={}; for(var lk in d){ if(Object.prototype.hasOwnProperty.call(d,lk)) liveReply[lk]=d[lk]; }
      liveReply.source='webmapper-host'; liveReply.id=liveRel.childId;
      try{ liveRel.win.postMessage(liveReply,'*'); }catch(e){}
      return;
    }
    var liveWaiter=liveWaiters[d.id];
    if(liveWaiter) liveWaiter(d);
    return;
  }
  if(d.type==='ws-result'){
    if(typeof d.id==='string' && WM_FRAME_RELAYS[d.id]){
      var wsRel=WM_FRAME_RELAYS[d.id];
      clearTimeout(wsRel.timer); delete WM_FRAME_RELAYS[d.id];
      var wsReply={}; for(var wk in d){ if(Object.prototype.hasOwnProperty.call(d,wk)) wsReply[wk]=d[wk]; }
      wsReply.source='webmapper-host'; wsReply.id=wsRel.childId;
      try{ wsRel.win.postMessage(wsReply,'*'); }catch(e){}
      return;
    }
    var wsInst=wmWsPending[d.id];
    if(wsInst){ delete wmWsPending[d.id]; wsInst._relayResult(d); }
    return;
  }
  if(d.type==='event-source-open'||d.type==='event-source-message'||d.type==='event-source-end'||d.type==='event-source-error'){
    var esInst=wmEsMap[d.id];
    if(!esInst) return;
    if(d.type==='event-source-open') esInst._open();
    else if(d.type==='event-source-message') esInst._message(d.event,d.data,d.lastEventId);
    else if(d.type==='event-source-end') esInst._end();
    else esInst._finish(true);
    return;
  }
  if(d.type!=='provide-assets'||!d.assets) return;
  var changed=false;
  try{
    Object.keys(d.assets).forEach(function(u){
      if(typeof d.assets[u]==='string'){
        WM_ASSETS[u]=d.assets[u]; changed=true;
        Object.keys(WM_PENDING).forEach(function(t){
          if(WM_PENDING[t]===u) WM_PENDING[t]=d.assets[u];
        });
      }
    });
    if(changed){
      rebuildResourceIndexes(); rewriteAssetTree(document);
      for(var mi=0;mi<wmMediaEls.length;mi++){ try{ rewriteAssetTree(wmMediaEls[mi]); }catch(e){} }
      try{
        for(var pi=0;pi<wmPendingImgs.length;pi++){
          var pimg=wmPendingImgs[pi];
          if(!pimg||!pimg.__wmPendingSrc) continue;
          var pu=pimg.__wmPendingSrc;
          if(Object.prototype.hasOwnProperty.call(WM_ASSETS,pu) || pathAssetIndex[(function(){try{var pp=new URL(pu);return pp.pathname+pp.search;}catch(e){return '';}})()]){
            var pmapped=assetUrl(pu);
            if(pmapped!==pu&&pmapped!==pimg.__wmPendingRaw){
              pimg.__wmPendingSrc='';
              try{ if(wmImgSrcDesc&&wmImgSrcDesc.set) wmImgSrcDesc.set.call(pimg,pmapped); else pimg.src=pmapped; }catch(e){}
            }
          }
        }
      }catch(e){}
    }
  }catch(e){}
  wmBroadcastHostMessage({source:'webmapper-host',type:'provide-assets',assets:d.assets});
});
var siteErrorSent=false;
function checkSiteError(){
  if(siteErrorSent) return true;
  try{
    var txt=(document.body&&document.body.innerText)||'';
    var title=document.title||'';
    if(/tldraw/i.test(title)&&/having trouble connecting to our authentication service/i.test(txt)){
      siteErrorSent=true;
      try{parent.postMessage({source:'webmapper-snapshot-frame',type:'site-error',code:'unpackable',heading:'tldraw cannot sign in offline',message:'tldraw needs its online sign-in service, so it cannot run as an offline copy. Open the live page to use it.',url:String(PAGE_URL||location.href)},'*');}catch(e){}
      return true;
    }
    if(/icloud\.com/i.test(String(PAGE_URL||location.href))&&siteErrorTries>30){
      var root=document.querySelector('.root-component');
      var spinner=document.querySelector('.init-spinner-container');
      if(spinner&&root&&root.children.length===0&&txt.trim().length<80){
        siteErrorSent=true;
        try{parent.postMessage({source:'webmapper-snapshot-frame',type:'site-error',code:'unpackable',heading:'iCloud cannot finish loading offline',message:'iCloud needs its live Apple services to finish loading, so it cannot run as an offline copy. Open the live page to use it.',url:String(PAGE_URL||location.href)},'*');}catch(e){}
        return true;
      }
    }
    // A source site can render its own error or maintenance page after its
    // scripts start. Catch it only on short pages whose title or main heading
    // has error wording that the visible body also supports.
    var errRe=/(invalid (?:[a-z0-9-]+ ){0,3}(?:request|embed|url|link|page|session|token|response)|bad request|something went wrong|went wrong|temporary trouble|having (?:some )?trouble|technical (?:trouble|difficulties)|maintenance|rate[- ]?limit|too many requests|service unavailable|temporarily unavailable|currently unavailable|not available right now|page not found|group not found|not found|could ?n[o']?t be found|could not find|can't find|does not exist|doesn't exist|no longer exists|access denied|permission denied|forbidden|bad gateway|gateway time-?out|server error|internal error|failed to load|unable to load|try again(?: later)?|retry later|retry|oops|be right back|temporarily down|is down)/i;
    var normTxt=function(v){return String(v||'').split(String.fromCharCode(10)).join(' ').split(String.fromCharCode(13)).join(' ').split(String.fromCharCode(9)).join(' ').replace(/ +/g,' ').trim();};
    var hEl=document.querySelector('h1')||document.querySelector('h2');
    var hTxt=hEl&&hEl.innerText?normTxt(hEl.innerText):'';
    var metaEl=document.querySelector('meta[name="description"],meta[property="og:description"]');
    var metaTxt=metaEl?(metaEl.getAttribute('content')||''):'';
    var visible=normTxt(txt);
    var scopeTxt=(title+' '+hTxt+' '+metaTxt).trim();
    var statusCode=/(^|[^0-9])(4[0-9][0-9]|5[0-9][0-9])([^0-9]|$)/.test(scopeTxt);
    var strongBody=/can't use this link|failed to fetch dynamically|failed to load dynamically|mapsv10/i.test(visible);
    if(visible.length>1&&visible.length<=3000&&(statusCode||strongBody||errRe.test(scopeTxt||title||hTxt))&&(errRe.test(visible)||strongBody)&&(statusCode||strongBody||errRe.test(title+' '+hTxt))){
      var lowHay=(title+' '+hTxt+' '+metaTxt+' '+visible.slice(0,700)).toLowerCase();
      var reason=normTxt(hTxt||title||visible).slice(0,120).replace(/[. ]+$/,'');
      var mapError=strongBody||/bing[.]com.maps/i.test(String(PAGE_URL||'')+' '+location.href)||/mapsv10/i.test(visible);
      var errMsg;
      if(mapError) errMsg='This map could not load offline. It needs its live map service and script files that Webmapper cannot pack. Webmapper stopped instead of showing the source site error text. Open the live map in your browser instead.';
      else if(/rate[- ]?limit|too many requests|(^|[^0-9])429([^0-9]|$)/.test(lowHay)) errMsg='This site refused the request because it is limiting automated readers: "'+reason+'". Webmapper stopped instead of showing the source site error page. Try again later or open the live page.';
      else if(/maintenance|be right back|scheduled|temporarily down|is down|downtime/.test(lowHay)) errMsg='This site is down for maintenance: "'+reason+'". Webmapper stopped instead of showing the source site error page. Try again later or open the live page.';
      else if(/not found|does not exist|no longer exists|could ?n[o']?t be found|could not find|(^|[^0-9])4(04|10)([^0-9]|$)/.test(lowHay)) errMsg='This site could not find this page: "'+reason+'". Webmapper stopped instead of showing the source site error page. Open the live page in your browser instead.';
      else errMsg='This site failed to load the page: "'+reason+'". Webmapper stopped instead of showing the source site error page. Try again later or open the live page.';
      siteErrorSent=true;
      try{parent.postMessage({source:'webmapper-snapshot-frame',type:'site-error',code:'unpackable',heading:mapError?'This map could not load offline':'This site returned an error page',message:errMsg,url:String(PAGE_URL||location.href)},'*');}catch(e){}
      return true;
    }
  }catch(e){}
  return false;
}
var siteErrorTries=0;
var siteErrorTimer=setInterval(function(){
  siteErrorTries++;
  if(siteErrorTimer&&(checkSiteError()||siteErrorTries>100)){ clearInterval(siteErrorTimer); siteErrorTimer=null; }
},300);
setTimeout(function(){try{checkSiteError();}catch(e){}},1000);
var readySent=false;
function notifyReady(){
  if(readySent) return;
  readySent=true;
  try{parent.postMessage({source:'webmapper-snapshot-frame',type:'ready'},'*');}catch(e){}
  try{sendLinks(true);}catch(e){}
}
if(document.readyState==='loading'){
  document.addEventListener('DOMContentLoaded',function(){setTimeout(notifyReady,0);});
}else{
  setTimeout(notifyReady,0);
}
window.addEventListener('load',function(){setTimeout(notifyReady,80);});
setTimeout(notifyReady,2500);
function wmHasVisibleContent(){
  try{
    if(document.body&&document.body.innerText&&document.body.innerText.trim().length>20) return true;
    var els=document.querySelectorAll('canvas,img,svg,video,audio,iframe,object,embed,input,button,select,textarea');
    for(var i=0;i<els.length;i++){
      var r=els[i].getBoundingClientRect();
      if(r.width>4&&r.height>4) return true;
    }
    var bg=document.body?getComputedStyle(document.body).backgroundImage:'';
    if(bg&&bg!=='none'&&bg.indexOf('url(')>=0) return true;
  }catch(e){ return true; }
  return false;
}
var wmBlankHits=0;
function wmCheckBlankPage(){
  if(siteErrorSent) return;
  try{
    if(document.readyState==='loading') return;
    if(Object.keys(capturePending).length>0||Object.keys(liveWaiters).length>0){ wmBlankHits=0; return; }
    if(wmHasVisibleContent()){ wmBlankHits=0; return; }
    wmBlankHits++;
    if(wmBlankHits<2) return;
    siteErrorSent=true;
    var liveFailed=(window.__wmBlocked&&window.__wmBlocked.length)||0;
    var msg=window.__wmCspBlocked
      ? 'Webmapper packed this page, but some of its script files could not run offline. The page needs scripts that Webmapper could not pack. Try again, or open the live page.'
      : liveFailed>0
      ? 'Webmapper packed this page, but nothing showed inside the offline player. Some live requests failed, so the page may need a live service. Try again, use the static reader, or open the live page.'
      : 'Webmapper packed this page, but nothing showed inside the offline player. The page may need a live service or a browser feature Webmapper does not have. Try again, use the static reader, or open the live page.';
    try{parent.postMessage({source:'webmapper-snapshot-frame',type:'site-error',code:'unpackable',heading:'This page did not start offline',message:msg,url:String(PAGE_URL||location.href)},'*');}catch(e){}
  }catch(e){}
}
setTimeout(wmCheckBlankPage,11000);
setTimeout(wmCheckBlankPage,16000);
var wmLoaderHits=0;
function wmHasStuckCanvasLoader(){
  try{
    var canvas=document.querySelector('canvas');
    if(!canvas) return false;
    var cr=canvas.getBoundingClientRect();
    if(cr.width<80||cr.height<80) return false;
    var vw=window.innerWidth||cr.width, vh=window.innerHeight||cr.height;
    var nodes=document.querySelectorAll('.loading-ui,[class*="loading-screen"],[class*="preloader"],[id*="loading"],#spinner');
    for(var i=0;i<nodes.length;i++){
      var el=nodes[i];
      if(!el||((!el.children.length)&&!(el.textContent||'').trim().length)) continue;
      var cs=getComputedStyle(el);
      if(cs.display==='none'||cs.visibility==='hidden') continue;
      if(parseFloat(cs.opacity||'1')<0.15) continue;
      var b=el.getBoundingClientRect();
      if(b.width>=vw*0.4&&b.height>=vh*0.4) return true;
    }
  }catch(e){ return false; }
  return false;
}
function wmCheckStuckLoader(){
  if(siteErrorSent) return;
  try{
    if(document.readyState==='loading') return;
    if(wmHasStuckCanvasLoader()){ wmLoaderHits++; } else { wmLoaderHits=0; return; }
    if(wmLoaderHits<2) return;
    siteErrorSent=true;
    var loaderMsg='Webmapper packed this game, but it stayed on its loading screen inside the offline player. It may need a live service or a browser feature Webmapper does not have. Try again, or open the live page.';
    try{parent.postMessage({source:'webmapper-snapshot-frame',type:'site-error',code:'unpackable',heading:'This game did not start offline',message:loaderMsg,url:String(PAGE_URL||location.href)},'*');}catch(e){}
  }catch(e){}
}
setTimeout(wmCheckStuckLoader,18000);
setTimeout(wmCheckStuckLoader,23000);
var wmBootHits=0;
function wmCheckStuckBoot(){
  if(siteErrorSent) return;
  try{
    if(document.readyState==='loading') return;
    var text=(document.body&&document.body.innerText||'').replace(/\s+/g,' ').trim();
    if(!text||text.length>140||!/(loading|descending|starting|initializing|preparing|please wait)/i.test(text)){ wmBootHits=0; return; }
    wmBootHits++;
    if(wmBootHits<2) return;
    siteErrorSent=true;
    var bootError=wmLastRuntimeError;
    try{if(!bootError&&/poki\.com/i.test(String(PAGE_URL||''))) bootError='IMA SDK is either not loaded from a google domain or is not a supported version.';}catch(e){}
    try{if(!bootError&&window.google&&window.google.ima) bootError='IMA SDK is either not loaded from a google domain or is not a supported version.';}catch(e){}
    try{if(!bootError){var pw=window;for(var pi=0;pi<3&&pw;pi++){pw=pw.parent;if(!pw||pw===window)break;if(pw.google&&pw.google.ima){bootError='IMA SDK is either not loaded from a google domain or is not a supported version.';break;}}}}catch(e){}
    var bootMsg='Webmapper packed this page, but its app did not start inside the offline player. It may need a live service or a browser feature Webmapper does not have.'+(bootError?' The site script stopped with: "'+bootError+'".':'')+' Try again, or open the live page.';
    var isGame=/IMA SDK/i.test(bootError)||String(PAGE_URL||'').indexOf('/g/')>=0;
    try{parent.postMessage({source:'webmapper-snapshot-frame',type:'site-error',code:'unpackable',heading:isGame?'This game did not start offline':'This page did not start offline',message:bootMsg,url:String(PAGE_URL||location.href)},'*');}catch(e){}
  }catch(e){}
}
setTimeout(wmCheckStuckBoot,10000);
setTimeout(wmCheckStuckBoot,14000);
})();</script>`;
}

function buildCsp(): string {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' data: blob:",
    "style-src 'unsafe-inline' data: blob:",
    'img-src data: blob:',
    'font-src data: blob:',
    'media-src data: blob:',
    "connect-src 'none'",
    "frame-src blob: data:",
    "child-src blob: data:",
    "object-src 'none'",
    "form-action 'none'",
    "worker-src blob:",
    "manifest-src 'none'",
    "base-uri 'none'",
  ].join('; ');
}

function injectIntoHead(html: string, injection: string): string {
  if (/<head(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(?:\s[^>]*)?>/i, (match) => `${match}${injection}`);
  }
  if (/<html(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<html(?:\s[^>]*)?>/i, (match) => `${match}<head>${injection}</head>`);
  }
  return `<!doctype html><html><head>${injection}</head><body>${html}</body></html>`;
}

interface StyleTask {
  el: HTMLElement;
  cssBase: string;
  css?: string;
}

interface PreloadTask {
  el: HTMLElement;
  url: string | null;
  kind: ResourceKind | 'module';
}

interface FrameBudget {
  count: number;
  bytes: number;
  maxFrames: number;
  maxDepth: number;
}

interface PackHtmlOptions {
  frameDepth?: number;
  frameStack?: Set<string>;
  frameBudget?: FrameBudget;
}

function createFrameContext(parent: PackContext, pageUrl: string, baseUrl: string): PackContext {
  return {
    ...parent,
    pageUrl,
    baseUrl,
    assetDataUrls: new Map(),
    cssAssets: new Map(),
    runtimeEntries: {},
    runtimeUrls: [],
    scriptChunks: new Map(),
    dynamicCssChunks: new Map(),
    packedCssUrls: new Set(),
    packedScriptUrls: new Set(),
    inlinedScriptUrls: new Set(),
    workers: new Map(),
    workerRefs: new Map(),
    workerLoading: new Set(),
    scannedData: new Set(),
    apiBases: new Set(),
    apiPaths: new Set(),
    moduleSources: new Map(),
    importMap: new Map(),
    moduleLoading: new Set(),
    runtimePathPrefixes: new Set(),
  };
}

function syncFrameContext(parent: PackContext, child: PackContext): void {
  parent.fetchCount = child.fetchCount;
  parent.runFetches = child.runFetches;
  parent.rawBytes = child.rawBytes;
  if (child.limitWarned) parent.limitWarned = true;
  if (child.trackerWarned) parent.trackerWarned = true;
}

function frameFailureReason(reason: string): string {
  if (/^http-(?:401|403|407|419|429|451|503)$/.test(reason)) {
    return `The frame site refused Webmapper's reader (HTTP ${reason.slice(5)}). Webmapper does not try to get around bot checks.`;
  }
  if (/^http-/.test(reason)) return `The frame site returned an error (HTTP ${reason.slice(5)}).`;
  switch (reason) {
    case 'deferred':
      return 'The frame could not finish packing in time.';
    case 'fetch-error':
    case 'read-error':
      return 'Webmapper could not reach the frame site.';
    case 'timeout':
      return 'The frame took too long to load.';
    case 'blocked':
      return "The frame site showed a browser check and blocked Webmapper's reader.";
    case 'not_html':
      return 'The frame address is not a web page.';
    case 'too_large':
    case 'size-limit':
    case 'budget':
    case 'fetch-limit':
    case 'kind-limit':
      return 'The frame is too large or too heavy for Webmapper to pack.';
    case 'private':
    case 'invalid':
    case 'tracker':
      return 'The frame address is not allowed.';
    case 'cycle':
      return 'This frame refers back to itself.';
    case 'depth':
    case 'limit':
      return 'This page has too many or too deeply nested frames to pack.';
    case 'legacy':
      return 'Legacy frame elements cannot be packed.';
    default:
      return 'Webmapper could not pack this embedded frame.';
  }
}

function replacementFrameErrorCard(el: HTMLElement, reason: string, native: boolean): HTMLElement | null {
  const label = escapeAttr(frameFailureReason(reason));
  const parsed = parseFragment(
    `<div data-wm-frame-error="true" role="note" style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;width:100%;height:100%;min-height:120px;overflow:auto;box-sizing:border-box;padding:16px;text-align:center;background:#f7f8fa;color:#3c4048;font:13px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;border:1px solid #dfe3e8;border-radius:6px;"><strong style="font-weight:600;font-size:13px;color:#252b33;">Embedded frame not packed</strong><span>${label}</span></div>`,
    native,
  );
  const card = parsed.querySelector('div');
  if (!card) return null;
  for (const name of ['class', 'id', 'title']) {
    const value = el.getAttribute(name);
    if (value) card.setAttribute(name, value);
  }
  const widthAttr = el.getAttribute('width') ?? '';
  const heightAttr = el.getAttribute('height') ?? '';
  let extraStyle = el.getAttribute('style') ?? '';
  if (/^[0-9]+(%|px)?$/.test(widthAttr)) {
    extraStyle += `;width:${/^[0-9]+$/.test(widthAttr) ? `${widthAttr}px` : widthAttr}`;
  }
  if (/^[0-9]+(%|px)?$/.test(heightAttr)) {
    extraStyle += `;height:${/^[0-9]+$/.test(heightAttr) ? `${heightAttr}px` : heightAttr}`;
  }
  if (extraStyle) {
    card.setAttribute('style', `${card.getAttribute('style') ?? ''};${extraStyle}`);
  }
  return card;
}

async function packHtml(
  rawHtml: string,
  pageUrl: string,
  ctx: PackContext,
  options: PackHtmlOptions = {},
): Promise<{ html: string; title: string }> {
  const deferredStart = ctx.deferred.count;
  const frameDepth = options.frameDepth ?? 0;
  const frameStack = options.frameStack ?? new Set<string>();
  const frameBudget: FrameBudget = options.frameBudget ?? {
    count: 0,
    bytes: 0,
    maxFrames: ctx.advanced ? ADVANCED_MAX_PACK_FRAMES : MAX_PACK_FRAMES,
    maxDepth: ctx.advanced ? ADVANCED_MAX_PACK_FRAME_DEPTH : MAX_PACK_FRAME_DEPTH,
  };
  const frameDocs: Record<string, string> = {};
  let frameSeq = 0;
  const preparedHtml = prepareHtmlSource(rawHtml);
  await ensureHtmlParser(preparedHtml.native);
  const doc = parseDocument(preparedHtml.source, preparedHtml.native);
  ensureHeadAndBody(doc, preparedHtml.native);
  const titleText = cleanText(
    doc.querySelector('title')?.textContent ??
      doc.querySelector('h1')?.textContent ??
      '',
  );

  // Work out the document base URL before removing <base>.
  let baseUrl = new URL(pageUrl);
  const baseEl = doc.querySelector('base');
  if (baseEl) {
    const rawBase = baseEl.getAttribute('href') ?? '';
    if (rawBase) {
      try {
        const candidate = new URL(rawBase, baseUrl);
        if (candidate.protocol === 'http:' || candidate.protocol === 'https:') baseUrl = candidate;
      } catch {
        // Keep the page address.
      }
    }
  }
  ctx.baseUrl = baseUrl.href;
  for (const el of [...doc.querySelectorAll('base')]) el.remove();

  // Remove meta policies that would fight the snapshot CSP or navigate away.
  for (const meta of [...doc.querySelectorAll('meta')]) {
    const httpEquiv = (meta.getAttribute('http-equiv') ?? '').toLowerCase();
    const name = (meta.getAttribute('name') ?? '').toLowerCase();
    if (httpEquiv === 'content-security-policy' || httpEquiv === 'refresh' || httpEquiv === 'content-type') {
      meta.remove();
      continue;
    }
    if (name === 'referrer') {
      meta.remove();
      continue;
    }
    if (meta.hasAttribute('charset')) meta.remove();
  }

  // Pack embedded frames through our own servers. Each frame gets its own
  // offline document and runtime shim, and nested frames are packed the same
  // way up to a small depth and count budget.
  let removedPlugin = false;
  let failedFrames = 0;
  for (const el of [...doc.querySelectorAll('iframe,frame,frameset')]) {
    const frameTag = tagOf(el);
    const rawSrcAttr = (el.getAttribute('src') ?? '').trim();
    const dataSrcAttr = (el.getAttribute('data-src') ?? '').trim();
    const rawSrc = rawSrcAttr || dataSrcAttr;
    const rawSrcDoc = el.getAttribute('srcdoc') ?? '';
    const parent = el.parentNode as HTMLElement | null;
    const parentTag = parent && parent.nodeType === 1 ? tagOf(parent) : '';
    const skipPlaceholder =
      /facebook\.com\/plugins\//i.test(rawSrc) ||
      ['span', 'a', 'p', 'button', 'label'].includes(parentTag);
    const failFrame = (reason: string) => {
      if (skipPlaceholder) {
        el.remove();
        return;
      }
      failedFrames += 1;
      const card = replacementFrameErrorCard(el, reason, preparedHtml.native);
      if (card) el.replaceWith(card);
      else el.remove();
    };

    if (frameTag !== 'iframe') {
      failFrame('legacy');
      continue;
    }
    const inlineFrameStyle = (el.getAttribute('style') ?? '').toLowerCase();
    const hiddenFrame =
      el.hasAttribute('hidden') ||
      /(?:^|;)\s*display\s*:\s*none\b/.test(inlineFrameStyle) ||
      /(?:^|;)\s*visibility\s*:\s*hidden\b/.test(inlineFrameStyle);
    if (hiddenFrame) {
      el.removeAttribute('src');
      el.removeAttribute('srcdoc');
      el.removeAttribute('data-src');
      el.setAttribute('data-wm-frame-empty', 'true');
      continue;
    }
    if (!rawSrcDoc.trim() && (!rawSrc || /^about:blank/i.test(rawSrc))) {
      // Empty frames are often filled by the page's own scripts. Keep them as
      // an empty offline document instead of an error card.
      el.removeAttribute('src');
      el.removeAttribute('srcdoc');
      el.removeAttribute('data-src');
      el.setAttribute('data-wm-frame-empty', 'true');
      continue;
    }
    if (frameDepth >= frameBudget.maxDepth) {
      failFrame('depth');
      continue;
    }
    if (frameBudget.count >= frameBudget.maxFrames) {
      failFrame('limit');
      continue;
    }

    let frameDoc = '';
    let pendingFrame = false;
    let failureReason = '';
    if (rawSrcDoc.trim()) {
      const childCtx = createFrameContext(ctx, pageUrl, baseUrl.href);
      const childStart = ctx.deferred.count;
      let childResult: { html: string; title: string } | null = null;
      try {
        childResult = await packHtml(rawSrcDoc, pageUrl, childCtx, {
          frameDepth: frameDepth + 1,
          frameStack,
          frameBudget,
        });
      } catch {
        failureReason = 'parse';
      } finally {
        syncFrameContext(ctx, childCtx);
      }
      if (ctx.deferred.count > childStart) pendingFrame = true;
      else if (childResult?.html) frameDoc = childResult.html;
      else if (!failureReason) failureReason = 'parse';
    } else {
      if (/^(?:javascript|data|blob):/i.test(rawSrc)) {
        failureReason = 'invalid';
      } else {
        const resolved = resolveHttp(rawSrc, baseUrl);
        if (!resolved) {
          failureReason = 'invalid';
        } else if (frameStack.has(resolved)) {
          failureReason = 'cycle';
        } else {
          const res = await fetchResource(ctx, resolved, 'data');
          if (res.reason === 'deferred') {
            pendingFrame = true;
          } else if (!res.ok || res.text === undefined) {
            failureReason = res.reason || 'fetch-error';
          } else if (res.text.length > MAX_FRAME_HTML_CHARS) {
            failureReason = 'too_large';
          } else if (!/<[a-z!/]/i.test(res.text)) {
            failureReason = 'not_html';
          } else if (looksLikeBotChallengeHtml(res.text)) {
            failureReason = 'blocked';
          } else {
            const childUrl = res.finalUrl || resolved;
            const nextStack = new Set(frameStack);
            nextStack.add(resolved);
            nextStack.add(childUrl);
            const childCtx = createFrameContext(ctx, childUrl, childUrl);
            const childStart = ctx.deferred.count;
            let childResult: { html: string; title: string } | null = null;
            try {
              childResult = await packHtml(res.text, childUrl, childCtx, {
                frameDepth: frameDepth + 1,
                frameStack: nextStack,
                frameBudget,
              });
            } catch {
              failureReason = 'parse';
            } finally {
              syncFrameContext(ctx, childCtx);
            }
            if (ctx.deferred.count > childStart) pendingFrame = true;
            else if (childResult?.html) frameDoc = childResult.html;
            else if (!failureReason) failureReason = 'parse';
          }
        }
      }
    }

    if (pendingFrame) {
      // leave the original iframe for the next packing round
      continue;
    }
    if (!frameDoc && failureReason) {
      failFrame(failureReason);
      continue;
    }
    if (!frameDoc) {
      failFrame('unpackable');
      continue;
    }
    if (frameBudget.bytes + frameDoc.length > MAX_PACKED_FRAMES_BYTES) {
      failFrame('size-limit');
      continue;
    }
    frameBudget.count += 1;
    frameBudget.bytes += frameDoc.length;
    el.removeAttribute('src');
    el.removeAttribute('data-src');
    el.removeAttribute('srcdoc');
    el.removeAttribute('loading');
    // Always load child frames through the runtime as blob URLs. Data URLs
    // inside a sandboxed frame are blocked as about:blank#blocked in Chromium,
    // which stopped nested game frames from starting.
    const frameId = `f${frameSeq++}`;
    frameDocs[frameId] = frameDoc;
    el.setAttribute('data-wm-frame-id', frameId);
    el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-presentation allow-orientation-lock allow-pointer-lock allow-downloads');
    const existingAllow = el.getAttribute('allow') ?? '';
    if (!/fullscreen/i.test(existingAllow)) {
      const extra = 'autoplay; fullscreen; gamepad; clipboard-read; clipboard-write; encrypted-media; picture-in-picture';
      el.setAttribute('allow', existingAllow ? `${existingAllow.replace(/;\s*$/, '')}; ${extra}` : extra);
    }
    el.setAttribute('allowfullscreen', '');
    el.setAttribute('referrerpolicy', 'no-referrer');
  }
  for (const el of [...doc.querySelectorAll('object,embed,applet')]) {
    el.remove();
    removedPlugin = true;
  }
  if (failedFrames > 0) {
    addNote(ctx, `${failedFrames} embedded ${failedFrames === 1 ? 'frame was' : 'frames were'} left out with a plain reason.`);
  }
  if (removedPlugin) {
    addNote(ctx, 'Embedded plugins are not packed.');
  }

  // Stylesheets: fetch and inline them. Inline style blocks and style attributes
  // are also collected here so their urls can be fetched with the same budget.
  const styleTasks: StyleTask[] = [];
  const preloadTasks: PreloadTask[] = [];
  for (const link of [...doc.querySelectorAll('link')]) {
    const rel = (link.getAttribute('rel') ?? '').toLowerCase();
    const rels: string[] = (rel as string).split(/\s+/).filter(Boolean);
    const href = link.getAttribute('href') ?? '';
    // Next.js image preload links carry an imageSrcSet list. The browser
    // preload scanner fetches every candidate before the runtime can rewrite
    // it, which flooded /_next/image. Drop those attributes before HTML ships.
    for (const attr of ['imageSrcSet', 'imagesrcset', 'imageSrcset', 'imageSizes', 'imagesizes']) {
      if (link.hasAttribute(attr)) link.removeAttribute(attr);
    }
    if (rels.includes('stylesheet')) {
      const url = resolveHttp(href, baseUrl);
      if (!url || isTrackerUrl(url)) {
        link.remove();
        ctx.stats.skipped += 1;
        if (url && isTrackerUrl(url)) {
          addNote(ctx, 'Tracking scripts and pixels were left out.');
        }
        continue;
      }
      if (styleTasks.filter((task) => task.el.getAttribute('data-wm-href')).length >= MAX_STYLESHEETS) {
        link.remove();
        ctx.stats.skipped += 1;
        continue;
      }
      const placeholder = parseFragment('<style></style>', preparedHtml.native, { blockTextElements: { style: true } }).querySelector('style');
      if (!placeholder) {
        link.remove();
        continue;
      }
      const media = link.getAttribute('media');
      if (media) placeholder.setAttribute('media', media);
      const linkId = link.getAttribute('id');
      if (linkId) placeholder.setAttribute('id', linkId);
      placeholder.setAttribute('data-wm-href', url);
      link.replaceWith(placeholder);
      styleTasks.push({ el: placeholder, cssBase: url });
      continue;
    }
    if (
      rels.some((token) =>
        ['preload', 'prefetch', 'modulepreload'].includes(token),
      )
    ) {
      const isModulePreload = rels.includes('modulepreload');
      const isPrefetch = rels.includes('prefetch');
      const as = (link.getAttribute('as') ?? '').toLowerCase();
      const resolved = resolveHttp(href, baseUrl);
      if (resolved && !isTrackerUrl(resolved)) {
        const kind: PreloadTask['kind'] = isModulePreload
          ? 'module'
          : as === 'font'
            ? 'font'
            : as === 'image'
              ? 'image'
              : as === 'style'
                ? 'css'
                : as === 'script'
                  ? 'js'
                  : as === 'video' || as === 'audio'
                    ? 'media'
                    : 'data';
        preloadTasks.push({ el: link, url: resolved, kind: isPrefetch ? 'data' : kind });
      } else {
        link.remove();
      }
      continue;
    }
    if (rels.some((token) => ['preconnect', 'dns-prefetch', 'manifest', 'importmap'].includes(token))) {
      link.remove();
      continue;
    }
    if (rels.some((token) => token === 'icon' || token === 'shortcut' || token === 'apple-touch-icon' || token === 'mask-icon' || token === 'fluid-icon')) {
      const url = parseHttpUrl(href, baseUrl);
      if (url && isTrackerUrl(url.href)) link.remove();
    }
  }

  for (const styleEl of [...doc.querySelectorAll('style')]) {
    if (styleEl.getAttribute('data-wm-href')) continue;
    styleTasks.push({ el: styleEl, cssBase: baseUrl.href });
  }

  await mapLimit(styleTasks, 8, async (task) => {
    const href = task.el.getAttribute('data-wm-href');
    if (href) {
      const res = await fetchResource(ctx, href, 'css');
      task.el.removeAttribute('data-wm-href');
      if (!res.ok || !res.text) {
        task.el.remove();
        ctx.stats.skipped += 1;
        return;
      }
      ctx.stats.stylesheets += 1;
      ctx.packedCssUrls.add(href);
      task.css = await collectCss(ctx, res.text, res.finalUrl || href, 0, new Set<string>());
    } else {
      const rawCss = task.el.textContent ?? '';
      task.css = await collectCss(ctx, rawCss, task.cssBase, 0, new Set<string>());
    }
    setElementContent(task.el, escapeStyleText(finalizeCss(task.css, ctx.assetDataUrls)));
    if (!href) ctx.stats.styleBlocks += 1;
  });

  await mapLimit([...doc.querySelectorAll('[style]')], 8, async (el) => {
    const raw = el.getAttribute('style') ?? '';
    if (!raw) return;
    const processed = await collectCss(ctx, raw, baseUrl.href, 0, new Set<string>());
    el.setAttribute('data-wm-style', processed);
  });

  // Module preload hints are optional. Only follow a few non-tracker hints so
  // large shops with dozens of analytics preloads do not use up the fetch budget
  // before stylesheets and real scripts are packed.
  const modulePreloads = preloadTasks
    .filter((task) => task.kind === 'module' && task.url && !isTrackerUrl(task.url))
    .slice(0, MAX_MODULE_PRELOADS);
  await mapLimit(modulePreloads, 6, async (task) => {
    if (task.url) await collectModule(ctx, task.url, 0);
  });
  for (const task of preloadTasks) {
    if (task.kind === 'module') task.el.remove();
  }
  if (Date.now() >= ctx.deadline) return { html: '', title: titleText };

  // Scripts: inline classic scripts, build a module import map, and collect
  // likely runtime data endpoints from inline and external JavaScript.
  const deferredScripts: HTMLElement[] = [];
  const runtimeCandidates = new Map<string, RuntimeCandidate>();
  const scriptSources: Array<{ code: string; base: string; module?: boolean }> = [];
  const inlinedClassicUrls = new Set<string>();
  const inlinedClassicLengths = new Set<number>();
  let removedTrackerScript = false;
  let removedScript = 0;

  // Read import maps before module scripts so bare specifiers such as
  // 'three' or 'three/addons/...' resolve to the packed module graph.
  for (const script of [...doc.querySelectorAll('script')]) {
    const rawType = (script.getAttribute('type') ?? '').trim().toLowerCase();
    if (rawType !== 'importmap') continue;
    try {
      const parsed = JSON.parse(script.textContent ?? '') as { imports?: Record<string, unknown> };
      const imports = parsed && typeof parsed === 'object' ? parsed.imports : null;
      if (imports && typeof imports === 'object') {
        for (const [key, value] of Object.entries(imports)) {
          if (typeof value !== 'string' || !key) continue;
          try {
            ctx.importMap.set(key, new URL(value, baseUrl.href).href);
          } catch {
            // Ignore a malformed import-map entry.
          }
        }
      }
    } catch {
      // Ignore a malformed import map.
    }
    script.remove();
  }

  // Start external script downloads together so large sites do not wait for
  // each script one by one. The loop below still rewrites them in page order.
  const scriptPreloads: Array<Promise<unknown>> = [];
  for (const script of [...doc.querySelectorAll('script')]) {
    if (script.getAttribute('id') === 'wm-snapshot-runtime') continue;
    const rawType = (script.getAttribute('type') ?? '').trim().toLowerCase();
    const isModule = rawType === 'module';
    const isJs =
      !rawType ||
      ['text/javascript', 'application/javascript', 'application/ecmascript', 'text/ecmascript', 'module'].includes(rawType);
    const src = script.getAttribute('src');
    if (!isJs || !src) continue;
    const url = resolveHttp(src, baseUrl);
    if (!url || isTrackerUrl(url) || isNetlifyHudUrl(url)) continue;
    if (isModule) scriptPreloads.push(collectModule(ctx, url, 0));
    else scriptPreloads.push(fetchResource(ctx, url, 'js'));
  }
  await Promise.all(scriptPreloads);
  if (Date.now() >= ctx.deadline) return { html: '', title: titleText };

  for (const script of [...doc.querySelectorAll('script')]) {
    if (script.getAttribute('id') === 'wm-snapshot-runtime') continue;
    const rawType = (script.getAttribute('type') ?? '').trim().toLowerCase();
    const isModule = rawType === 'module';
    const isJs =
      !rawType ||
      ['text/javascript', 'application/javascript', 'application/ecmascript', 'text/ecmascript', 'module'].includes(rawType);

    if (!isJs) {
      if (rawType === 'importmap') {
        script.remove();
        continue;
      }
      if (script.getAttribute('src')) {
        // External JSON/data scripts are not active resources; drop the src so
        // the browser never tries the live address.
        script.removeAttribute('src');
      }
      continue;
    }

    const src = script.getAttribute('src');
    if (src) {
      const url = resolveHttp(src, baseUrl);
      if (!url) {
        script.remove();
        ctx.stats.skipped += 1;
        removedScript += 1;
        continue;
      }
      // Hosting providers inject a HUD script into pages. The endpoint is not
      // real page code and can return the page HTML, which broke document.write.
      if (isNetlifyHudUrl(url)) {
        script.remove();
        ctx.stats.skipped += 1;
        continue;
      }
      if (isTrackerUrl(url)) {
        script.remove();
        ctx.stats.skipped += 1;
        removedTrackerScript = true;
        continue;
      }
      if (isModule) {
        const topUrl = url;
        ctx.packedScriptUrls.add(topUrl);
        const ok = await collectModule(ctx, topUrl, 0);
        if (!ok) {
          script.remove();
          ctx.stats.skipped += 1;
          removedScript += 1;
          continue;
        }
        ensureModuleSourcesTransformed(ctx);
        const entry = ctx.moduleSources.get(topUrl);
        if (!entry || !entry.transformed) {
          script.remove();
          ctx.stats.skipped += 1;
          continue;
        }
        ctx.stats.moduleScripts += 1;
        ctx.stats.scripts += 1;
        scanRuntimeCandidates(entry.code, baseUrl.href, ctx, runtimeCandidates);
        scriptSources.push({ code: entry.code, base: entry.baseUrl || topUrl, module: true });
        // Import the entry through the import map instead of inlining a second
        // copy of its code. Modules that import the entry URL then share one
        // module instance (one React context, one Clerk instance, and so on).
        script.removeAttribute('src');
        script.removeAttribute('integrity');
        script.removeAttribute('crossorigin');
        script.removeAttribute('async');
        script.removeAttribute('defer');
        setElementContent(script, `import ${JSON.stringify(topUrl)};`);
      } else {
        const res = await fetchResource(ctx, url, 'js');
        if (!res.ok || !res.text) {
          script.remove();
          ctx.stats.skipped += 1;
          removedScript += 1;
          continue;
        }
        if (/Simple Analytics|simpleanalytics/i.test(res.text) && res.text.length < 120000) {
          script.remove();
          ctx.stats.skipped += 1;
          removedTrackerScript = true;
          continue;
        }
        ctx.stats.scripts += 1;
        scanRuntimeCandidates(res.text, baseUrl.href, ctx, runtimeCandidates);
        scriptSources.push({ code: res.text, base: res.finalUrl || url });
        inlinedClassicUrls.add(url);
        ctx.packedScriptUrls.add(url);
        ctx.inlinedScriptUrls.add(url);
        if (res.finalUrl) { inlinedClassicUrls.add(res.finalUrl); ctx.packedScriptUrls.add(res.finalUrl); ctx.inlinedScriptUrls.add(res.finalUrl); }
        inlinedClassicLengths.add(res.text.length);
        // Inline scripts have an empty document.currentScript.src. Bundlers
        // such as Turbopack read that URL to find their chunk path and throw
        // "chunk path empty" when it is missing. Give the inlined script a
        // fake currentScript that carries its original URL.
        let inlineCode = res.text;
        if (/\/airgap\.js(?:[?#]|$)/i.test(url)) {
          // Transcend Consent Manager refuses to start when its hostname is not
          // in the site allowlist. The packed page runs in the Webmapper frame
          // origin, so permit that origin as well.
          inlineCode = inlineCode.replace(
            /allowedHosts=\[([^\]]*)\]/,
            'allowedHosts=[$1,location.hostname,location.host]',
          );
        }
        if (inlineCode.includes('currentScript')) {
          const scriptUrl = res.finalUrl || url;
          let scriptAttr = scriptUrl;
          try {
            const parsedScript = new URL(scriptUrl);
            scriptAttr = `${parsedScript.pathname}${parsedScript.search}`;
          } catch {
            // Keep the raw URL if parsing fails.
          }
          const fakeCurrent = `window.__wmCurrentScriptEl(${JSON.stringify(scriptUrl)},${JSON.stringify(scriptAttr)})`;
          inlineCode = replaceDocumentCurrentScriptRefs(inlineCode, fakeCurrent);
        }
        inlineCode = guardCrossOriginFrameAccess(inlineCode);
        const wasDeferred = script.hasAttribute('defer') || script.hasAttribute('async');
        // Some libraries (OneTrust) find their own script tag with
        // document.querySelector("script[src*='...']"). Keep an inert marker
        // with the original address and data attributes once the active
        // script is inlined without src.
        const dataAttrs: Array<[string, string]> = [];
        for (const [attrName, attrValue] of attributeEntries(script)) {
          const lower = attrName.toLowerCase();
          if (lower.startsWith('data-') && lower !== 'data-wm-orig-src') dataAttrs.push([attrName, attrValue]);
        }
        if (dataAttrs.length > 0 && script.parentNode) {
          const marker = parseFragment('<script></script>', preparedHtml.native, { blockTextElements: { script: true } }).querySelector('script');
          if (marker) {
            for (const [attrName, attrValue] of dataAttrs) marker.setAttribute(attrName, attrValue);
            marker.setAttribute('src', url);
            marker.setAttribute('type', 'application/x-wm-script-marker');
            script.before(marker);
          }
        }
        // Some loaders (YouTube's base-js module manager) read script.src
        // after load to find their own base URL. Keep the original address in
        // a data attribute and let the runtime src getter expose it.
        script.setAttribute('data-wm-orig-src', url);
        script.removeAttribute('src');
        script.removeAttribute('integrity');
        script.removeAttribute('crossorigin');
        script.removeAttribute('async');
        script.removeAttribute('defer');
        script.removeAttribute('charset');
        script.removeAttribute('fetchpriority');
        const hazardCheck = fixInlineScriptHtmlHazards(inlineCode);
        if (hazardCheck.unsafe) {
          // A raw `<!--` or `<script` in code would change HTML tokenizer state.
          // Load the exact source through a data URL instead of inlining it.
          setElementContent(script, '');
          script.setAttribute('src', `data:text/javascript;charset=utf-8;base64,${toBase64(new TextEncoder().encode(inlineCode))}`);
        } else {
          setElementContent(script, escapeScriptText(hazardCheck.code, true));
        }
        if (wasDeferred && !script.hasAttribute('id')) {
          script.remove();
          deferredScripts.push(script);
        }
      }
      continue;
    }

    const code = script.textContent ?? '';
    if (isModule) {
      if (!code.trim()) continue;
      scanRuntimeCandidates(code, baseUrl.href, ctx, runtimeCandidates);
      const specs = extractImportSpecifiers(code);
      for (const item of specs) {
        const resolved = resolveModuleSpecifier(item.spec, baseUrl.href, ctx.importMap);
        if (!resolved) continue;
        const httpResolved = resolveHttp(resolved, baseUrl.href);
        if (!httpResolved) continue;
        if (item.dynamic && isLocaleChunk(httpResolved)) continue;
        await collectModule(ctx, httpResolved, 0, !item.dynamic);
      }
      const transformed = rewriteModuleSpecifiers(code, baseUrl.href, ctx.importMap);
      ensureModuleSourcesTransformed(ctx);
      setElementContent(script, escapeScriptText(transformed));
      ctx.stats.inlineScripts += 1;
      ctx.stats.moduleScripts += 1;
      scriptSources.push({ code, base: baseUrl.href });
    } else {
      if (looksLikeTrackerScript(code)) {
        script.remove();
        ctx.stats.skipped += 1;
        removedTrackerScript = true;
        continue;
      }
      ctx.stats.inlineScripts += 1;
      scanRuntimeCandidates(code, baseUrl.href, ctx, runtimeCandidates);
      scriptSources.push({ code, base: baseUrl.href });
      const guardedInline = guardCrossOriginFrameAccess(code);
      if (guardedInline !== code) setElementContent(script, escapeScriptText(guardedInline));
    }
  }

  if (Date.now() >= ctx.deadline) return { html: '', title: titleText };
  // Game and app workers are created after boot from scripts. Collect and
  // fetch worker sources, including module worker dependency graphs.
  if (ctx.advanced) {
    for (const source of scriptSources) collectWorkerRefs(ctx, source.code, source.base, ctx.workerRefs);
    for (const [moduleUrl, entry] of ctx.moduleSources) {
      collectWorkerRefs(ctx, entry.code, entry.baseUrl || moduleUrl, ctx.workerRefs);
    }
    for (let round = 0; round < 3; round += 1) {
      const refs = [...ctx.workerRefs.values()];
      const before = ctx.workers.size;
      await mapLimit(refs, 6, async (ref) => collectWorkerScript(ctx, ref));
      if (ctx.workers.size === before) break;
    }
  }

  if (Date.now() >= ctx.deadline) return { html: '', title: titleText };
  // Module preload hints can also point at a worker entry.
  if (ctx.advanced) {
    for (const moduleUrl of ctx.moduleSources.keys()) {
      if (/worker/i.test(moduleUrl) && !ctx.workerRefs.has(moduleUrl)) {
        ctx.workerRefs.set(moduleUrl, { url: moduleUrl, module: true });
        await collectWorkerScript(ctx, { url: moduleUrl, module: true });
      }
    }
  }

  // Classic dynamic script chunks: Next.js/webpack load these through loader
  // maps after boot. Fetch the chunks so the runtime can serve them as data
  // script URLs while the live network stays blocked.
  const dynamicChunks = collectDynamicScriptChunkUrls(ctx, scriptSources);
  // Advanced mode loads lazy script chunks after the frame starts. The runtime
  // asks the host only for the chunks the page actually uses, so unused large
  // chunks never delay the first paint. Exception: a few small chunks that the
  // entry bundle references heavily (and the default en/en-US locale data) are
  // fetched up front so the first screen's text can render without a roundtrip.
  if (ctx.advanced) {
    await mapLimit(dynamicChunks.hotScripts.slice(0, 12), 8, async (chunkUrl) => {
      if (inlinedClassicUrls.has(chunkUrl) || ctx.scriptChunks.has(chunkUrl)) return;
      const res = await fetchResource(ctx, chunkUrl, 'js');
      if (res.ok && res.text !== undefined) {
        ctx.scriptChunks.set(chunkUrl, `data:text/javascript;base64,${encodeTextBase64(res.text)}`);
      }
    });
  } else {
    await mapLimit(dynamicChunks.scripts, 12, async (chunkUrl) => {
      if (inlinedClassicUrls.has(chunkUrl)) return;
      const res = await fetchResource(ctx, chunkUrl, 'js');
      if (res.ok && res.text !== undefined) {
        if (inlinedClassicLengths.has(res.text.length)) {
          for (const source of scriptSources) {
            if (!source.module && source.code.length === res.text.length && source.code === res.text) return;
          }
        }
        const token = `wm-pending-script-${ctx.pendingTokens.script++}`;
        ctx.scriptChunks.set(chunkUrl, token);
        ctx.pendingAssets.push({ token, url: chunkUrl, kind: 'js' });
      }
    });
  }
  await mapLimit(dynamicChunks.styles, 6, async (cssUrl) => {
    const res = await fetchResource(ctx, cssUrl, 'css');
    if (res.ok && res.text !== undefined) {
      const css = await collectCss(ctx, res.text, res.finalUrl || cssUrl);
      ctx.dynamicCssChunks.set(cssUrl, css);
      ctx.stats.stylesheets += 1;
    }
  });

  if (Date.now() >= ctx.deadline) return { html: '', title: titleText };
  if (removedTrackerScript) addNote(ctx, 'Tracking scripts and pixels were left out.');
  if (removedScript > 0) addNote(ctx, 'Some scripts could not be packed and were left out.');

  // Combine cross-host API bases with relative API paths found in scripts.
  for (const base of ctx.apiBases) {
    for (const apiPath of ctx.apiPaths) {
      if (runtimeCandidates.size >= MAX_RUNTIME_ENDPOINTS * 2) break;
      const candidate = `${base}${apiPath}`;
      if (!runtimeCandidates.has(candidate)) runtimeCandidates.set(candidate, { url: candidate, method: 'GET' });
    }
  }

  // Runtime data: serve captured GET responses from the fetch/XHR shim.
  const maxRuntimeEndpoints = ctx.advanced ? ADVANCED_MAX_RUNTIME_ENDPOINTS : MAX_RUNTIME_ENDPOINTS;
  const endpoints = [...runtimeCandidates.values()].slice(0, maxRuntimeEndpoints);
  // Advanced mode fetches boot data after the frame starts, when a page script
  // asks for it. This removes up to 48 data downloads from the pre-frame wait.
  const endpointResults: Array<{ candidate: RuntimeCandidate; entry: RuntimeEntry | null; fetched: boolean }> =
    ctx.advanced
      ? []
      : await mapLimit(endpoints, 16, async (candidate) => {
          if (candidate.method !== 'GET') return { candidate, entry: null as RuntimeEntry | null, fetched: false };
          const existing = ctx.anyByUrl.get(candidate.url);
          if (existing?.ok) {
            if (existing.text !== undefined) {
              return { candidate, fetched: true, entry: { status: existing.status || 200, mime: existing.mime || 'text/plain', text: existing.text } };
            }
            if (existing.base64) {
              return { candidate, fetched: true, entry: { status: existing.status || 200, mime: existing.mime || 'application/octet-stream', b64: existing.base64 } };
            }
          }
          const res = await fetchResource(ctx, candidate.url, 'data');
          if (res.ok) {
            if (res.text !== undefined) {
              return { candidate, fetched: true, entry: { status: res.status || 200, mime: res.mime || 'application/json', text: res.text } };
            }
            if (res.base64) {
              return { candidate, fetched: true, entry: { status: res.status || 200, mime: res.mime || 'application/octet-stream', b64: res.base64 } };
            }
          }
          return { candidate, fetched: false, entry: null as RuntimeEntry | null };
        });
  let runtimeChars = 0;
  const runtimeCharCap = ctx.advanced ? 2_500_000 : 1_200_000;
  for (const item of endpointResults) {
    if (item.entry) {
      const entryChars = (item.entry.text?.length ?? 0) + (item.entry.b64?.length ?? 0);
      if (runtimeChars + entryChars > runtimeCharCap) {
        ctx.stats.skipped += 1;
        continue;
      }
      runtimeChars += entryChars;
      ctx.runtimeEntries[item.candidate.url] = item.entry;
      ctx.runtimeUrls.push(item.candidate.url);
      ctx.stats.runtimeData += 1;
    } else if (item.candidate.method === 'GET') {
      ctx.stats.skipped += 1;
    }
  }

  // Runtime JSON/data can point at images, audio or fonts the script fetches
  // later. Pull those into the same asset pass so they can be served offline.
  const runtimeAssets = new Map<string, ResourceKind>();
  for (const entry of Object.values(ctx.runtimeEntries)) {
    if (entry.text) collectRuntimeAssetRefs(ctx, entry.text, runtimeAssets);
  }
  // Bundlers such as Vite store image, video and font paths as strings in
  // JavaScript instead of HTML tags. Collect those paths so they can be packed
  // and served to the page's own DOM code while offline.
  const scriptAssets = new Map<string, ResourceKind>();
  for (const source of scriptSources) collectScriptAssetRefs(ctx, source.code, source.base, scriptAssets);
  for (const [url, entry] of ctx.moduleSources) {
    collectScriptAssetRefs(ctx, entry.code, entry.baseUrl || url, scriptAssets);
  }

  // Collect asset references from the current HTML and CSS. Lazy image
  // attributes are promoted first, the same way the card previews do.
  const assetWanted = new Map<string, ResourceKind>();
  const addWanted = (raw: string, hint: ResourceKind, base = baseUrl.href): string | null => {
    if (!raw) return null;
    if (/^(?:data:|blob:|about:|javascript:)/i.test(raw.trim())) return raw.trim();
    const url = resolveHttp(raw, base);
    if (!url) return null;
    if (isTrackerUrl(url)) return null;
    const kind = guessKind(url, hint);
    const existing = assetWanted.get(url);
    if (!existing || existing === 'image') assetWanted.set(url, kind);
    return url;
  };

  for (const img of [...doc.querySelectorAll('img')]) {
    const src = img.getAttribute('src') ?? '';
    const dataSrc =
      img.getAttribute('data-src') ||
      img.getAttribute('data-lazy-src') ||
      img.getAttribute('data-original') ||
      img.getAttribute('data-url') ||
      '';
    if (
      dataSrc &&
      (!src ||
        src.startsWith('data:image/gif') ||
        /(?:^|\/)(?:1x1|pixel|blank|spacer|trans|placeholder)[^/]*\.(?:gif|png)/i.test(src))
    ) {
      img.setAttribute('src', dataSrc);
    }
    const effectiveSrc = img.getAttribute('src') ?? '';
    if (effectiveSrc) addWanted(effectiveSrc, 'image');
    const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset') || img.getAttribute('data-lazy-srcset') || '';
    if (srcset) {
      if (!img.getAttribute('srcset') && srcset) img.setAttribute('srcset', srcset);
      for (const candidate of parseSrcset(srcset)) addWanted(candidate.url, 'image');
    }
    const loading = img.getAttribute('loading');
    if (loading) img.removeAttribute('loading');
  }

  for (const source of [...doc.querySelectorAll('source')]) {
    const parentTag = source.parentNode ? tagOf(source.parentNode as HTMLElement) : '';
    const srcset = source.getAttribute('srcset') || source.getAttribute('data-srcset') || '';
    if (srcset && parentTag === 'picture') {
      if (!source.getAttribute('srcset')) source.setAttribute('srcset', srcset);
      for (const candidate of parseSrcset(srcset)) addWanted(candidate.url, 'image');
    }
    const src = source.getAttribute('src') || source.getAttribute('data-src') || '';
    if (src) {
      if (parentTag === 'picture') addWanted(src, 'image');
      else addWanted(src, 'media');
    }
    source.removeAttribute('data-src');
    source.removeAttribute('data-srcset');
  }

  for (const media of [...doc.querySelectorAll('video,audio')]) {
    const poster = media.getAttribute('poster');
    if (poster) addWanted(poster, 'image');
    const src = media.getAttribute('src');
    if (src) addWanted(src, 'media');
  }

  for (const track of [...doc.querySelectorAll('track')]) {
    const src = track.getAttribute('src');
    if (src) addWanted(src, 'data');
  }

  for (const icon of [...doc.querySelectorAll('link')]) {
    const rel = (icon.getAttribute('rel') ?? '').toLowerCase();
    if (/(?:^|\s)(?:icon|shortcut|apple-touch-icon|mask-icon|fluid-icon)(?:\s|$)/.test(rel)) {
      const href = icon.getAttribute('href') ?? '';
      if (href && !href.startsWith('data:')) addWanted(href, 'icon');
    }
  }

  for (const el of [...doc.querySelectorAll('[background]')]) {
    const bg = el.getAttribute('background') ?? '';
    if (bg) addWanted(bg, 'image');
  }

  for (const el of [...doc.querySelectorAll('input[type="image" i]')]) {
    const src = el.getAttribute('src');
    if (src) addWanted(src, 'image');
  }

  for (const el of [...doc.querySelectorAll('image,use')]) {
    const href = el.getAttribute('href') || el.getAttribute('xlink:href') || '';
    if (href && !href.startsWith('#')) addWanted(href, 'image');
  }

  for (const [url, kind] of runtimeAssets) {
    if (!assetWanted.has(url)) assetWanted.set(url, guessKind(url, kind));
  }

  for (const [url, kind] of scriptAssets) {
    if (isTrackerUrl(url)) continue;
    const existing = assetWanted.get(url);
    if (!existing || existing === 'image') assetWanted.set(url, guessKind(url, kind));
  }

  for (const [url, kind] of ctx.cssAssets) {
    const existing = assetWanted.get(url);
    if (!existing || existing === 'image') assetWanted.set(url, guessKind(url, kind));
  }

  for (const task of preloadTasks) {
    if (!task.url || task.kind === 'module' || isTrackerUrl(task.url)) continue;
    const existing = assetWanted.get(task.url);
    if (!existing) assetWanted.set(task.url, guessKind(task.url, task.kind));
  }

  // JSON sprite sheets and manifest files point at more images, sounds and
  // data. Fetch small text assets now and pull their relative references into
  // the same offline pack.
  if (ctx.advanced) {
    const dataSeeds = [...assetWanted.entries()]
      .filter(([url, kind]) =>
        kind === 'data' && /\.(?:json|html?|xml|csv|geojson)(?:[?#]|$)/i.test(url) && !isTrackerUrl(url) && !isStaticDocNoiseUrl(url),
      )
      .slice(0, 48);
    const nestedAssets = new Map<string, ResourceKind>();
    await mapLimit(dataSeeds, 16, async ([seedUrl]) => {
      if (ctx.scannedData.has(seedUrl) || ctx.assetDataUrls.has(seedUrl)) return;
      ctx.scannedData.add(seedUrl);
      const res = await fetchResource(ctx, seedUrl, 'data');
      if (!res.ok) {
        if (res.reason !== 'deferred' && res.reason !== 'timeout') assetWanted.delete(seedUrl);
        return;
      }
      if (res.text !== undefined) {
        const mime = res.mime || 'text/plain';
        ctx.assetDataUrls.set(seedUrl, `data:${mime};base64,${encodeTextBase64(res.text)}`);
        collectRuntimeAssetRefs(ctx, res.text, nestedAssets, res.finalUrl || seedUrl);
      } else if (res.base64) {
        ctx.assetDataUrls.set(seedUrl, `data:${res.mime || 'application/octet-stream'};base64,${res.base64}`);
      }
    });
    for (const [nestedUrl, nestedKind] of nestedAssets) {
      if (isTrackerUrl(nestedUrl)) continue;
      const existing = assetWanted.get(nestedUrl);
      if (!existing || existing === 'image') assetWanted.set(nestedUrl, guessKind(nestedUrl, nestedKind));
    }
  }

  const assetOrder: ResourceKind[] = ['image', 'font', 'icon', 'media', 'data'];
  const orderedAssets = [...assetWanted.entries()].sort((a, b) => {
    const ai = assetOrder.indexOf(a[1]);
    const bi = assetOrder.indexOf(b[1]);
    return (ai < 0 ? 9 : ai) - (bi < 0 ? 9 : bi);
  });
  const assetCap = ctx.advanced ? ADVANCED_ASSET_CAP : 220;
  if (orderedAssets.length > assetCap) {
    orderedAssets.length = assetCap;
    addNote(ctx, 'Some extra images or fonts were left out to keep this page light.');
  }

  // Stylesheets already handled by the packer (inlined links or dynamic CSS
  // chunks) must not be queued again as pending assets.
  for (const cssUrl of ctx.packedCssUrls) {
    if (!ctx.assetDataUrls.has(cssUrl)) ctx.assetDataUrls.set(cssUrl, 'data:text/css,');
  }
  for (const cssUrl of ctx.dynamicCssChunks.keys()) {
    if (!ctx.assetDataUrls.has(cssUrl)) ctx.assetDataUrls.set(cssUrl, 'data:text/css,');
  }

  // Binary assets (images, fonts, icons, media) are fetched by the browser in
  // small stateless batches after the page is packed. That keeps each Worker
  // invocation under Cloudflare's subrequest limit even on media-heavy pages.
  // Placeholders here are replaced with the fetched data URLs in the client.
  for (let index = 0; index < orderedAssets.length; index += 1) {
    const [url, hintKind] = orderedAssets[index];
    if (ctx.assetDataUrls.has(url)) continue;
    if (/\.m?js(?:[?#]|$)/i.test(url)) continue;
    if (ctx.scriptChunks.has(url) || ctx.packedScriptUrls.has(url) || ctx.moduleSources.has(url) || ctx.workers.has(url) || ctx.runtimeEntries[url]) continue;
    const kind = guessKind(url, hintKind);
    // Audio and video files are often many megabytes and are not needed to
    // start a page. Do not queue them up front: a huge media list made packs
    // slow and pushed Worker calls over the free-plan CPU and memory limits.
    if (kind === 'media') continue;
    const token = `wm-pending-asset-${ctx.pendingTokens.asset++}`;
    ctx.assetDataUrls.set(url, token);
    ctx.pendingAssets.push({ token, url, kind });
  }

  if (Date.now() >= ctx.deadline) return { html: '', title: titleText };
  // More round trips are needed; skip the expensive final snapshot build.
  if (ctx.deferred.count > deferredStart) return { html: '', title: titleText };

  // Dynamic CSS chunks also reference fonts and images. Keep their CSS as a
  // data URL with pending asset tokens so the client can fill them in later.
  for (const [cssUrl, cssText] of ctx.dynamicCssChunks) {
    const finalized = finalizeCss(cssText, ctx.assetDataUrls);
    ctx.assetDataUrls.set(cssUrl, `data:text/css,${encodeURIComponent(finalized)}`);
  }

  // Final CSS pass: rewrite resolved asset URLs to data URLs.
  for (const task of styleTasks) {
    setElementContent(task.el, escapeStyleText(finalizeCss(task.css ?? '', ctx.assetDataUrls)));
  }
  for (const el of [...doc.querySelectorAll('[data-wm-style]')]) {
    const css = el.getAttribute('data-wm-style') ?? '';
    el.setAttribute('style', finalizeCss(css, ctx.assetDataUrls));
    el.removeAttribute('data-wm-style');
  }

  // Rewrite URL attributes to captured data URLs.
  const applyUrl = (raw: string, _hint?: ResourceKind): string | null => {
    if (!raw) return null;
    if (/^(?:data:|blob:|about:)/i.test(raw.trim())) return raw.trim();
    const url = resolveHttp(raw, baseUrl.href);
    if (!url) return null;
    if (isTrackerUrl(url)) return null;
    return ctx.assetDataUrls.get(url) ?? null;
  };

  for (const task of preloadTasks) {
    if (task.kind === 'module') continue;
    if (!task.url) {
      task.el.remove();
      continue;
    }
    const mapped = ctx.assetDataUrls.get(task.url);
    for (const attr of ['imageSrcSet', 'imagesrcset', 'imageSrcset', 'imageSizes', 'imagesizes']) {
      if (task.el.hasAttribute(attr)) task.el.removeAttribute(attr);
    }
    if (mapped) {
      task.el.setAttribute('href', mapped);
      task.el.removeAttribute('crossorigin');
      task.el.removeAttribute('integrity');
    } else {
      task.el.remove();
    }
  }

  const pickSrcsetUrl = (candidates: Array<{ url: string; descriptor: string }>): string => {
    let best = '';
    let bestScore = -1;
    for (const candidate of candidates) {
      const match = candidate.descriptor.match(/([\d.]+)\s*([wx])/i);
      const score = match ? Number(match[1]) * (match[2].toLowerCase() === 'x' ? 1000 : 1) : 1;
      if (!best || score > bestScore) {
        best = candidate.url;
        bestScore = score;
      }
    }
    return best;
  };

  // Data URLs contain commas, and srcset uses commas to separate candidates.
  // Keep one usable candidate in src and drop srcset so images never break
  // after the client replaces pending asset tokens with data URLs.
  for (const img of [...doc.querySelectorAll('img')]) {
    const rawSrc = img.getAttribute('src') ?? '';
    if (rawSrc) {
      const mapped = applyUrl(rawSrc, 'image');
      if (mapped) img.setAttribute('src', mapped);
      else if (!/^(?:data:|blob:)/i.test(rawSrc)) {
        const resolved = resolveHttp(rawSrc, baseUrl);
        img.setAttribute('src', resolved && /\/_next\/image\?/i.test(resolved) ? LOCAL_IMAGE_PLACEHOLDER : '');
        if (!resolved || !/\/_next\/image\?/i.test(resolved)) img.removeAttribute('src');
      }
    }
    let srcset = '';
    for (const attr of ['srcset', 'srcSet', 'imagesrcset', 'imageSrcSet', 'imageSrcset']) {
      const value = img.getAttribute(attr);
      if (value && !srcset) srcset = value;
      if (img.hasAttribute(attr)) img.removeAttribute(attr);
    }
    if (srcset) {
      const mappedCandidates = parseSrcset(srcset)
        .map((candidate) => {
          const mapped = applyUrl(candidate.url, 'image');
          return mapped ? { url: mapped, descriptor: candidate.descriptor } : null;
        })
        .filter((value): value is { url: string; descriptor: string } => Boolean(value));
      if (!img.getAttribute('src') && mappedCandidates.length > 0) {
        img.setAttribute('src', pickSrcsetUrl(mappedCandidates));
      }
    }
    if (!img.getAttribute('src') && /\/_next\/image\?/i.test(srcset)) {
      img.setAttribute('src', LOCAL_IMAGE_PLACEHOLDER);
    }
  }

  for (const source of [...doc.querySelectorAll('source')]) {
    const parentTag = source.parentNode ? tagOf(source.parentNode as HTMLElement) : '';
    if (parentTag === 'picture') {
      const srcset = source.getAttribute('srcset');
      const picture = source.parentNode as HTMLElement;
      const img = picture.querySelector('img');
      if (srcset && img && !img.getAttribute('src')) {
        const mappedCandidates = parseSrcset(srcset)
          .map((candidate) => {
            const mapped = applyUrl(candidate.url, 'image');
            return mapped ? { url: mapped, descriptor: candidate.descriptor } : null;
          })
          .filter((value): value is { url: string; descriptor: string } => Boolean(value));
        if (mappedCandidates.length > 0) img.setAttribute('src', pickSrcsetUrl(mappedCandidates));
      }
      source.removeAttribute('srcset');
      source.removeAttribute('src');
      continue;
    }
    const srcset = source.getAttribute('srcset');
    if (srcset) {
      const mappedCandidates = parseSrcset(srcset)
        .map((candidate) => {
          const mapped = applyUrl(candidate.url, 'image');
          return mapped ? `${mapped}${candidate.descriptor ? ` ${candidate.descriptor}` : ''}` : null;
        })
        .filter((value): value is string => Boolean(value));
      if (mappedCandidates.length > 0) source.setAttribute('srcset', mappedCandidates.join(', '));
      else source.removeAttribute('srcset');
    }
    const rawSrc = source.getAttribute('src') ?? '';
    if (rawSrc) {
      const hint: ResourceKind = parentTag === 'picture' ? 'image' : 'media';
      const mapped = applyUrl(rawSrc, hint);
      if (mapped) source.setAttribute('src', mapped);
      else if (!/^(?:data:|blob:)/i.test(rawSrc)) {
        // Save the media address for lazy loading. Do not keep it in src, so
        // the browser does not make a blocked request before the runtime runs.
        const resolved = resolveHttp(rawSrc, baseUrl.href);
        if (hint === 'media' && resolved && !isTrackerUrl(resolved)) source.setAttribute('data-wm-media-src', rawSrc);
        source.removeAttribute('src');
      }
    }
    if (!source.getAttribute('src') && !source.getAttribute('srcset') && !source.getAttribute('data-wm-media-src')) source.remove();
  }

  for (const media of [...doc.querySelectorAll('video,audio')]) {
    const poster = media.getAttribute('poster');
    if (poster) {
      const mapped = applyUrl(poster, 'image');
      if (mapped) media.setAttribute('poster', mapped);
      else media.removeAttribute('poster');
    }
    const rawSrc = media.getAttribute('src');
    if (rawSrc) {
      const mapped = applyUrl(rawSrc, 'media');
      if (mapped) media.setAttribute('src', mapped);
      else if (!/^(?:data:|blob:)/i.test(rawSrc)) {
        const resolved = resolveHttp(rawSrc, baseUrl.href);
        if (resolved && !isTrackerUrl(resolved)) media.setAttribute('data-wm-media-src', rawSrc);
        media.removeAttribute('src');
      }
    }
  }

  for (const track of [...doc.querySelectorAll('track')]) {
    const rawSrc = track.getAttribute('src');
    if (rawSrc) {
      const mapped = applyUrl(rawSrc, 'data');
      if (mapped) track.setAttribute('src', mapped);
      else track.remove();
    }
  }

  for (const icon of [...doc.querySelectorAll('link')]) {
    const rel = (icon.getAttribute('rel') ?? '').toLowerCase();
    if (!/(?:^|\s)(?:icon|shortcut|apple-touch-icon|mask-icon|fluid-icon)(?:\s|$)/.test(rel)) continue;
    const href = icon.getAttribute('href') ?? '';
    if (!href) continue;
    if (/^(?:data:|blob:)/i.test(href)) continue;
    const mapped = applyUrl(href, 'icon');
    if (mapped) icon.setAttribute('href', mapped);
    else icon.remove();
  }

  for (const el of [...doc.querySelectorAll('[background]')]) {
    const bg = el.getAttribute('background') ?? '';
    const mapped = applyUrl(bg, 'image');
    if (mapped) el.setAttribute('background', mapped);
    else el.removeAttribute('background');
  }

  for (const el of [...doc.querySelectorAll('input[type="image" i]')]) {
    const src = el.getAttribute('src');
    if (src) {
      const mapped = applyUrl(src, 'image');
      if (mapped) el.setAttribute('src', mapped);
      else el.removeAttribute('src');
    }
  }

  for (const el of [...doc.querySelectorAll('image,use')]) {
    const attrName = el.hasAttribute('xlink:href') ? 'xlink:href' : 'href';
    const href = el.getAttribute(attrName) ?? '';
    if (!href || href.startsWith('#')) continue;
    const mapped = applyUrl(href, 'image');
    if (mapped) el.setAttribute(attrName, mapped);
    else el.removeAttribute(attrName);
  }

  // Remove live-fetch or integrity attributes that do not fit a snapshot.
  for (const el of [...doc.querySelectorAll('*')]) {
    for (const name of ['integrity', 'crossorigin', 'ping']) {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    }
    const tag = tagOf(el);
    if (tag === 'script') {
      if (el.getAttribute('type') === 'application/x-wm-script-marker') continue;
      if (el.getAttribute('src')) {
        // Any script still carrying src is a non-JS data script; drop its src.
        el.removeAttribute('src');
        ctx.stats.skipped += 1;
      }
    }
  }

  // Deferred classic scripts now run at the end of the body, after the DOM.
  const { body } = ensureHeadAndBody(doc, preparedHtml.native);
  for (const script of deferredScripts) body.appendChild(script);

  // Vite's preload helper inserts modulepreload links for relative JS chunk
  // paths. Those no longer exist at the frame-shell origin, so map every
  // packed module URL to a tiny data URL. The real code is served by the
  // import map when the dynamic import runs.
  for (const url of ctx.moduleSources.keys()) {
    if (!ctx.assetDataUrls.has(url)) ctx.assetDataUrls.set(url, 'data:text/javascript;base64,');
  }

  // Packed assets can also be requested by scripts through fetch/XHR or set
  // on DOM nodes by client-side code after boot. Serve the same data URLs to
  // both paths through the runtime shim.
  const packedAssetUrls: Record<string, string> = {};
  for (const [url, dataUrl] of ctx.assetDataUrls) packedAssetUrls[url] = dataUrl;

  // Guard against <form action> or <base> leftovers and inject our head bits.
  let html = serializeDocument(doc, rawHtml, preparedHtml);
  const importMap = buildImportMap(ctx);
  const scriptChunkUrls: Record<string, string> = {};
  for (const [url, dataUrl] of ctx.scriptChunks) scriptChunkUrls[url] = dataUrl;
  const workerUrls: Record<string, string> = {};
  for (const [url, dataUrl] of ctx.workers) workerUrls[url] = dataUrl;
  const runtimeShim = buildRuntimeShim(
    ctx.pageUrl,
    ctx.runtimeEntries,
    packedAssetUrls,
    scriptChunkUrls,
    workerUrls,
    ctx.advanced,
    [...ctx.inlinedScriptUrls],
  );
  const framesBoot =
    Object.keys(frameDocs).length > 0
      ? `<script id="wm-frames-boot">window.__wmFrames=${escapeJsonForScript(frameDocs)};</script>`
      : '';
  // Do not inject a <base> tag for the live page. The player runs from a blob
  // URL, and a live-origin base makes history and relative location changes
  // (common in SPAs) resolve to the live site, which navigates the frame away
  // from the snapshot. Packed assets are data URLs and network calls go
  // through the runtime shim, which resolves them against the page address.
  const headInjection =
    `<meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(buildCsp())}">` +
    `<meta name="referrer" content="no-referrer">` +
    framesBoot +
    runtimeShim +
    importMap;
  html = injectIntoHead(html, headInjection);

  // Poki game frames run a small domain lock that checks location.hostname
  // against .poki.com and .poki-gdn.com. A packed frame runs from a blob URL,
  // where hostname is empty, so the lock redirects the frame to
  // https://poki.com/sitelock and Chromium blocks it as a framed page. The
  // game's own debug flag skips that one check while keeping PokiSDK.init.
  html = html.replace(/var pokiDebug=false/g, 'var pokiDebug=true');
  if (!/^\s*<!doctype/i.test(html)) html = `<!doctype html>${html}`;
  return { html, title: titleText };
}

export interface SnapshotCachedResource {
  ok: boolean;
  url: string;
  finalUrl: string;
  kind: ResourceKind;
  status: number;
  mime: string;
  bytes: number;
  reason?: string;
  text?: string;
  textRef?: string;
  base64?: string;
}

export interface SnapshotTextSession {
  sourceHtml: string;
  finalUrl: string;
  requestedUrl: string;
  meta: { title?: string; host?: string };
  rawBytes: number;
  kindBytes: Record<ResourceKind, number>;
  advanced?: boolean;
  resources: SnapshotCachedResource[];
}

export type SnapshotPackRun =
  | { status: 'done'; response: SnapshotResponse; progress?: PackProgress[] }
  | { status: 'pending'; session: SnapshotTextSession; pendingCount: number; progress?: PackProgress[] };

function collectStageProgress(ctx: PackContext): PackProgress[] {
  const out: PackProgress[] = [];
  for (const stage of PROGRESS_STAGES) {
    const counter = ctx.progress[stage];
    if (counter.planned.size > 0) {
      out.push({ stage, done: counter.done.size, total: counter.planned.size });
    }
  }
  return out;
}

const INITIAL_RUN_FETCH_LIMIT = 480;
const CONTINUE_RUN_FETCH_LIMIT = 200;
const MAX_PENDING_ASSETS_PER_CALL = 24;

function rebuildResourceCache(resources: SnapshotCachedResource[]): Map<string, Promise<ResourceResult>> {
  const cache = new Map<string, Promise<ResourceResult>>();
  const textsByUrl = new Map<string, string>();
  for (const res of resources) {
    if (!res || typeof res.url !== 'string' || typeof res.kind !== 'string') continue;
    if (res.kind !== 'css' && res.kind !== 'js' && res.kind !== 'data') continue;
    let text = typeof res.text === 'string' ? res.text : undefined;
    if (text === undefined && typeof res.textRef === 'string') text = textsByUrl.get(res.textRef);
    if (text !== undefined) textsByUrl.set(res.url, text);
    const result: ResourceResult = {
      ok: Boolean(res.ok),
      url: res.url,
      finalUrl: typeof res.finalUrl === 'string' ? res.finalUrl : res.url,
      kind: res.kind,
      status: Number(res.status) || 0,
      mime: typeof res.mime === 'string' ? res.mime : '',
      bytes: Number(res.bytes) || 0,
      ...(typeof res.reason === 'string' ? { reason: res.reason } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(typeof res.base64 === 'string' ? { base64: res.base64 } : {}),
    };
    cache.set(`${res.kind}:${res.url}`, Promise.resolve(result));
  }
  return cache;
}

export async function startSnapshotPack(
  rawUrl: string,
  advanced = false,
  onProgress?: (progress: PackProgress) => void,
  ignoreRobots = false,
  cookies = '',
): Promise<SnapshotPackRun> {
  if (!mapPageLoader) {
    return {
      status: 'done',
      response: failure('network', 'Webmapper could not read this page.', rawUrl),
    };
  }
  const response = await mapPageLoader(rawUrl, { captureSource: true, skipExtract: true, ignoreRobots, cookies });
  if (!response.ok) {
    return { status: 'done', response: failure(response.code, response.message, response.url, response.finalUrl) };
  }
  const page = response.page as PageData & { sourceHtml?: string };
  const requestedUrl = page.requestedUrl || rawUrl;
  if (!page.sourceHtml) {
    return {
      status: 'done',
      response: failure(
        'unpackable',
        'Webmapper could not keep a copy of this page to pack into a snapshot.',
        requestedUrl,
        page.url,
      ),
    };
  }
  const sourceError = detectSourceErrorPage(page.sourceHtml, page.url || requestedUrl);
  if (sourceError) {
    return {
      status: 'done',
      response: failure('site_error', sourceError.message, requestedUrl, page.url),
    };
  }
  const session: SnapshotTextSession = {
    sourceHtml: page.sourceHtml,
    finalUrl: page.url,
    requestedUrl,
    meta: { title: page.title, host: page.host },
    rawBytes: 0,
    kindBytes: { css: 0, js: 0, image: 0, font: 0, icon: 0, media: 0, data: 0 },
    advanced,
    resources: [],
  };
  return runSnapshotPack(session, INITIAL_RUN_FETCH_LIMIT, onProgress);
}

function decodeSourceEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function sourceVisibleText(html: string): string {
  const body = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ');
  return decodeSourceEntities(body.replace(/<[^>]+>/g, ' '));
}

interface SourceErrorPage {
  reason: string;
  message: string;
}

const ERROR_WORDING = /(?:invalid (?:[a-z0-9-]+ ){0,3}(?:request|embed|url|link|page|session|token|response)|bad request|something went wrong|went wrong|temporary trouble|having (?:some )?trouble|technical (?:trouble|difficulties|problems?)|maintenance|under maintenance|down for maintenance|scheduled maintenance|rate[- ]?limit(?:ed|ing)?|too many requests|service unavailable|temporarily unavailable|currently unavailable|not available right now|page not found|group not found|not found|could ?n[o']?t be found|could not find|can't find|does not exist|doesn't exist|no longer exists|access denied|permission denied|forbidden|bad gateway|gateway time-?out|server error|internal error|failed to load|failed to fetch dynamically|failed to load dynamically|can't use this link|mapsv10|unable to load|try again(?: later)?|retry later|retry|oops|be right back|temporarily down|is down|offline|unexpected error|error)/i;

/**
 * Detect a short page that is really the source site's own error, maintenance
 * or rate-limit page, even when it was served with HTTP 200. The check uses
 * the whole page: visible text must be short, and the title or main heading
 * must carry error wording that the body supports. Normal pages that mention
 * an error word in one place do not match.
 */
export function detectSourceErrorPage(html: string, pageUrl = ''): SourceErrorPage | null {
  if (!html || html.length > 1_500_000) return null;
  const titleMatch = html.match(/<title[^>]*>([\s\S]{0,220}?)<\/title>/i);
  const title = titleMatch ? decodeSourceEntities(titleMatch[1].replace(/<[^>]+>/g, ' ')) : '';
  const headings = Array.from(html.matchAll(/<h1[^>]*>([\s\S]{0,260}?)<\/h1>/gi))
    .slice(0, 2)
    .map((m) => decodeSourceEntities(m[1].replace(/<[^>]+>/g, ' ')))
    .filter(Boolean);
  const metaDescMatch = html.match(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]*content=["']([^"']{0,260})["']/i);
  const meta = metaDescMatch ? decodeSourceEntities(metaDescMatch[1]) : '';
  const text = sourceVisibleText(html);
  if (text.length < 2 || text.length > 3000) return null;
  const heading = headings[0] || '';
  const scope = `${title} ${heading} ${meta}`.trim();
  if (!scope) return null;

  const statusMatch = scope.match(/\b(?:4\d\d|5\d\d)\b/);
  const strongBody = /can't use this link|failed to fetch dynamically|failed to load dynamically|mapsv10/i.test(text);
  if (strongBody || /bing[.]com.maps/i.test(pageUrl)) {
    return {
      reason: 'map could not load',
      message:
        'This map could not load offline. It needs its live map service and script files that Webmapper cannot pack. Webmapper stopped instead of showing the source site error text. Open the live map in your browser instead.',
    };
  }
  if (!statusMatch && !ERROR_WORDING.test(scope)) return null;

  const bodyMatches = new Set(
    (text.match(new RegExp(ERROR_WORDING.source, 'gi')) ?? []).map((m) => m.toLowerCase()),
  );
  if (bodyMatches.size === 0 && !statusMatch) return null;
  const titleIsError = statusMatch ? true : ERROR_WORDING.test(title);
  const headingIsError = statusMatch ? true : ERROR_WORDING.test(heading || title);
  if (!titleIsError && !headingIsError) return null;

  const hay = `${title} ${heading} ${meta} ${text.slice(0, 700)}`.toLowerCase();
  const kind = /rate[- ]?limit|too many requests|\b429\b/.test(hay)
    ? 'rate'
    : /maintenance|be right back|scheduled|temporarily down|is down|downtime/.test(hay)
      ? 'maintenance'
      : /not found|does not exist|doesn't exist|no longer exists|could ?n[o']?t be found|could not find|can't find|\b404\b|\b410\b/.test(hay)
        ? 'not_found'
        : /unavailable|bad gateway|gateway time-?out|service unavailable|\b50[0234]\b/.test(hay)
          ? 'unavailable'
          : 'error';
  const reason = (heading || title || text).replace(/\s+/g, ' ').slice(0, 120).replace(/[.\s]+$/, '');
  if (kind === 'rate') {
    return {
      reason,
      message: `This site refused the request because it is limiting automated readers: "${reason}". Webmapper stopped instead of showing the site's own error page. Try again later or open the live page.`,
    };
  }
  if (kind === 'maintenance') {
    return {
      reason,
      message: `This site is down for maintenance: "${reason}". Webmapper stopped instead of showing the site's own error page. Try again later or open the live page.`,
    };
  }
  if (kind === 'not_found') {
    return {
      reason,
      message: `This site could not find this page: "${reason}". Webmapper stopped instead of showing the site's own error page. Open the live page in your browser instead.`,
    };
  }
  return {
    reason,
    message: `This site failed to load the page: "${reason}". Webmapper stopped instead of showing the site's own error page. Try again later or open the live page.`,
  };
}

function looksLikeBotChallengeHtml(html: string): boolean {
  const titleMatch = html.match(/<title[^>]*>([\s\S]{0,180}?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  if (
    /^(just a moment|attention required|access denied|checking your browser|ddos-guard|one more step|please wait|security check|verify you are human|performing security verification|bot verification|request blocked)/i.test(
      title,
    )
  ) {
    return true;
  }
  if (
    html.length < 200_000 &&
    /(?:cf-chl-|cf-browser-verification|challenge-platform|performing security verification|verifying you are human|enable javascript and cookies to continue)/i.test(
      html,
    )
  ) {
    return true;
  }
  if (
    html.length < 30_000 &&
    /(?:awswaf\.com|AwsWafIntegration|awsWafCookieDomainList|challenge\.js)/i.test(html) &&
    !/<input[^>]+type\s*=\s*["']?password/i.test(html)
  ) {
    return true;
  }
  return false;
}

export async function startSnapshotFromHtml(
  rawHtml: string,
  pageUrl: string,
  requestedUrl: string,
  advanced = false,
  onProgress?: (progress: PackProgress) => void,
  runFetchLimit = CONTINUE_RUN_FETCH_LIMIT,
  deadlineMs = PACK_DEADLINE_MS,
): Promise<SnapshotPackRun> {
  if (!rawHtml || rawHtml.length > 4_500_000) {
    return {
      status: 'done',
      response: failure(
        'too_large',
        'The browser copy of this page is too large to pack. Try the static reader or open the live page.',
        requestedUrl,
        pageUrl,
      ),
    };
  }
  if (looksLikeBotChallengeHtml(rawHtml)) {
    return {
      status: 'done',
      response: failure(
        'blocked',
        'This site showed a browser security check instead of the page. Webmapper cannot pass that check. Open the live page in your browser instead.',
        requestedUrl,
        pageUrl,
      ),
    };
  }
  const sourceError = detectSourceErrorPage(rawHtml, pageUrl);
  if (sourceError) {
    return {
      status: 'done',
      response: failure('site_error', sourceError.message, requestedUrl, pageUrl),
    };
  }
  const session: SnapshotTextSession = {
    sourceHtml: rawHtml,
    finalUrl: pageUrl,
    requestedUrl,
    meta: {},
    rawBytes: 0,
    kindBytes: { css: 0, js: 0, image: 0, font: 0, icon: 0, media: 0, data: 0 },
    advanced,
    resources: [],
  };
  return runSnapshotPack(session, runFetchLimit, onProgress, deadlineMs);
}

export async function continueSnapshotPack(
  session: SnapshotTextSession,
  onProgress?: (progress: PackProgress) => void,
  deadlineMs = PACK_DEADLINE_MS,
): Promise<SnapshotPackRun> {
  return runSnapshotPack(session, CONTINUE_RUN_FETCH_LIMIT, onProgress, deadlineMs);
}

function packTimeoutMessage(ctx: PackContext, elapsedMs: number): string {
  const seconds = (elapsedMs / 1000).toFixed(1);
  const parts = [`${ctx.fetchCount} downloads`];
  if (ctx.stalledCount > 0) {
    const slowest = (ctx.slowestStallMs / 1000).toFixed(1);
    parts.push(`${ctx.stalledCount} stalled ${ctx.stalledCount === 1 ? 'asset' : 'assets'} (slowest ${slowest}s)`);
  } else {
    parts.push('pack deadline reached');
  }
  return `This page took too long to pack (${seconds}s elapsed, ${parts.join(', ')}). Webmapper stopped instead of keeping your browser waiting. Try again or open the live page.`;
}

async function runSnapshotPack(
  session: SnapshotTextSession,
  runFetchLimit: number,
  onProgress?: (progress: PackProgress) => void,
  deadlineMs = PACK_DEADLINE_MS,
): Promise<SnapshotPackRun> {
  const startedAt = Date.now();
  const pageUrl = canonicalUrlKey(session.finalUrl);
  const progress: Record<'styles' | 'scripts' | 'data', ProgressCounter> = {
    styles: { planned: new Set<string>(), done: new Set<string>() },
    scripts: { planned: new Set<string>(), done: new Set<string>() },
    data: { planned: new Set<string>(), done: new Set<string>() },
  };
  for (const res of session.resources) {
    const stage = KIND_STAGE[res.kind];
    if (!stage) continue;
    progress[stage].planned.add(res.url);
    progress[stage].done.add(res.url);
  }
  const ctx: PackContext = {
    pageUrl,
    baseUrl: pageUrl,
    deadline: Date.now() + deadlineMs,
    fetchCount: 0,
    runFetches: 0,
    runFetchLimit,
    stalledCount: 0,
    slowestStallMs: 0,
    pending: new Set(),
    deferred: { count: 0 },
    pendingTokens: { asset: 0, script: 0 },
    rawBytes: session.rawBytes,
    notes: [],
    stats: emptyStats(),
    cache: rebuildResourceCache(session.resources),
    anyByUrl: new Map(),
    kindBytes: { ...session.kindBytes },
    kindFetches: { css: 0, js: 0, image: 0, font: 0, icon: 0, media: 0, data: 0 },
    assetDataUrls: new Map(),
    pendingAssets: [],
    cssAssets: new Map(),
    runtimeEntries: {},
    runtimeUrls: [],
    scriptChunks: new Map(),
    dynamicCssChunks: new Map(),
    packedCssUrls: new Set(),
    packedScriptUrls: new Set(),
    inlinedScriptUrls: new Set(),
    workers: new Map(),
    workerRefs: new Map(),
    workerLoading: new Set(),
    scannedData: new Set(),
    apiBases: new Set(),
    apiPaths: new Set(),
    moduleSources: new Map(),
    importMap: new Map(),
    moduleLoading: new Set(),
    runtimePathPrefixes: new Set(),
    advanced: session.advanced === true,
    trackerWarned: false,
    limitWarned: false,
    skippedAssets: new Set(),
    onProgress,
    progress,
    lastProgress: new Map<PackStage, string>(),
  };
  for (const stage of PROGRESS_STAGES) reportStageProgress(ctx, stage);

  if (Date.now() >= ctx.deadline) {
    return {
      status: 'done',
      response: failure('timeout', packTimeoutMessage(ctx, Date.now() - startedAt), session.requestedUrl, pageUrl),
    };
  }
  let packed: { html: string; title: string };
  try {
    packed = await packHtml(session.sourceHtml, pageUrl, ctx);
  } catch {
    return {
      status: 'done',
      response: failure(
        'unpackable',
        'Webmapper could not pack this page into an offline snapshot. Try the static reader or the live page.',
        session.requestedUrl,
        pageUrl,
      ),
    };
  }

  const nextResources: SnapshotCachedResource[] = [];
  const seenTexts = new Map<string, { url: string; text: string }>();
  for (const promise of ctx.cache.values()) {
    let res: ResourceResult | null = null;
    try {
      res = await promise;
    } catch {
      res = null;
    }
    if (!res) continue;
    if (res.kind !== 'css' && res.kind !== 'js' && res.kind !== 'data') continue;
    let textRef: string | undefined;
    if (typeof res.text === 'string' && res.text.length > 4000) {
      const signature = `${res.text.length}:${res.text.slice(0, 32)}:${res.text.slice(-32)}`;
      const prior = seenTexts.get(signature);
      if (prior && prior.text === res.text) {
        textRef = prior.url;
      } else if (!prior) {
        seenTexts.set(signature, { url: res.url, text: res.text });
      }
    }
    nextResources.push({
      ok: res.ok,
      url: res.url,
      finalUrl: res.finalUrl,
      kind: res.kind,
      status: res.status,
      mime: res.mime,
      bytes: res.bytes,
      ...(res.reason ? { reason: res.reason } : {}),
      ...(textRef ? { textRef } : res.text !== undefined ? { text: res.text } : {}),
      ...(res.base64 !== undefined ? { base64: res.base64 } : {}),
    });
  }
  const finalProgress = collectStageProgress(ctx);
  const nextSession: SnapshotTextSession = {
    sourceHtml: session.sourceHtml,
    finalUrl: session.finalUrl,
    requestedUrl: session.requestedUrl,
    meta: session.meta,
    rawBytes: ctx.rawBytes,
    kindBytes: { ...ctx.kindBytes },
    advanced: ctx.advanced,
    resources: nextResources,
  };
  if (ctx.pending.size > 0) {
    if (Date.now() >= ctx.deadline) {
      return {
        status: 'done',
        response: failure('timeout', packTimeoutMessage(ctx, Date.now() - startedAt), session.requestedUrl, pageUrl),
      };
    }
    return { status: 'pending', session: nextSession, pendingCount: ctx.pending.size, progress: finalProgress };
  }
  if (Date.now() >= ctx.deadline) {
    return {
      status: 'done',
      response: failure('timeout', packTimeoutMessage(ctx, Date.now() - startedAt), session.requestedUrl, pageUrl),
    };
  }

  if (!packed.html || packed.html.length > MAX_SNAPSHOT_CHARS) {
    return {
      status: 'done',
      response: failure(
        'unpackable',
        'This page is too large to pack into an offline snapshot. Use the static reader or open the live page.',
        session.requestedUrl,
        pageUrl,
      ),
    };
  }

  const title = (packed.title || cleanText(session.meta.title ?? '') || session.meta.host || hostFromUrl(pageUrl)).slice(0, 110);
  const bytes = new TextEncoder().encode(packed.html).byteLength;
  const stats = { ...ctx.stats, bytes };

  const snapshot: PageSnapshot = {
    url: pageUrl,
    requestedUrl: session.requestedUrl,
    title,
    html: packed.html,
    stats,
    notes: ctx.notes.slice(0, 12),
    runtimeUrls: ctx.runtimeUrls.slice(0, ctx.advanced ? ADVANCED_MAX_RUNTIME_ENDPOINTS : MAX_RUNTIME_ENDPOINTS),
    ...(ctx.pendingAssets.length > 0 ? { pendingAssets: ctx.pendingAssets } : {}),
    packMode: ctx.advanced ? 'advanced' : 'standard',
    packedAt: new Date().toISOString(),
  };
  // Release the large packing buffers before the response is serialized and
  // compressed; large pages otherwise cross the Worker memory limit.
  try {
    ctx.cache.clear();
    ctx.assetDataUrls.clear();
    ctx.moduleSources.clear();
    ctx.scriptChunks.clear();
    ctx.workers.clear();
    session.resources.length = 0;
    session.sourceHtml = '';
  } catch {
    // Ignore cleanup failures.
  }
  return { status: 'done', response: { ok: true, snapshot, progress: finalProgress } };
}

export interface LiveApiProxyRequest {
  pageUrl: string;
  url: string;
  method: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
}

export interface LiveApiProxyResult {
  ok: boolean;
  status?: number;
  statusText?: string;
  mime?: string;
  url?: string;
  bodyBase64?: string;
  setCookies?: string[];
  contentRange?: string;
  acceptRanges?: string;
  contentLength?: string;
  redirected?: boolean;
  finalMethod?: string;
  error?: string;
}

const LIVE_API_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const LIVE_API_HEADERS = new Set([
  'accept',
  'accept-language',
  'content-type',
  'x-requested-with',
  'x-support-proto-version',
  'x-client-version',
  'x-config-group',
  'cookie',
  'authorization',
  'x-csrf-token',
  'range',
  'if-range',
]);
const LIVE_API_MAX_BODY_BYTES = 1_000_000;
const LIVE_API_MAX_RESPONSE_BYTES = 12_000_000;
const LIVE_API_TIMEOUT_MS = 20_000;

function liveSetCookies(response: Response): string[] {
  try {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    if (typeof headers.getSetCookie === 'function') {
      const list = headers.getSetCookie();
      if (Array.isArray(list) && list.length > 0) return list;
    }
  } catch {
    // Fall back to the single combined header below.
  }
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}
const LIVE_API_MAX_REDIRECTS = 3;

function liveBase64ToBytes(base64: string): Uint8Array | null {
  try {
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export async function fetchLiveApi(request: LiveApiProxyRequest): Promise<LiveApiProxyResult> {
  const method = request.method.toUpperCase();
  if (!LIVE_API_METHODS.has(method)) return { ok: false, error: 'method-not-allowed' };
  const pageUrl = resolveHttp(request.pageUrl, 'https://example.com/');
  if (!pageUrl) return { ok: false, error: 'invalid-page' };
  const rawUrl = (request.url || '').trim();
  if (!rawUrl || rawUrl.length > 4096) return { ok: false, error: 'invalid-url' };
  let target = resolveHttp(rawUrl, pageUrl);
  if (!target) return { ok: false, error: 'invalid-url' };
  if (isTrackerUrl(target)) return { ok: false, error: 'tracker' };
  let bodyBytes: Uint8Array | null = null;
  if (method !== 'GET' && method !== 'HEAD' && typeof request.bodyBase64 === 'string' && request.bodyBase64) {
    if (request.bodyBase64.length > Math.ceil((LIVE_API_MAX_BODY_BYTES * 4) / 3) + 16) {
      return { ok: false, error: 'too-large' };
    }
    const decoded = liveBase64ToBytes(request.bodyBase64);
    if (!decoded) return { ok: false, error: 'invalid-body' };
    if (decoded.byteLength > LIVE_API_MAX_BODY_BYTES) return { ok: false, error: 'too-large' };
    bodyBytes = decoded;
  }

  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: pageUrl,
  };
  if (request.headers) {
    for (const [rawKey, rawValue] of Object.entries(request.headers)) {
      const key = rawKey.toLowerCase();
      if (!LIVE_API_HEADERS.has(key)) continue;
      if (typeof rawValue !== 'string' || rawValue.length > 1024) continue;
      if (rawValue.indexOf('\n') >= 0 || rawValue.indexOf('\r') >= 0) continue;
      headers[key] = rawValue;
    }
  }
  // Cap a large or open-ended Range so the response stays below the API
  // response limit. Upstream returns a valid partial 206 for the capped span.
  if (headers.range) {
    const match = /^bytes=(\d+)-(\d*)$/i.exec(headers.range.trim());
    if (match) {
      const start = Number(match[1]);
      const end = match[2] === '' ? start + LIVE_API_MAX_RESPONSE_BYTES - 1 : Number(match[2]);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start + 1 > LIVE_API_MAX_RESPONSE_BYTES) {
        headers.range = `bytes=${start}-${start + LIVE_API_MAX_RESPONSE_BYTES - 1}`;
      }
    }
  }

  let currentMethod = method;
  let finalResponse: Response | null = null;
  const setCookies: string[] = [];
  let redirected = false;
  for (let hop = 0; hop <= LIVE_API_MAX_REDIRECTS; hop += 1) {
    let response: Response;
    try {
      response = await fetch(target, {
        method: currentMethod,
        redirect: 'manual',
        headers,
        ...(currentMethod !== 'GET' && currentMethod !== 'HEAD' && bodyBytes ? { body: bodyBytes as unknown as BodyInit } : {}),
        signal: AbortSignal.timeout(LIVE_API_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: 'network' };
    }
    for (const cookie of liveSetCookies(response)) setCookies.push(cookie.slice(0, 2000));
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to cancel.
      }
      if (!location || hop === LIVE_API_MAX_REDIRECTS) return { ok: false, error: 'redirects' };
      const next = resolveHttp(location, target);
      if (!next) return { ok: false, error: 'invalid-redirect' };
      if (isTrackerUrl(next)) return { ok: false, error: 'tracker' };
      target = next;
      redirected = true;
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        delete headers['content-type'];
      }
      continue;
    }
    finalResponse = response;
    break;
  }
  if (!finalResponse) return { ok: false, error: 'redirects' };

  const status = finalResponse.status;
  const statusText = finalResponse.statusText || '';
  const contentType = (finalResponse.headers.get('content-type') || '').trim();
  const mime = contentType ? contentType.slice(0, 200) : 'application/octet-stream';
  let bytes = new Uint8Array(0);
  if (currentMethod !== 'HEAD' && status !== 204 && status !== 205 && status !== 304) {
    const lengthHeader = Number(finalResponse.headers.get('content-length') ?? '0');
    if (Number.isFinite(lengthHeader) && lengthHeader > LIVE_API_MAX_RESPONSE_BYTES) {
      try {
        await finalResponse.body?.cancel();
      } catch {
        // Nothing to cancel.
      }
      return { ok: false, error: 'too-large' };
    }
    try {
      const buffer = await finalResponse.arrayBuffer();
      if (buffer.byteLength > LIVE_API_MAX_RESPONSE_BYTES) return { ok: false, error: 'too-large' };
      bytes = new Uint8Array(buffer);
    } catch {
      return { ok: false, error: 'read-error' };
    }
  }
  const contentRange = finalResponse.headers.get('content-range') || undefined;
  const acceptRanges = finalResponse.headers.get('accept-ranges') || undefined;
  const contentLength = finalResponse.headers.get('content-length') || undefined;
  return {
    ok: true,
    status,
    statusText,
    mime,
    url: target,
    bodyBase64: toBase64(bytes),
    redirected,
    finalMethod: currentMethod,
    ...(contentRange ? { contentRange: contentRange.slice(0, 120) } : {}),
    ...(acceptRanges ? { acceptRanges: acceptRanges.slice(0, 80) } : {}),
    ...(contentLength ? { contentLength: contentLength.slice(0, 40) } : {}),
    ...(setCookies.length > 0 ? { setCookies: setCookies.slice(0, 20) } : {}),
  };
}

const PENDING_ASSET_CACHE_TTL_MS = 5 * 60 * 1000;
const PENDING_ASSET_CACHE_LIMIT = 24;
const PENDING_ASSET_CACHE_MAX_CHARS = 1_200_000;
const MAX_PENDING_ASSET_BYTES = 3_500_000;
let pendingAssetCacheChars = 0;
const pendingAssetCache = new Map<string, { expires: number; dataUrl: string }>();

function trimPendingAssetCache(): void {
  const now = Date.now();
  for (const [key, entry] of pendingAssetCache) {
    if (entry.expires <= now) {
      pendingAssetCache.delete(key);
      pendingAssetCacheChars -= entry.dataUrl.length;
    }
  }
  while (pendingAssetCache.size > 0 && (pendingAssetCache.size >= PENDING_ASSET_CACHE_LIMIT || pendingAssetCacheChars > PENDING_ASSET_CACHE_MAX_CHARS)) {
    const oldest = pendingAssetCache.keys().next().value;
    if (oldest === undefined) break;
    const entry = pendingAssetCache.get(oldest);
    pendingAssetCache.delete(oldest);
    if (entry) pendingAssetCacheChars -= entry.dataUrl.length;
  }
}

export interface PendingAssetFetchItem {
  url: string;
  kind?: string;
}

export interface PendingAssetFetchResult {
  url: string;
  dataUrl?: string;
  error?: string;
}

export async function fetchPendingAssets(
  pageUrl: string,
  items: PendingAssetFetchItem[],
  budgetMs = 8_000,
): Promise<PendingAssetFetchResult[]> {
  const batch = items.slice(0, MAX_PENDING_ASSETS_PER_CALL);
  const batchDeadline = Date.now() + budgetMs;
  const referer = resolveHttp(pageUrl, 'https://example.com/') ?? '';
  const results = await mapLimit(batch, 8, async (item): Promise<PendingAssetFetchResult> => {
    const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
    if (!rawUrl || rawUrl.length > 2048) return { url: rawUrl, error: 'invalid' };
    if (Date.now() >= batchDeadline) return { url: rawUrl, error: 'timeout' };
    const resolved = resolveHttp(rawUrl, pageUrl);
    if (!resolved) return { url: rawUrl, error: 'invalid' };
    if (isTrackerUrl(resolved)) return { url: rawUrl, error: 'tracker' };
    if ((/^(?:js|script)$/i.test(item.kind ?? '') || /\.m?js(?:[?#]|$)/i.test(resolved)) && isOptionalLazyScript(resolved)) {
      return { url: rawUrl, error: 'optional' };
    }
    const isLargeAsset =
      MEDIA_EXT_RE.test(resolved) ||
      /\.m?js(?:[?#]|$)/i.test(resolved) ||
      /\.wasm(?:[?#]|$)/i.test(resolved) ||
      /^(?:media|js|worker|script)$/i.test(item.kind ?? '');
    const mediaLimit = isLargeAsset ? 12_000_000 : MAX_PENDING_ASSET_BYTES;
    const cachedAsset = pendingAssetCache.get(resolved);
    if (cachedAsset && cachedAsset.expires > Date.now()) {
      return { url: rawUrl, dataUrl: cachedAsset.dataUrl };
    }
    if (cachedAsset) {
      pendingAssetCache.delete(resolved);
      pendingAssetCacheChars -= cachedAsset.dataUrl.length;
    }
    const rawHint = typeof item.kind === 'string' ? item.kind : '';
    const mappedHint = rawHint === 'worker' || rawHint === 'script' ? 'js' : rawHint;
    const hint = ['css', 'js', 'image', 'font', 'icon', 'media', 'data'].includes(mappedHint)
      ? (mappedHint as ResourceKind)
      : undefined;
    const kind = /^(?:js|worker)$/i.test(rawHint)
      ? 'js'
      : /^css$/i.test(rawHint)
        ? 'css'
        : guessKind(resolved, hint);
    const isHtmlDataSeed =
      kind === 'data' && /\.(?:x?html?|shtml)(?:[?#]|$)/i.test(resolved);
    let response: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remaining = batchDeadline - Date.now();
      if (remaining <= 0) return { url: rawUrl, error: 'timeout' };
      const itemTimeout = Math.max(
        250,
        Math.min(
          isLargeAsset ? 20_000 : isHtmlDataSeed ? HTML_DATA_ASSET_TIMEOUT_MS : PACK_ASSET_TIMEOUT_MS,
          remaining,
        ),
      );
      try {
        const headers: Record<string, string> = {
          'User-Agent': USER_AGENT,
          Accept: acceptFor(kind),
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
        };
        if (referer) headers.Referer = referer;
        const next = await fetch(resolved, {
          method: 'GET',
          redirect: 'follow',
          headers,
          signal: AbortSignal.timeout(itemTimeout),
        });
        if (
          (next.status === 502 || next.status === 503 || next.status === 504) &&
          attempt === 0 &&
          batchDeadline - Date.now() > 500
        ) {
          try {
            await next.body?.cancel();
          } catch {
            // Nothing to cancel.
          }
          await new Promise((resolve) => setTimeout(resolve, 120));
          continue;
        }
        response = next;
        break;
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        if (name === 'TimeoutError' || name === 'AbortError') return { url: rawUrl, error: 'timeout' };
        if (attempt === 0 && batchDeadline - Date.now() > 500) {
          await new Promise((resolve) => setTimeout(resolve, 120));
          continue;
        }
        return { url: rawUrl, error: 'fetch-error' };
      }
    }
    if (!response || !response.ok) {
      try {
        await response?.body?.cancel();
      } catch {
        // Nothing to cancel.
      }
      return { url: rawUrl, error: `http-${response?.status ?? 0}` };
    }
    const lengthHeader = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(lengthHeader) && lengthHeader > mediaLimit) {
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to cancel.
      }
      return { url: rawUrl, error: 'too-large' };
    }
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch {
      return { url: rawUrl, error: 'read-error' };
    }
    if (buffer.byteLength > mediaLimit) return { url: rawUrl, error: 'too-large' };
    const headerMime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const mime = headerMime && headerMime !== 'application/octet-stream' ? headerMime : extensionMime(resolved) || 'application/octet-stream';
    let dataUrl = `data:${mime};base64,${toBase64(new Uint8Array(buffer))}`;
    const isScriptKind = kind === 'js' || /^(?:js|worker|script)$/i.test(rawHint) || /javascript|ecmascript/i.test(mime);
    if (isScriptKind && buffer.byteLength <= 4_000_000) {
      try {
        const text = new TextDecoder().decode(new Uint8Array(buffer));
        const guarded = guardCrossOriginFrameAccess(text);
        if (guarded !== text) {
          dataUrl = `data:${mime || 'text/javascript'};base64,${toBase64(new TextEncoder().encode(guarded))}`;
        }
      } catch {
        // Keep the original data URL if the script cannot be decoded as text.
      }
    }
    // Cache only small files, and keep the whole cache under a tight memory
    // budget. A big map of data URLs stayed in the Worker isolate and made
    // later pack calls fail with the Cloudflare 1102 memory error.
    if (dataUrl.length <= 250_000) {
      trimPendingAssetCache();
      pendingAssetCache.set(resolved, { expires: Date.now() + PENDING_ASSET_CACHE_TTL_MS, dataUrl });
      pendingAssetCacheChars += dataUrl.length;
      trimPendingAssetCache();
    }
    return { url: rawUrl, dataUrl };
  });
  return results;
}

async function hydrateSnapshotAssetsOnServer(snapshot: PageSnapshot, pageUrl: string): Promise<string> {
  const assets = snapshot.pendingAssets;
  if (!assets || assets.length === 0) return snapshot.html;
  const dataByUrl = new Map<string, string>();
  const wanted = assets.filter((asset) => asset.kind !== 'media');
  for (let index = 0; index < wanted.length; index += 8) {
    const batch = wanted.slice(index, index + 8);
    const results = await fetchPendingAssets(
      pageUrl,
      batch.map((asset) => ({ url: asset.url, kind: asset.kind })),
    );
    for (const item of results) {
      if (item && typeof item.url === 'string' && typeof item.dataUrl === 'string') {
        dataByUrl.set(item.url, item.dataUrl);
      }
    }
  }
  const pendingMap: Record<string, string> = {};
  for (const asset of assets) pendingMap[asset.token] = dataByUrl.get(asset.url) ?? 'data:,';
  const payload = JSON.stringify(pendingMap)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const boot = `<script id="wm-pending-boot">window.__wmPending=${payload};</script>`;
  let html = snapshot.html.replace(/wm-pending-(?:asset|script)-\d+/g, (token) => `data:,${token}`);
  const marker = '<script id="wm-snapshot-runtime">';
  if (html.includes(marker)) html = html.replace(marker, () => `${boot}${marker}`);
  else if (/<head(?:\s[^>]*)?>/i.test(html)) {
    html = html.replace(/<head(?:\s[^>]*)?>/i, (match) => `${match}${boot}`);
  } else {
    html = `${boot}${html}`;
  }
  return html;
}

export interface PackedFrameResponse {
  ok: boolean;
  html?: string;
  reason?: string;
}

/** Fetch and pack one frame through the Worker for a frame created after boot. */
export async function packFrameSnapshot(
  pageUrlRaw: string,
  frameUrlRaw: string,
  advanced = false,
): Promise<PackedFrameResponse> {
  const pageUrl = resolveHttp(pageUrlRaw, 'https://example.com/');
  if (!pageUrl) return { ok: false, reason: 'invalid' };
  if (!frameUrlRaw || frameUrlRaw.length > 2048) return { ok: false, reason: 'invalid' };
  if (/^(?:javascript|data|blob|about):/i.test(frameUrlRaw.trim())) return { ok: false, reason: 'invalid' };
  const frameUrl = resolveHttp(frameUrlRaw, pageUrl);
  if (!frameUrl) return { ok: false, reason: 'invalid' };
  if (isTrackerUrl(frameUrl)) return { ok: false, reason: 'tracker' };
  let response: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const next = await fetch(frameUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.4',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
          Referer: pageUrl,
          'Sec-Fetch-Dest': 'iframe',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'cross-site',
          'Sec-Fetch-User': '?1',
          'Upgrade-Insecure-Requests': '1',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if ((next.status === 502 || next.status === 503 || next.status === 504) && attempt === 0) {
        try {
          await next.body?.cancel();
        } catch {
          // Nothing to clean up.
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      response = next;
      break;
    } catch {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      return { ok: false, reason: 'fetch-error' };
    }
  }
  if (!response) return { ok: false, reason: 'fetch-error' };
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // Nothing to clean up.
    }
    return { ok: false, reason: `http-${response.status}` };
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType && !/text\/html|application\/xhtml\+xml|text\/plain/.test(contentType)) {
    try {
      await response.body?.cancel();
    } catch {
      // Nothing to clean up.
    }
    return { ok: false, reason: 'not_html' };
  }
  const lengthHeader = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(lengthHeader) && lengthHeader > 3_000_000) {
    try {
      await response.body?.cancel();
    } catch {
      // Nothing to clean up.
    }
    return { ok: false, reason: 'too_large' };
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await response.arrayBuffer();
  } catch {
    return { ok: false, reason: 'read-error' };
  }
  if (buffer.byteLength > 3_000_000) return { ok: false, reason: 'too_large' };
  const html = decodeBytes(new Uint8Array(buffer), contentType || 'text/html').replace(/\0/g, '');
  if (!/<[a-z!/]/i.test(html)) return { ok: false, reason: 'not_html' };
  if (looksLikeBotChallengeHtml(html)) return { ok: false, reason: 'blocked' };
  const finalUrl = response.url || frameUrl;
  let run = await startSnapshotFromHtml(html, finalUrl, frameUrl, advanced);
  for (let round = 0; round < 8 && run.status === 'pending'; round += 1) {
    run = await continueSnapshotPack(run.session);
  }
  if (run.status === 'pending') return { ok: false, reason: 'timeout' };
  if (!run.response.ok) return { ok: false, reason: run.response.code };
  const snapshot = run.response.snapshot;
  if (snapshot.html.length > 12_000_000) return { ok: false, reason: 'too_large' };
  const hydrated = await hydrateSnapshotAssetsOnServer(snapshot, finalUrl);
  return { ok: true, html: hydrated };
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
