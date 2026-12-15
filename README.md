# Webmapper

A visual map of the web. Enter a URL and Webmapper fetches the page on the server, draws a simplified readable copy of it on an infinite canvas, and connects every link to a labeled node: internal links on the right in blue, external links on the left in amber. Select a node or **Expand next internal page** to fetch that page and add it to the map, or let the crawl run one page at a time.

Live site: [webmapper-omqli6.freebuff.site](https://webmapper-omqli6.freebuff.site)

## How it works

- **Server-side reader.** A Cloudflare Worker fetches each page and turns its HTML into semantic blocks (nav, headings, paragraphs, lists, cards, images, tables, links, footer) with no iframe and no screenshot service. `worker/extract.ts` parses the document with `node-html-parser`, keeps link anchors, and returns a `PageData` model; the React client lays the blocks out and measures the real link elements to draw arrows at their positions.
- **No keys, no workarounds.** Fetching needs no API key, account, or credit card. `worker/robots.ts` checks `robots.txt` before fetching. Blocked pages, bot challenges, rate limits, private hosts, and bad URLs become calm error cards on the canvas instead of retries or bypasses.
- **Polite crawling.** One fetch runs at a time. Crawl speeds add a 1.5 s, 3 s, or 5 s gap between fetches. The map stops at 60 pages. Only same-origin links from mapped pages join the automatic queue; external links are shown but fetched only when selected.
- **Link budget.** Each page draws up to 64 unique links, keeping a mix of internal and external links. When a page has more, the extra links are counted and noted on the page.
- **Front end.** Vite 8, React 19, TypeScript 7, hand-written CSS. Pan with drag, zoom with the wheel or trackpad pinch, fit to view or jump with the minimap. The inspector shows title, URL, status, and link counts; on narrow screens it becomes a bottom sheet.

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
