import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { MappedPage } from '../../shared/types';
import { hostOf, siteDomain } from '../../shared/url';
import { siteGroups } from '../lib/sites';
import { Icon, Spinner } from './Icons';

interface CompactViewProps {
  pages: MappedPage[];
  selectedId: string | null;
  linksOn: boolean;
  onToggleLinks: () => void;
  onSelectPage: (id: string) => void;
  notice: string | null;
  onDismissNotice: () => void;
}

interface InfoState {
  pageId: string;
  left: number;
  top: number;
  touch: boolean;
}

function pageLabel(page: MappedPage): string {
  if (page.status === 'ok' && page.data?.title) return page.data.title;
  if (page.status === 'loading') return `Reading ${hostOf(page.url)}`;
  if (page.status === 'error') return hostOf(page.url);
  return hostOf(page.url);
}

function pagePath(page: MappedPage): string {
  try {
    const url = new URL(page.url);
    return `${url.pathname || '/'}${url.search}`;
  } catch {
    return '/';
  }
}

function linkCounts(page: MappedPage): { internal: number; external: number; total: number; mapped: number } {
  const counts = page.data?.counts;
  if (!counts) return { internal: 0, external: 0, total: 0, mapped: 0 };
  return {
    internal: counts.internal,
    external: counts.external,
    total: counts.total,
    mapped: counts.mapped,
  };
}

const CompactThumb = memo(function CompactThumb({
  page,
  selected,
  linksOn,
  onHover,
  onLeave,
  onFocus,
  onBlur,
  onSelect,
  onTouch,
}: {
  page: MappedPage;
  selected: boolean;
  linksOn: boolean;
  onHover: (page: MappedPage, element: HTMLElement, touch: boolean) => void;
  onLeave: (pageId: string) => void;
  onFocus: (page: MappedPage, element: HTMLElement) => void;
  onBlur: (pageId: string) => void;
  onSelect: (id: string) => void;
  onTouch: () => void;
}) {
  const counts = linkCounts(page);
  const title = pageLabel(page);
  const data = page.status === 'ok' ? page.data : undefined;
  const visiblePreview = useMemo(
    () =>
      data && linksOn
        ? [...data.links].sort((a, b) => a.number - b.number || a.id - b.id).slice(0, 3)
        : [],
    [data, linksOn],
  );

  return (
    <button
      type="button"
      className={`compact-thumb${selected ? ' is-selected' : ''}${
        page.status === 'error' ? ' is-error' : ''
      }${page.status === 'loading' ? ' is-loading' : ''}`}
      data-compact-thumb="true"
      data-page-id={page.id}
      data-page-status={page.status}
      data-card-number={page.order + 1}
      aria-pressed={selected}
      aria-label={`${title}. ${page.url}. Open page panel.`}
      onPointerEnter={(event) => {
        if (event.pointerType === 'touch') return;
        onHover(page, event.currentTarget, false);
      }}
      onPointerLeave={() => onLeave(page.id)}
      onFocus={(event: FocusEvent<HTMLButtonElement>) => onFocus(page, event.currentTarget)}
      onBlur={() => onBlur(page.id)}
      onPointerDown={(event: ReactPointerEvent<HTMLButtonElement>) => {
        if (event.pointerType === 'touch') onTouch();
      }}
      onClick={(event) => {
        onHover(page, event.currentTarget, true);
        onSelect(page.id);
      }}
    >
      <span className="compact-thumb-frame" aria-hidden="true">
        {page.status === 'loading' ? (
          <span className="compact-thumb-loading">
            <Spinner size={16} />
            <span>Reading {hostOf(page.url)}</span>
          </span>
        ) : page.status === 'error' ? (
          <span className="compact-thumb-error">
            <Icon name="alert" size={18} />
            <span>Could not read this page</span>
            <em>{page.error?.message ?? 'The page did not load.'}</em>
          </span>
        ) : (
          <span className="compact-thumb-page">
            <span className="ct-nav">
              <span className="ct-brand" />
              <span className="ct-nav-item" />
              <span className="ct-nav-item" />
              <span className="ct-nav-item is-short" />
            </span>
            <span className="ct-title">{title}</span>
            <span className="ct-line" />
            <span className="ct-line is-medium" />
            <span className="ct-line is-short" />
            <span className="ct-preview-links">
              {visiblePreview.map((link) => (
                <span
                  key={link.id}
                  className={`ct-preview-link ${
                    link.external || siteDomain(link.url) !== siteDomain(page.url)
                      ? 'is-external'
                      : 'is-internal'
                  }`}
                  style={{ width: `${Math.min(92, 34 + link.label.length * 4)}%` }}
                />
              ))}
              {visiblePreview.length === 0 ? (
                <>
                  <span className="ct-preview-bar" />
                  <span className="ct-preview-bar is-short" />
                </>
              ) : null}
            </span>
            <span className="ct-foot">
              <span className="ct-foot-bar" />
              <span className="ct-foot-bar is-short" />
            </span>
          </span>
        )}
      </span>

      <span className="compact-thumb-meta">
        <span className="compact-thumb-title">{title}</span>
        <span className="compact-thumb-url">
          <span className="compact-thumb-host">{hostOf(page.url)}</span>
          <span className="compact-thumb-path">{pagePath(page)}</span>
        </span>
      </span>

      {linksOn && page.status === 'ok' ? (
        <span className="compact-thumb-links" data-compact-links="on">
          <span
            className="compact-link-chip is-internal"
            data-compact-link-chip="internal"
            title={`${counts.internal} internal ${counts.internal === 1 ? 'link' : 'links'}`}
          >
            <Icon name="internal" size={11} />
            {counts.internal}
          </span>
          <span
            className="compact-link-chip is-external"
            data-compact-link-chip="external"
            title={`${counts.external} cross-site ${counts.external === 1 ? 'link' : 'links'}`}
          >
            <Icon name="external" size={11} />
            {counts.external}
          </span>
        </span>
      ) : null}
      {selected ? (
        <span className="compact-thumb-selected-dot" aria-hidden="true" />
      ) : null}
    </button>
  );
});

