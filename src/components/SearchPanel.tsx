import { useLayoutEffect, useRef, useState } from 'react';
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  Ref,
} from 'react';
import { formatNumber } from '../../shared/url';
import {
  emptyStateLine,
  matchParts,
  summaryLine,
  type SearchItem,
  type SearchResults,
} from '../lib/search';
import { Icon } from './Icons';

const GROUP_LIMIT = 6;

interface SearchPanelProps {
  mode: 'popover' | 'sheet';
  query: string;
  results: SearchResults;
  activeIndex: number;
  onQueryChange: (value: string) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  onActiveIndexChange: (index: number) => void;
  onSelect: (item: SearchItem) => void;
  onClose: () => void;
  sheetInputRef: Ref<HTMLInputElement>;
}

interface SearchResultsListProps {
  results: SearchResults;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (item: SearchItem) => void;
}

interface PanelAnchor {
  left: number;
  top: number;
  width: number;
}

function Highlighted({ text, query }: { text: string; query: string }) {
  const parts = matchParts(text, query);
  return (
    <>
      {parts.map((part, index) =>
        part.match ? (
          <mark key={index} className="search-mark">
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

function SearchResultsList({
  results,
  activeIndex,
  onActiveIndexChange,
  onSelect,
}: SearchResultsListProps) {
  const shownPages = results.pages.slice(0, GROUP_LIMIT);
  const shownLinks = results.links.slice(0, GROUP_LIMIT);
  const hasMatches = results.pages.length > 0 || results.links.length > 0;
  const hasQuery = results.query.length > 0;

  if (hasQuery && !hasMatches) {
    return (
      <div className="search-results" data-search-results="true">
        <div className="search-summary" data-search-summary="true">
          {summaryLine(results.mapPageCount, results.mapLinkCount)}
        </div>
        <p className="search-empty" data-search-empty="true">
          {emptyStateLine(results.query)}
        </p>
      </div>
    );
  }

  return (
    <div className="search-results" data-search-results="true">
      <div className="search-summary" data-search-summary="true">
        {summaryLine(results.mapPageCount, results.mapLinkCount)}
      </div>

      {results.pages.length > 0 ? (
        <div className="search-group" data-search-group="pages">
          <div className="search-group-head">
            <span className="search-group-title">Pages</span>
            <span className="search-group-count">
              {formatNumber(results.pages.length)} of {formatNumber(results.mapPageCount)}
            </span>
          </div>
          {shownPages.map((item, index) => {
            const active = index === activeIndex;
            return (
              <button
                type="button"
                key={item.key}
                role="option"
                aria-selected={active}
                className={`search-row search-page-row${active ? ' is-active' : ''}`}
                data-search-row="page"
                data-search-active={active ? 'true' : 'false'}
                data-page-id={item.page.id}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => onActiveIndexChange(index)}
                onClick={() => onSelect(item)}
              >
                <span className="search-num search-card-num" aria-hidden="true">
                  {item.cardNumber}
                </span>
                <span className="search-row-main">
                  <span className="search-row-url">
                    <Highlighted text={item.shownUrl} query={results.query} />
                  </span>
                  <span className="search-row-title">{item.title}</span>
                </span>
              </button>
            );
          })}
          {results.pages.length > GROUP_LIMIT ? (
            <div className="search-more" data-search-more="pages">
              +{formatNumber(results.pages.length - GROUP_LIMIT)} more
            </div>
          ) : null}
        </div>
      ) : null}

      {results.links.length > 0 ? (
        <div className="search-group" data-search-group="links">
          <div className="search-group-head">
            <span className="search-group-title">Links</span>
            <span className="search-group-count">
              {formatNumber(results.links.length)} of {formatNumber(results.searchableLinkCount)}
            </span>
          </div>
          {shownLinks.map((item, linkIndex) => {
            const index = shownPages.length + linkIndex;
            const active = index === activeIndex;
            return (
              <button
                type="button"
                key={item.key}
                role="option"
                aria-selected={active}
                className={`search-row search-link-row${active ? ' is-active' : ''}`}
                data-search-row="link"
                data-search-active={active ? 'true' : 'false'}
                data-page-id={item.page.id}
                data-link-id={item.link.id}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => onActiveIndexChange(index)}
                onClick={() => onSelect(item)}
              >
                <span className="search-num" aria-hidden="true">
                  {item.link.number}
                </span>
                <span className="search-row-main">
                  <span className="search-row-top">
                    <span className="search-link-label">
                      <Highlighted text={item.label} query={results.query} />
                    </span>
                    <span className="search-link-card">on {item.cardLabel}</span>
                  </span>
                  <span className="search-link-url">
                    <Highlighted text={item.url} query={results.query} />
                  </span>
                </span>
              </button>
            );
          })}
          {results.links.length > GROUP_LIMIT ? (
            <div className="search-more" data-search-more="links">
              +{formatNumber(results.links.length - GROUP_LIMIT)} more
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function SearchPanel({
  mode,
  query,
  results,
  activeIndex,
  onQueryChange,
  onKeyDown,
  onActiveIndexChange,
  onSelect,
  onClose,
  sheetInputRef,
}: SearchPanelProps) {
  const isSheet = mode === 'sheet';
  const layerRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<PanelAnchor | null>(null);

  useLayoutEffect(() => {
    if (isSheet) {
      setAnchor(null);
      return;
    }
    const update = () => {
      const field = document.querySelector<HTMLElement>('.search-field');
      const layer = layerRef.current;
      if (!field || !layer) return;
      const fieldRect = field.getBoundingClientRect();
      const layerRect = layer.getBoundingClientRect();
      const next = {
        left: fieldRect.left - layerRect.left,
        top: fieldRect.bottom + 8 - layerRect.top,
        width: Math.max(fieldRect.width, 520),
      };
      setAnchor((prev) =>
        prev &&
        Math.abs(prev.left - next.left) < 0.01 &&
        Math.abs(prev.top - next.top) < 0.01 &&
        Math.abs(prev.width - next.width) < 0.01
          ? prev
          : next,
      );
    };
    update();
    window.addEventListener('resize', update);
    const field = document.querySelector<HTMLElement>('.search-field');
    const topbar = document.querySelector<HTMLElement>('.topbar');
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (observer && field) observer.observe(field);
    if (observer && topbar) observer.observe(topbar);
    return () => {
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [isSheet]);

  const panelStyle: CSSProperties | undefined = isSheet
    ? undefined
    : {
        left: anchor?.left ?? 0,
        top: anchor?.top ?? 0,
        width: anchor?.width ?? 520,
        visibility: anchor ? 'visible' : 'hidden',
      };

  return (
    <div
      ref={layerRef}
      className={`search-layer${isSheet ? ' is-sheet' : ''}`}
      data-search-open="true"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`search-panel${isSheet ? ' search-sheet' : ' search-popover'}`}
        style={panelStyle}
        role="dialog"
        aria-label="Find a page or link"
      >
        {isSheet ? (
          <div className="search-sheet-head">
            <div className="search-sheet-input-wrap">
              <span className="search-sheet-icon" aria-hidden="true">
                <Icon name="search" size={15} />
              </span>
              <input
                ref={sheetInputRef}
                type="text"
                className="search-sheet-input"
                value={query}
                onChange={(event) => onQueryChange(event.target.value)}
                onKeyDown={onKeyDown}
                placeholder="Find a page or link"
                aria-label="Find a page or link"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="search"
              />
            </div>
            <button
              type="button"
              className="icon-btn search-sheet-close"
              onClick={onClose}
              aria-label="Close search"
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        ) : null}
        <SearchResultsList
          results={results}
          activeIndex={activeIndex}
          onActiveIndexChange={onActiveIndexChange}
          onSelect={onSelect}
        />
      </div>
    </div>
  );
}
