export const SCROLL_FRAME_SOURCE = 'webmapper-scroll-frame';
export const FULL_PAGE_FRAME_SOURCE = 'webmapper-fullpage-frame';

const INERT_STYLE_RE = /<style id="wm-render-inert">[\s\S]*?<\/style>/i;

const SCROLL_STYLE =
  `<style id="wm-scroll-view">` +
  `:root{color-scheme:light only!important;}` +
  `html{color-scheme:light only!important;background-color:#fff!important;` +
  `height:auto!important;min-height:0!important;overflow-x:hidden!important;` +
  `overflow-y:visible!important;scrollbar-width:none!important;}` +
  `html::-webkit-scrollbar{display:none!important;}` +
  `body{pointer-events:none!important;-webkit-user-select:none!important;user-select:none!important;` +
  `height:auto!important;min-height:0!important;overflow:visible!important;}` +
  `a,button,input,select,textarea,label,summary{pointer-events:none!important;cursor:default!important;}` +
  `*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important;}` +
  `</style>`;

// The bridge runs in an opaque-origin sandbox (allow-scripts only). Page
// scripts are already stripped by the worker, so this is the only script; it
// reports the full document height so the parent can size the iframe tall
// enough to scroll the whole page without clipping.
const SCROLL_BRIDGE =
  `<script>(function(){` +
  `function measure(){var d=document.documentElement,b=document.body;` +
  `var h=Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0,b?b.offsetHeight:0);` +
  `return Math.min(60000,Math.max(120,Math.ceil(h)));}` +
  `var last=-1;function send(){var h=measure();if(Math.abs(h-last)<2)return;last=h;` +
  `try{parent.postMessage({source:'${SCROLL_FRAME_SOURCE}',height:h},'*');}catch(e){}}` +
  `function start(){send();try{var ro=new ResizeObserver(send);` +
  `if(document.documentElement)ro.observe(document.documentElement);` +
  `if(document.body)ro.observe(document.body);}catch(e){}` +
  `window.addEventListener('load',send);window.addEventListener('resize',send);` +
  `var n=0;var timer=setInterval(function(){send();if(++n>14)clearInterval(timer);},200);}` +
  `if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',start);}else{start();}` +
  `})();</script>`;

function insertBeforeClosingTag(html: string, tag: 'head' | 'body', snippet: string): string | null {
  const re = new RegExp(`</${tag}\\s*>`, 'i');
  if (!re.test(html)) return null;
  return html.replace(re, (match) => `${snippet}${match}`);
}

// Read-only snapshot pages scroll inside their frame, so report the frame's own
// scroll state to the Map full-page viewer for the scroll cue.
const SNAPSHOT_SCROLL_BRIDGE =
  `<script>(function(){` +
  `function send(){var d=document.documentElement,b=document.body;var h=0;` +
  `try{h=Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0,b?b.offsetHeight:0);}catch(e){}` +
  `var view=window.innerHeight||(d?d.clientHeight:0)||0;` +
  `var top=window.scrollY||window.pageYOffset||(d?d.scrollTop:0)||(b?b.scrollTop:0)||0;` +
  `var canScroll=h>view+8;var atBottom=canScroll&&top+view>=h-10;` +
  `try{parent.postMessage({source:'${FULL_PAGE_FRAME_SOURCE}',type:'metrics',canScroll:canScroll,atBottom:atBottom,height:Math.ceil(h)},'*');}catch(e){}}` +
  `var n=0;var timer=setInterval(function(){send();if(++n>40)clearInterval(timer);},250);` +
  `window.addEventListener('scroll',send,true);window.addEventListener('resize',send);window.addEventListener('load',send);` +
  `try{var ro=new ResizeObserver(send);if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}catch(e){}` +
  `if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',send);}else{send();}` +
  `})();</script>`;

/** Add the read-only scroll bridge to a packed snapshot HTML document. */
export function withSnapshotScrollBridge(html: string): string {
  if (!html) return html;
  let out = html;
  const marker = '<script id="wm-snapshot-runtime">';
  const startScroll = '<script>window.__wmStartScrollOnly=true;</script>';
  if (out.includes(marker)) out = out.replace(marker, `${startScroll}${marker}`);
  else if (/<head(?:\s[^>]*)?>/i.test(out)) out = out.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${startScroll}`);
  else out = `${startScroll}${out}`;
  const at = out.toLowerCase().lastIndexOf('</body>');
  if (at >= 0) return `${out.slice(0, at)}${SNAPSHOT_SCROLL_BRIDGE}${out.slice(at)}`;
  return `${out}${SNAPSHOT_SCROLL_BRIDGE}`;
}

/** Turn a cleaned renderHtml snapshot into a read-only, full-height page. */
export function toScrollableHtml(renderHtml: string): string {
  if (!renderHtml) return '';
  let out = renderHtml;
  if (INERT_STYLE_RE.test(out)) {
    out = out.replace(INERT_STYLE_RE, SCROLL_STYLE);
  } else {
    out = insertBeforeClosingTag(out, 'head', SCROLL_STYLE) ?? `${SCROLL_STYLE}${out}`;
  }
  out = insertBeforeClosingTag(out, 'body', SCROLL_BRIDGE) ?? `${out}${SCROLL_BRIDGE}`;
  return out;
}