export function CompactView({
  pages,
  selectedId,
  linksOn,
  onToggleLinks,
  onSelectPage,
  notice,
  onDismissNotice,
}: CompactViewProps) {
  const groups = useMemo(() => siteGroups(pages), [pages]);
  const [info, setInfo] = useState<InfoState | null>(null);
  const infoTimerRef = useRef<number | null>(null);
  const touchRef = useRef(false);
  const infoPage = info ? pages.find((page) => page.id === info.pageId) ?? null : null;

  useEffect(
    () => () => {
      if (infoTimerRef.current !== null) window.clearTimeout(infoTimerRef.current);
    },
    [],
  );

  const placeInfo = useCallback((element: HTMLElement): { left: number; top: number } => {
    const rect = element.getBoundingClientRect();
    const height = 156;
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const width = viewportW <= 700 ? Math.min(264, viewportW - 20) : 284;
    let left = rect.left + rect.width / 2 - width / 2;
    left = Math.max(10, Math.min(viewportW - width - 10, left));
    let top = rect.top - height - 10;
    if (top < 10) top = Math.min(viewportH - height - 10, rect.bottom + 10);
    return { left, top };
  }, []);

  const showInfo = useCallback(
    (page: MappedPage, element: HTMLElement, touch: boolean) => {
      if (touchRef.current) return;
      const position = placeInfo(element);
      setInfo({ pageId: page.id, ...position, touch });
      if (infoTimerRef.current !== null) {
        window.clearTimeout(infoTimerRef.current);
        infoTimerRef.current = null;
      }
      if (touch) {
        setInfo({ pageId: page.id, ...position, touch: true });
        infoTimerRef.current = window.setTimeout(() => {
          infoTimerRef.current = null;
          setInfo((current) => (current?.pageId === page.id ? null : current));
        }, 3200);
      }
    },
    [placeInfo],
  );

  const handleHover = useCallback(
    (page: MappedPage, element: HTMLElement, isClick: boolean) => {
      if (!isClick) touchRef.current = false;
      if (isClick) {
        if (!touchRef.current) {
          const position = placeInfo(element);
          setInfo({ pageId: page.id, ...position, touch: false });
        } else {
          const position = placeInfo(element);
          setInfo({ pageId: page.id, ...position, touch: true });
          if (infoTimerRef.current !== null) window.clearTimeout(infoTimerRef.current);
          infoTimerRef.current = window.setTimeout(() => {
            infoTimerRef.current = null;
            setInfo((current) => (current?.pageId === page.id ? null : current));
          }, 3200);
        }
        return;
      }
      showInfo(page, element, false);
    },
    [placeInfo, showInfo],
  );

  const handleLeave = useCallback((pageId: string) => {
    if (touchRef.current) return;
    setInfo((current) => (current && current.pageId === pageId ? null : current));
  }, []);

  const handleFocus = useCallback(
    (page: MappedPage, element: HTMLElement) => {
      const position = placeInfo(element);
      setInfo({ pageId: page.id, left: position.left, top: position.top, touch: false });
    },
    [placeInfo],
  );

  const handleBlur = useCallback((pageId: string) => {
    setInfo((current) => (current && current.pageId === pageId && !current.touch ? null : current));
  }, []);

  const handleSelect = useCallback(
    (id: string) => {
      if (infoTimerRef.current !== null) {
        window.clearTimeout(infoTimerRef.current);
        infoTimerRef.current = null;
      }
      setInfo(null);
      onSelectPage(id);
    },
    [onSelectPage],
  );

  const handleTouch = useCallback(() => {
    touchRef.current = true;
  }, []);

  return (
    <div
      className="compact-view"
      data-compact-view="true"
      data-compact-links-state={linksOn ? 'on' : 'off'}
    >
      <div className="compact-bar">
        <div className="compact-bar-info">
          <span className="eyebrow">Compact view</span>
          <span className="compact-summary">
            {pages.length} {pages.length === 1 ? 'page' : 'pages'} · {groups.length}{' '}
            {groups.length === 1 ? 'site' : 'sites'}
          </span>
        </div>
        <button
          type="button"
          className={`compact-links-toggle${linksOn ? ' is-on' : ''}`}
          onClick={onToggleLinks}
          aria-pressed={linksOn}
          data-compact-links-toggle="true"
          title={linksOn ? 'Hide internal and cross-site link arrows' : 'Show internal and cross-site link arrows'}
        >
          <Icon name="internal" size={13} />
          <span>Links {linksOn ? 'on' : 'off'}</span>
        </button>
      </div>

      <div className="compact-scroll">
        {groups.map((group) => (
          <section
            key={group.site}
            className="compact-site"
            data-compact-site={group.site}
            aria-label={`${group.site}, ${group.pages.length} pages`}
          >
            <div className="compact-site-head">
              <span className="compact-site-name">{group.site}</span>
              <span className="compact-site-count">
                {group.pages.length} {group.pages.length === 1 ? 'page' : 'pages'}
              </span>
            </div>
            <div className="compact-grid">
              {group.pages.map((page) => (
                <CompactThumb
                  key={page.id}
                  page={page}
                  selected={page.id === selectedId}
                  linksOn={linksOn}
                  onHover={handleHover}
                  onLeave={handleLeave}
                  onFocus={handleFocus}
                  onBlur={handleBlur}
                  onSelect={handleSelect}
                  onTouch={handleTouch}
                />
              ))}
            </div>
          </section>
        ))}
      </div>

      {infoPage && info ? (
        <div
          className="compact-info"
          role="tooltip"
          data-compact-info="true"
          data-info-page-id={infoPage.id}
          style={
            {
              left: info.left,
              top: info.top,
            } as CSSProperties
          }
        >
          <div className="compact-info-title">{pageLabel(infoPage)}</div>
          <div className="compact-info-url">{infoPage.url}</div>
          <div className="compact-info-site">
            <span className="compact-info-label">Site</span>
            <span>{siteDomain(infoPage.url)}</span>
          </div>
          <div className="compact-info-counts">
            <span className="compact-info-label">Links</span>
            {infoPage.status === 'loading' ? (
              <span>Loading…</span>
            ) : infoPage.status === 'error' || !infoPage.data ? (
              <span>No links read</span>
            ) : (
              <>
                <span className="compact-info-count is-internal">
                  {linkCounts(infoPage).internal} internal
                </span>
                <span className="compact-info-count is-external">
                  {linkCounts(infoPage).external} cross-site
                </span>
                <span className="compact-info-count">
                  {linkCounts(infoPage).total} total
                </span>
              </>
            )}
          </div>
        </div>
      ) : null}

      {notice ? (
        <div className="canvas-notice compact-notice" role="status">
          <Icon name="info" size={14} />
          <span>{notice}</span>
          <button
            type="button"
            className="notice-close"
            onClick={onDismissNotice}
            aria-label="Dismiss message"
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
