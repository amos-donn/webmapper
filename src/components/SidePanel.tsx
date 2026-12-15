import type { MappedPage, PageLink } from '../../shared/types';
import { formatNumber } from '../../shared/url';
import { Icon, Spinner } from './Icons';

interface SidePanelProps {
  page: MappedPage | null;
  isOpen: boolean;
  nextLink: PageLink | null;
  limitReached: boolean;
  busy: boolean;
  playing: boolean;
  onExpand: () => void;
  onClose: () => void;
  onFindOnCanvas: (pageId: string) => void;
}

function statusLabel(page: MappedPage): string {
  if (page.status === 'ok') return 'Mapped';
  switch (page.error?.code) {
    case 'robots':
      return 'Blocked by robots.txt';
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
    default:
      return 'Not mapped';
  }
}

function readTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(date);
}

export function SidePanel({
  page,
  isOpen,
  nextLink,
  limitReached,
  busy,
  playing,
  onExpand,
  onClose,
  onFindOnCanvas,
}: SidePanelProps) {
  const hasData = page?.status === 'ok' && Boolean(page.data);
  const disabled = !page || !hasData || !nextLink || limitReached || busy;

  let expandLabel = 'Expand next internal page';
  let expandHint = nextLink
    ? `Next: ${nextLink.nodeLabel}. Same-site links are fetched one at a time.`
    : '';

  if (page && hasData) {
    if (limitReached) {
      expandLabel = 'Page limit reached (60)';
      expandHint = 'Start a new map to fetch more than 60 pages.';
    } else if (!nextLink) {
      expandLabel = 'All internal links mapped';
      expandHint = 'Every same-site link on this page already has a panel.';
    } else if (busy) {
      expandLabel = 'Reading a page…';
      expandHint = 'One page is being read. Expand unlocks when it finishes.';
    }
  }

  return (
    <aside
      className={`side-panel${isOpen && page ? ' is-open' : ''}${page ? '' : ' is-empty'}`}
      aria-label="Page inspector"
    >
      <div className="sheet-handle" aria-hidden="true" />
      {page ? (
        <>
          <div className="side-head">
            <span className="eyebrow">Selected page</span>
            <button type="button" className="icon-btn side-close" onClick={onClose} aria-label="Close inspector">
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className="side-scroll">
            <div className="side-status-row">
              <span className={`status-pill ${page.status === 'ok' ? 'is-ok' : 'is-error'}`}>
                <span className="status-bullet" aria-hidden="true" />
                {statusLabel(page)}
              </span>
              <span className="side-time">Read {readTime(page.fetchedAt)}</span>
            </div>

            <h2 className="side-title">
              {page.status === 'ok' && page.data ? page.data.title : statusLabel(page)}
            </h2>
            <div className="side-url" title={page.url}>
              {page.url}
            </div>

            {page.status === 'error' && page.error ? (
              <p className="side-error">{page.error.message}</p>
            ) : null}

            <div className="side-actions">
              <a className="btn-ghost" href={page.url} target="_blank" rel="noopener noreferrer">
                <Icon name="external" size={13} />
                <span>Open page</span>
              </a>
              <button type="button" className="btn-ghost" onClick={() => onFindOnCanvas(page.id)}>
                <Icon name="fit" size={13} />
                <span>Find on canvas</span>
              </button>
            </div>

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
                <button type="button" className="btn-expand" onClick={onExpand} disabled={disabled}>
                  {busy && nextLink && !limitReached ? (
                    <Spinner size={15} />
                  ) : (
                    <Icon name="arrowRight" size={15} />
                  )}
                  <span>{expandLabel}</span>
                </button>
                <p className="side-hint">{expandHint}</p>
                {playing ? (
                  <p className="side-hint side-hint-quiet">
                    Crawl is running. Expand pauses it and fetches one page by hand.
                  </p>
                ) : null}
              </>
            ) : (
              <p className="side-hint">
                Error cards stay on the canvas so you can see where a link stopped.
              </p>
            )}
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
            Internal nodes stay on the same site. External nodes go to other sites and are fetched only
            when you select them.
          </p>
        </div>
      )}
    </aside>
  );
}
