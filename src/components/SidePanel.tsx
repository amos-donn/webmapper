import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FetchOutcome, MappedPage, PageData, PageLink } from '../../shared/types';
import { PAGE_TARGET_STEP, SITEMAP_PAGE_LIMIT } from '../../shared/types';
import { chromeUrlParts, fetchPathLabel, formatNumber, hostOf } from '../../shared/url';
import type { CrossSiteSource } from '../lib/crossLinks';
import { readTime } from '../lib/format';
import { EMPTY_PAGE_NOTE, extractedPageText, pageHasNoText } from '../lib/pageText';
import { Icon, Spinner } from './Icons';

interface BusyFetch {
  url: string;
  root: boolean;
}

interface SidePanelProps {
  page: MappedPage | null;
  isOpen: boolean;
  sources: CrossSiteSource[];
  onSelectSource: (pageId: string) => void;
  nextLink: PageLink | null;
  nextExternalLink: PageLink | null;
  fetchExternal: boolean;
  limitReached: boolean;
  pageTarget: number;
  pageCount: number;
  queueCount: number;
  busy: BusyFetch | null;
  busyCount: number;
  retrying: boolean;
  onRetryPage: (pageId: string) => void;
  lastOutcome: FetchOutcome | null;
  crawlNote: string | null;
  playing: boolean;
  sitemapRunning: boolean;
  onStopSitemap: () => void;
  onExpand: () => void;
  onOpenLink: (link: PageLink) => void;
  onOpenTools: () => void;
  onClose: () => void;
  onFindOnCanvas: (pageId: string) => void;
  fullPage: boolean;
  scriptsOff: boolean;
  onOpenFullPage: (page: MappedPage) => void;
  onInteract: (page: MappedPage) => void;
  searchHighlight: { pageId: string; linkId: number; nonce: number } | null;
}

function statusLabel(page: MappedPage): string {
  if (page.status === 'ok') return 'Mapped';
  if (page.status === 'loading') return 'Loading';
  switch (page.error?.code) {
    case 'robots':
      return 'Blocked by robots.txt';
    case 'redirects':
      return 'Too many redirects';
    case 'blocked':
      return 'Blocked by site';
    case 'not_found':
      return 'Page not found';
    case 'not_html':
      return 'Not HTML';
    case 'too_large':
      return 'Page too large';
    case 'timeout':
      return 'Timed out';
    case 'network':
      return 'Unreachable';
    case 'worker':
      return 'Worker problem';
    case 'offline':
      return 'Not saved (Offline is on)';
    default:
      return 'Not mapped';
  }
}

function cardLabelFor(page: MappedPage): string {
  const index = String(page.order + 1).padStart(2, '0');
  const parts = chromeUrlParts(page.url);
  return `Card ${index} · ${parts.host}${parts.path || '/'}`;
}

