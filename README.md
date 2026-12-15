# Webmapper

A visual map of the web. Enter a URL and Webmapper fetches the page on the server, draws a compact card with a small simplified rendering of it on an infinite canvas, and connects links to tags: internal links on the right in blue, external links on the left in amber. Mapping a URL shows one page and never starts a crawl on its own. Select a tag or **Expand next internal page** to fetch one page and add it to the map, or press **Crawl** to fetch same-site pages one at a time.

Live site: [webmapper-omqli6.freebuff.site](https://webmapper-omqli6.freebuff.site)

## How it works

- **Server-side reader.** A Cloudflare Worker fetches each page and turns its HTML into semantic blocks (nav, headings, paragraphs, lists, cards, images, tables, links, footer) with no iframe and no screenshot service. `worker/extract.ts` parses the document with `node-html-parser`, keeps link anchors, and returns a `PageData` model; the React client draws a compact wireframe card from those blocks and measures the real link markers to draw arrows from their positions.
- **No keys, no workarounds.** Fetching needs no API key, account, or credit card. `worker/robots.ts` checks `robots.txt` before fetching. Blocked pages, bot challenges, rate limits, private hosts, and bad URLs become calm error cards on the canvas instead of retries or bypasses.
- **Polite crawling.** Mapping shows one page. The crawl advances only after you press **Crawl**. One fetch runs at a time, with a 1.5 s, 3 s, or 5 s gap between fetches, and the map stops at 60 pages. Only same-origin links from mapped pages join the queue; external links are shown but fetched only when you select a tag.
- **Calm layout.** Each page is a 348 × 280 px card. Tags sit in compact side rails: up to eight internal tags on the right, up to eight external tags on the left. The rest sit behind **+N more**, which grows the card to show every tag. Children go one column to the right of their parent, stacked with an even gap, so cards never overlap. Connectors and arrows stay inside the local footprint; external-link connectors go around the parent card through the row and column gaps. Fit-to-view never drops below 55%, keeps the scale readable, and lets you pan instead. The scale readout appears only while you zoom.
- **Link budget.** Each page card maps up to 64 unique links, keeping a mix of internal and external links. When a page has more, the extra links are counted and noted in the inspector.
- **Front end.** Vite 8, React 19, TypeScript 7, hand-written CSS. Pan with drag, zoom with the wheel or trackpad pinch, fit to view or jump with the minimap. Hovering a tag lights its arrow. The inspector shows title, URL, status, and link counts; on narrow screens it becomes a bottom sheet.

## Project layout

- `shared/` — shared types, constants, and URL helpers.
- `worker/` — Worker entry, page fetcher, robots checker, HTML extractor.
- `src/` — React app, canvas, page renderer, inspector, styles.
- `scripts/build-worker.mjs` — bundles the Worker and writes `sites.manifest.json`.

## Local development

```sh
npm install
npm run preview:worker   # local Worker on http://127.0.0.1:8787
npm run dev              # Vite on http://localhost:3000, proxies /api to 8787
npm run build            # typecheck, client build, Worker bundle
```

Deploy with the Freebuff Sites manifest `sites.manifest.json` (entry `dist/worker.js` at module name `worker.js`, assets `dist/client`).