function pageExcerpt(data: PageData): string {
  const description = data.description.replace(/\s+/g, ' ').trim();
  const body = extractedPageText(data).replace(/\s+/g, ' ').trim();
  const bodyLower = body.toLowerCase();
  const descLower = description.toLowerCase();
  const parts =
    description && !bodyLower.includes(descLower.slice(0, 40)) ? [description, body] : [body || description];
  const text = parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const max = 460;
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.7 ? cut.slice(0, space) : cut).trim()}…`;
}

export function SidePanel({
  page,
  isOpen,
  sources,
  onSelectSource,
  nextLink,
  nextExternalLink,
  fetchExternal,
  limitReached,
  pageTarget,
  pageCount,
  queueCount,
  busy,
  busyCount,
  retrying,
  onRetryPage,
  lastOutcome,
  crawlNote,
  playing,
  sitemapRunning,
  onStopSitemap,
  onExpand,
  onOpenLink,
  onOpenTools,
  onClose,
  onFindOnCanvas,
  fullPage,
  scriptsOff,
  onOpenFullPage,
  onInteract,
  searchHighlight,
}: SidePanelProps) {
  const hasData = page?.status === 'ok' && Boolean(page.data);
  const sitemapUnlimited = !Number.isFinite(pageTarget);
  const restoredMissing = Boolean(
    page?.restored &&
      page.status === 'ok' &&
      page.data &&
      !page.data.renderHtml &&
      page.data.blocks.length === 0,
  );
  const scriptPage = Boolean(
    page?.status === 'ok' && page.data?.needsScripts && !restoredMissing && !scriptsOff,
  );
  const scriptCanRender = Boolean(
    page?.status === 'ok' &&
      page.data &&
      (page.data.frameBlocked === false || Boolean(page.data.scriptHtml)),
  );
  const emptyPage = Boolean(
    page?.status === 'ok' &&
      page.data &&
      !restoredMissing &&
      !scriptPage &&
      pageHasNoText(page.data),
  );
  const isBusy = busy !== null;
  const cardLabel = page ? cardLabelFor(page) : '';
  const excerpt = useMemo(
    () => (hasData && page?.data ? pageExcerpt(page.data) : ''),
    [hasData, page?.data],
  );
  const [flashOutcome, setFlashOutcome] = useState(false);
  const [flashLink, setFlashLink] = useState<{ pageId: string; linkId: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!lastOutcome || lastOutcome.status !== 'ok' || lastOutcome.kind === 'root') {
      setFlashOutcome(false);
      return;
    }
    setFlashOutcome(true);
    const timer = window.setTimeout(() => setFlashOutcome(false), 2800);
    return () => window.clearTimeout(timer);
  }, [lastOutcome]);

  const pageId = page?.id;

  // Start a newly selected page at the top of the inspector.
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [pageId]);

  useLayoutEffect(() => {
    if (!searchHighlight || !pageId || searchHighlight.pageId !== pageId) {
      setFlashLink(null);
      return;
    }
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>('.side-panel .side-link-row'),
    );
    const row = rows.find(
      (el) =>
        el.dataset.pageId === searchHighlight.pageId &&
        el.dataset.linkId === String(searchHighlight.linkId),
    );
    if (row) {
      const scroller = row.closest<HTMLElement>('.side-scroll');
      if (scroller) {
        const delta = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        scroller.scrollTop += delta;
      }
    }
    setFlashLink({ pageId: searchHighlight.pageId, linkId: searchHighlight.linkId });
    const timer = window.setTimeout(() => setFlashLink(null), 420);
    return () => window.clearTimeout(timer);
  }, [searchHighlight, pageId]);

  const externalNext = !nextLink ? nextExternalLink : null;
  const disabled = !page || !hasData || isBusy || (externalNext ? !fetchExternal : !nextLink || limitReached);
  const outcomeForPage =
    lastOutcome && page && lastOutcome.pageId === page.id ? lastOutcome : null;
  const showSuccessFlash =
    flashOutcome &&
    outcomeForPage?.status === 'ok' &&
    outcomeForPage.kind !== 'root';

  let expandLabel = 'Expand next internal page';
  let expandHint = nextLink
    ? `Next: ${nextLink.label}. Same-site links are fetched one at a time.`
    : '';

  if (page?.status === 'loading') {
    expandLabel = 'Mapping page …';
    expandHint = 'Wait for the page to finish, then expand its links.';
  } else if (isBusy) {
    expandLabel = busy.root
      ? 'Mapping page …'
      : busyCount > 1
        ? `Fetching ${busyCount} pages …`
        : `Fetching ${fetchPathLabel(busy.url)} …`;
    expandHint =
      busyCount > 1
        ? 'Pages are being read together. Expand unlocks when they finish.'
        : 'One page is being read. Expand unlocks when it finishes.';
  } else if (showSuccessFlash && outcomeForPage) {
    expandLabel = `Mapped ${outcomeForPage.title || fetchPathLabel(outcomeForPage.url)}`;
    expandHint = `${formatNumber(outcomeForPage.linksFound ?? 0)} links found.`;
  } else if (page && hasData) {
    if (!nextLink && externalNext) {
      if (fetchExternal) {
        expandLabel = 'Fetch external links';
        expandHint = `Next: ${externalNext.label}. Fetched one at a time into its own site cluster.`;
      } else {
        expandLabel = 'All internal links mapped';
        expandHint =
          'Every same-site link on this page already has a panel. Turn on “Fetch external links too” in Settings to fetch its external links.';
      }
    } else if (limitReached) {
      expandLabel = `Card limit reached (${formatNumber(pageTarget)})`;
      expandHint = `Select Load ${PAGE_TARGET_STEP} more or raise the card limit per site to keep going.`;
    } else if (!nextLink) {
      expandLabel = 'All links mapped';
      expandHint = 'Every link on this page already has a panel.';
    } else if (isBusy) {
      expandLabel = 'Reading a page…';
      expandHint = 'One page is being read. Expand unlocks when it finishes.';
    }
  }

  let progressLine: string | null = null;
  if (sitemapRunning) {
    progressLine = null;
  } else if (busy) {
    progressLine = busy.root
      ? 'Mapping the page. Links are counted when it arrives.'
      : busyCount > 1
        ? `Fetching ${busyCount} pages … links are counted when each page arrives.`
        : `Fetching ${fetchPathLabel(busy.url)} … links are counted when the page arrives.`;
  } else if (lastOutcome) {
    if (lastOutcome.status === 'ok') {
      const name = lastOutcome.title || fetchPathLabel(lastOutcome.url);
      progressLine = `${name} — ${formatNumber(lastOutcome.linksFound ?? 0)} links found.`;
    } else {
      const name = fetchPathLabel(lastOutcome.url);
      progressLine = `Could not fetch ${name}: ${lastOutcome.reason ?? 'fetch failed'}.`;
    }
  }

  const sortedLinks = useMemo(
    () =>
      page?.data
        ? [...page.data.links].sort((a, b) => a.number - b.number || a.id - b.id)
        : [],
    [page?.data],
  );

  return (
    <aside
      className={`side-panel${isOpen && page ? ' is-open' : ''}${page ? '' : ' is-empty'}`}
      aria-label="Page inspector"
      data-card-label={cardLabel || undefined}
    >
      <div className="sheet-handle" aria-hidden="true" />
      {page ? (
        <>
          <div className="side-head">
            <div className="side-head-label">
              <span className="eyebrow">Selected page</span>
              <span className="side-card-label">{cardLabel}</span>
            </div>
            <button type="button" className="icon-btn side-close" onClick={onClose} aria-label="Close inspector">
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className="side-scroll" ref={scrollRef}>
            <div className="side-status-row">
              <span className={`status-pill ${page.status === 'ok' ? 'is-ok' : page.status === 'loading' ? 'is-loading' : 'is-error'}`}>
                <span className="status-bullet" aria-hidden="true" />
                {statusLabel(page)}
              </span>
              <span className="side-time">Read at {readTime(page.fetchedAt)}</span>
            </div>
            {page.callsUsed != null && page.status !== 'loading' ? (
              <p className="side-calls" data-page-calls={page.callsUsed}>
                This page used {formatNumber(page.callsUsed)}{' '}
                {page.callsUsed === 1 ? 'call' : 'calls'}
                {page.status === 'error' ? ' before it stopped.' : '.'}
              </p>
            ) : null}

            <h2 className="side-title">
              {page.status === 'ok' && page.data
                ? page.data.title
                : page.status === 'loading'
                  ? `Reading ${hostOf(page.url)}`
                  : statusLabel(page)}
            </h2>
            {scriptPage ? (
              <>
                <p className="side-empty-note" data-empty-note="inspector">
                  {scriptCanRender ? 'Runs scripts in a sandboxed frame' : 'Needs scripts'}
                </p>
                <p
                  className="side-reason"
                  data-reason-line={scriptCanRender ? 'script-frame' : 'script-fallback'}
                >
                  {scriptCanRender
                    ? 'The card shows the page in a sandboxed frame. Links are added when the browser allows.'
                    : 'Needs scripts, cannot render here. Open the page in a new tab to read it.'}
                </p>
              </>
            ) : emptyPage ? (
              <>
                <p className="side-empty-note" data-empty-note="inspector">
                  {EMPTY_PAGE_NOTE}
                </p>
                <p className="side-reason" data-reason-line="empty">
                  The map reads the page HTML only.
                </p>
              </>
            ) : null}
            {page.status === 'loading' ? (
              <p className="side-reason" data-reason-line="loading">
                Fetching the HTML and finding its links.
              </p>
            ) : null}
            {page.status === 'error' && page.error ? (
              <p className="side-reason" data-reason-line="error">
                The map could not reach this page. {page.error.message}
              </p>
            ) : null}
            <div className="side-url" title={page.url}>
              {page.url}
            </div>

            <div className="side-actions">
              <a
                className="btn-text-open"
                href={page.url}
                target="_blank"
                rel="noopener noreferrer"
                data-open-page="inspector"
              >
                <span>Open page ↗</span>
              </a>
              <button type="button" className="btn-ghost" onClick={() => onFindOnCanvas(page.id)}>
                <Icon name="fit" size={13} />
                <span>Find on canvas</span>
              </button>
              {page.status === 'ok' ? (
                <button
                  type="button"
                  className="btn-ghost side-interact-btn"
                  onClick={() => onInteract(page)}
                  data-interact-from-inspector="true"
                  title="Run a packed offline snapshot of this page"
                >
                  <Icon name="play" size={13} />
                  <span>Interact</span>
                </button>
              ) : null}
              {fullPage ? (
                <button
                  type="button"
                  className="btn-ghost side-full-page-btn"
                  onClick={() => onOpenFullPage(page)}
                  data-full-page-from-inspector="true"
                  title="Read this whole page in a scrollable viewer"
                >
                  <Icon name="scroll" size={13} />
                  <span>Read full page</span>
                </button>
              ) : null}
            </div>

            {sources.length > 0 ? (
              <div
                className="side-sources"
                data-cross-sources="true"
                data-source-count={sources.length}
              >
                <div className="side-rule" />
                <span className="eyebrow">
                  {sources.length === 1 ? 'Source page' : 'Source pages'} · linked from
                </span>
                <ul
                  className="side-source-list"
                  aria-label={`Source pages that link to ${cardLabel}`}
                >
                  {sources.map((source) => {
                    const src = source.page;
                    const srcParts = chromeUrlParts(src.url);
                    const srcTitle = src.data?.title || srcParts.host;
                    const first = source.links[0];
                    return (
                      <li key={src.id}>
                        <button
                          type="button"
                          className="side-source-row"
                          data-source-page-id={src.id}
                          data-source-url={src.url}
                          data-source-site={srcParts.host}
                          title={`Show ${srcTitle} on the canvas`}
                          onClick={() => onSelectSource(src.id)}
                        >
                          <span className="side-source-card">{cardLabelFor(src)}</span>
                          <span className="side-source-title">{srcTitle}</span>
                          {first ? (
                            <span className="side-source-link">
                              Via link {first.number}: {first.label}
                              {source.links.length > 1
                                ? ` · +${source.links.length - 1} more`
                                : ''}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}

            {excerpt ? (
              <div className="side-content" data-page-content="true">
                <div className="side-rule" />
                <span className="eyebrow">Page content</span>
                <p className="side-excerpt">{excerpt}</p>
              </div>
            ) : null}

            {sitemapRunning ? (
              <div className="sitemap-progress" role="status" aria-live="polite" data-sitemap-panel="true">
                <div className="sitemap-progress-head">
                  <span className="sitemap-progress-title">
                    <Spinner size={12} />
                    Sitemap running
                  </span>
                  <button
                    type="button"
                    className="btn-stop-run"
                    onClick={onStopSitemap}
                    data-sitemap-stop="true"
                  >
                    Stop
                  </button>
                </div>
                {!sitemapUnlimited ? (
                  <div className="sitemap-progress-track" aria-hidden="true">
                    <span
                      style={{
                        width: `${Math.min(100, Math.round((pageCount / SITEMAP_PAGE_LIMIT) * 100))}%`,
                      }}
                    />
                  </div>
                ) : null}
                <div className={`sitemap-progress-meta${sitemapUnlimited ? ' is-unlimited' : ''}`}>
                  <span>
                    {sitemapUnlimited
                      ? `${formatNumber(pageCount)} pages mapped · no page limit`
                      : `${formatNumber(pageCount)} of ${formatNumber(SITEMAP_PAGE_LIMIT)} page safety limit`}
                  </span>
                  <span>{formatNumber(queueCount)} internal links queued</span>
                </div>
                <div className="sitemap-progress-sub">
                  {busyCount > 0
                    ? `Reading ${busyCount} ${busyCount === 1 ? 'page' : 'pages'} now.`
                    : 'Choosing the next internal pages.'}
                </div>
              </div>
            ) : null}

            <div className="side-rule" />

            <div className="counts" aria-label="Link counts">
              <div className="count-row is-internal">
                <div className="count-label">
                  <span className="count-swatch" aria-hidden="true">
                    <Icon name="internal" size={13} />
                  </span>
                  <span>Internal links</span>
                </div>
                <div className="count-value">{page.data ? formatNumber(page.data.counts.internal) : '—'}</div>
              </div>
              <div className="count-row is-external">
                <div className="count-label">
                  <span className="count-swatch" aria-hidden="true">
                    <Icon name="external" size={13} />
                  </span>
                  <span>External links</span>
                </div>
                <div className="count-value">{page.data ? formatNumber(page.data.counts.external) : '—'}</div>
              </div>
            </div>

            {page.data && page.data.counts.hidden > 0 ? (
              <p className="side-note">
                Arrows cover the first {formatNumber(page.data.counts.mapped)} links.{' '}
                {formatNumber(page.data.counts.hidden)} more are counted but not drawn.
              </p>
            ) : null}
            {!page.data ? (
              <p className="side-note">No HTML was read for this page, so there are no link counts.</p>
            ) : null}

            <div className="side-rule" />

            {hasData ? (
              <>
                <button
                  type="button"
                  className={`btn-expand${showSuccessFlash ? ' is-success' : ''}`}
                  onClick={onExpand}
                  disabled={disabled || showSuccessFlash}
                  title={expandLabel}
                >
                  {isBusy ? (
                    <Spinner size={15} />
                  ) : showSuccessFlash ? (
                    <Icon name="check" size={15} />
                  ) : (
                    <Icon name="arrowRight" size={15} />
                  )}
                  <span className="btn-expand-label">{expandLabel}</span>
                </button>
                <p className="side-hint">{expandHint}</p>
                {!isBusy && !showSuccessFlash && !nextLink && externalNext && !fetchExternal ? (
                  <button
                    type="button"
                    className="btn-ghost side-tools-link"
                    onClick={onOpenTools}
                    data-open-tools="true"
                  >
                    Open Settings
                  </button>
                ) : null}
              </>
            ) : (
              <>
                <button type="button" className="btn-expand is-failed" disabled title={statusLabel(page)}>
                  <Icon name="alert" size={15} />
                  <span className="btn-expand-label">
                    Failed: {outcomeForPage?.reason ?? statusLabel(page)}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn-ghost side-retry-btn"
                  onClick={() => onRetryPage(page.id)}
                  disabled={retrying}
                  data-retry-page="true"
                  data-retry-inspector="true"
                >
                  {retrying ? <Spinner size={13} /> : <Icon name="retry" size={13} />}
                  <span>{retrying ? 'Trying again…' : 'Try again'}</span>
                </button>
                <p className="side-hint">
                  Error cards stay on the canvas so you can see where a link stopped.
                </p>
              </>
            )}

            {progressLine ? (
              <p
                className={`fetch-line${isBusy ? ' is-busy' : lastOutcome?.status === 'error' ? ' is-error' : ' is-ok'}`}
                role="status"
                aria-live="polite"
              >
                {progressLine}
              </p>
            ) : null}

            {crawlNote ? (
              <p className="crawl-stop-line" role="status">
                {crawlNote}
              </p>
            ) : null}

            {playing ? (
              <p className="side-hint side-hint-quiet">
                Crawl is running. Expand pauses it and fetches one page by hand.
              </p>
            ) : null}
            {sitemapRunning ? (
              <p className="side-hint side-hint-quiet">
                {sitemapUnlimited
                  ? 'Sitemap follows internal links only in this scope and has no page limit.'
                  : `Sitemap follows internal links only in this scope and stops at ${SITEMAP_PAGE_LIMIT} pages.`}
              </p>
            ) : null}

            {page.data && page.data.links.length > 0 ? (
              <>
                <div className="side-rule" />
                <span className="eyebrow">Links on {cardLabel}</span>
                <ul
                  className="side-link-list"
                  aria-label={`Links on ${cardLabel}`}
                  data-card-label={cardLabel}
                >
                  {sortedLinks.map((link) => (
                    <li
                      key={link.id}
                      className={`side-link-row is-${link.external ? 'external' : 'internal'}${
                        flashLink?.pageId === page.id && flashLink.linkId === link.id
                          ? ' is-search-flash'
                          : ''
                      }`}
                      data-page-id={page.id}
                      data-link-id={link.id}
                      data-link-number={link.number}
                      data-card-label={cardLabel}
                      role="button"
                      tabIndex={0}
                      aria-label={`${link.external ? 'Fetch external link' : 'Open link'} ${link.number}: ${link.label}`}
                      title={`${link.label} — ${link.url}`}
                      onClick={() => onOpenLink(link)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onOpenLink(link);
                        }
                      }}
                    >
                      <span className="side-link-num" aria-hidden="true">
                        {link.number}
                      </span>
                      <span className="side-link-text">
                        <span className="side-link-label">{link.label}</span>
                        <span className="side-link-url">{link.url}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        </>
      ) : (
        <div className="inspector-empty">
          <span className="eyebrow">Inspector</span>
          <p>Select a page on the canvas to see its title, address, and link counts.</p>
          <div className="legend-list">
            <span className="legend-item is-internal">
              <Icon name="internal" size={13} />
              Internal link
            </span>
            <span className="legend-item is-external">
              <Icon name="external" size={13} />
              External link
            </span>
          </div>
          <p className="inspector-tip">
            Internal nodes stay on the same site. External nodes go to other sites and are fetched when
            you select them, or during Crawl when “Fetch external links too” is on.
          </p>
        </div>
      )}
    </aside>
  );
}
