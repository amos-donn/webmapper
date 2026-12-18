import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, Ref } from 'react';
import type { CrawlSpeed } from '../../shared/types';
import { MAX_PAGE_TARGET, PAGE_TARGET_STEP } from '../../shared/types';
import { formatNumber } from '../../shared/url';
import { BrandMark, Icon, Spinner } from './Icons';

type ControlDensity = 'full' | 'arrows' | 'plan' | 'speed';

interface TopBarProps {
  input: string;
  onInputChange: (value: string) => void;
  onSubmit: () => void;
  inputError: string | null;
  mappingRoot: boolean;
  playing: boolean;
  canCrawl: boolean;
  onToggleCrawl: () => void;
  speed: CrawlSpeed;
  onSpeedChange: (speed: CrawlSpeed) => void;
  pageTarget: number;
  onPageTargetChange: (value: number) => void;
  onUnlimitedChange: (unlimited: boolean) => void;
  canLoadMore: boolean;
  onLoadMore: () => void;
  sitemapRunning: boolean;
  canSitemap: boolean;
  onToggleSitemap: () => void;
  hasMap: boolean;
  onHome: () => void;
  scopeLabel: string;
  showAllArrows: boolean;
  onToggleShowAllArrows: () => void;
  pagesMapped: number;
  overviewAvailable: boolean;
  overviewOpen: boolean;
  overviewOffered: boolean;
  onOpenOverview: () => void;
  searchQuery: string;
  searchOpen: boolean;
  searchInputRef: Ref<HTMLInputElement>;
  onSearchOpen: () => void;
  onSearchChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  crawlHint: string;
  sitemapHint: string;
  loadMoreHint: string;
}

export function TopBar({
  input,
  onInputChange,
  onSubmit,
  inputError,
  mappingRoot,
  playing,
  canCrawl,
  onToggleCrawl,
  speed,
  onSpeedChange,
  pageTarget,
  onPageTargetChange,
  onUnlimitedChange,
  canLoadMore,
  onLoadMore,
  sitemapRunning,
  canSitemap,
  onToggleSitemap,
  hasMap,
  onHome,
  scopeLabel,
  showAllArrows,
  onToggleShowAllArrows,
  pagesMapped,
  overviewAvailable,
  overviewOpen,
  overviewOffered,
  onOpenOverview,
  searchQuery,
  searchOpen,
  searchInputRef,
  onSearchOpen,
  onSearchChange,
  onSearchKeyDown,
  crawlHint,
  sitemapHint,
  loadMoreHint,
}: TopBarProps) {
  const controlsRef = useRef<HTMLDivElement>(null);
  const [density, setDensity] = useState<ControlDensity>('full');
  const targetUnlimited = !Number.isFinite(pageTarget);
  const [targetDraft, setTargetDraft] = useState(
    Number.isFinite(pageTarget) ? String(pageTarget) : '',
  );

  useEffect(() => {
    if (Number.isFinite(pageTarget)) setTargetDraft(String(pageTarget));
  }, [pageTarget]);

  const overviewCountDigits = formatNumber(pagesMapped).length;

  useLayoutEffect(() => {
    const el = controlsRef.current;
    if (!el) return;

    const apply = (mode: ControlDensity) => {
      el.classList.toggle('is-arrows-compact', mode !== 'full');
      el.classList.toggle('is-plan-compact', mode === 'plan' || mode === 'speed');
      el.classList.toggle('is-speed-compact', mode === 'speed');
    };

    const fits = () => {
      const isVisible = (node: Element) => {
        const style = getComputedStyle(node);
        return style.display !== 'none' && style.position !== 'absolute';
      };
      const style = getComputedStyle(el);
      const gap = parseFloat(style.columnGap) || 0;
      const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const children = Array.from(el.children).filter(isVisible);
      const form = el.querySelector<HTMLFormElement>('.url-form');
      if (!form) return true;

      let fixedWidth = 0;
      for (const child of children) {
        if (child === form) continue;
        fixedWidth += child.getBoundingClientRect().width;
      }

      const formStyle = getComputedStyle(form);
      const formGap = parseFloat(formStyle.columnGap) || 0;
      const formChildren = Array.from(form.children).filter(isVisible);
      let formMinWidth = 0;
      for (const child of formChildren) {
        const childStyle = getComputedStyle(child);
        const minWidth = parseFloat(childStyle.minWidth);
        formMinWidth +=
          Number.isFinite(minWidth) && minWidth > 0
            ? minWidth
            : child.getBoundingClientRect().width;
      }
      formMinWidth += formGap * Math.max(0, formChildren.length - 1);

      const required =
        padding + fixedWidth + formMinWidth + gap * Math.max(0, children.length - 1);
      return required <= el.getBoundingClientRect().width + 0.5;
    };

    const measure = () => {
      if (window.innerWidth < 900) {
        apply('full');
        setDensity((prev) => (prev === 'full' ? prev : 'full'));
        return;
      }
      apply('full');
      let next: ControlDensity = 'full';
      if (!fits()) {
        apply('arrows');
        if (fits()) {
          next = 'arrows';
        } else {
          apply('plan');
          if (fits()) {
            next = 'plan';
          } else {
            apply('speed');
            next = 'speed';
          }
        }
      }
      apply(next);
      setDensity((prev) => (prev === next ? prev : next));
    };

    measure();
    let measureRaf = 0;
    const scheduleMeasure = () => {
      if (measureRaf) return;
      measureRaf = window.requestAnimationFrame(() => {
        measureRaf = 0;
        measure();
      });
    };
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null;
    observer?.observe(el);
    window.addEventListener('resize', scheduleMeasure);
    let cancelled = false;
    const fonts = document.fonts;
    if (fonts?.ready) {
      void fonts.ready.then(() => {
        if (!cancelled) scheduleMeasure();
      });
    }
    return () => {
      cancelled = true;
      if (measureRaf) window.cancelAnimationFrame(measureRaf);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [
    overviewAvailable,
    overviewCountDigits,
    playing,
    mappingRoot,
    canCrawl,
    sitemapRunning,
    pageTarget,
    hasMap,
    scopeLabel,
  ]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit();
  };

  const scopeSuffix = scopeLabel === 'All sites' ? 'across all sites' : `for ${scopeLabel}`;
  const crawlTitle = crawlHint;

  const densityClass =
    density === 'full'
      ? ''
      : density === 'arrows'
        ? ' is-arrows-compact'
        : density === 'plan'
          ? ' is-arrows-compact is-plan-compact'
          : ' is-arrows-compact is-plan-compact is-speed-compact';

  const commitTargetDraft = () => {
    if (targetUnlimited) return;
    const parsed = Number(targetDraft);
    const next = Number.isFinite(parsed)
      ? Math.min(MAX_PAGE_TARGET, Math.max(1, Math.trunc(parsed)))
      : pageTarget;
    setTargetDraft(String(next));
    if (next !== pageTarget) onPageTargetChange(next);
  };

  const loadMoreTitle = loadMoreHint;

  return (
    <header className="topbar">
      <div
        ref={controlsRef}
        className={`topbar-controls${densityClass}`}
        data-density={density}
      >
        <button
          type="button"
          className="brand brand-home"
          onClick={onHome}
          data-home-link="true"
          aria-label="Webmapper home"
          title="Back to start screen"
        >
          <BrandMark size={28} />
          <span className="brand-name">Webmapper</span>
        </button>

        <form className="url-form" onSubmit={handleSubmit} noValidate>
          <div className={`url-field${inputError ? ' has-error' : ''}`}>
            <span className="url-icon" aria-hidden="true">
              <Icon name="globe" size={15} />
            </span>
            <input
              type="text"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
              value={input}
              onChange={(event) => onInputChange(event.target.value)}
              placeholder={
                hasMap
                  ? 'Map another page or site, like macrumors.com'
                  : 'Enter a web address, like example.com'
              }
              aria-label={hasMap ? 'Map a page or new site by web address' : 'Web address'}
              aria-invalid={Boolean(inputError)}
              aria-describedby={inputError ? 'url-error' : undefined}
            />
          </div>
          <div className={`search-field${searchOpen ? ' is-open' : ''}`}>
            <span className="search-field-icon" aria-hidden="true">
              <Icon name="search" size={14} />
            </span>
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => onSearchChange(event.target.value)}
              onKeyDown={onSearchKeyDown}
              onFocus={() => {
                if (!searchOpen) onSearchOpen();
              }}
              onClick={() => {
                if (!searchOpen) onSearchOpen();
              }}
              placeholder="Find a page or link"
              aria-label="Find a page or link"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <span className="search-kbd" aria-hidden="true">
              ⌘K
            </span>
          </div>
          <button
            type="button"
            className="search-trigger"
            onClick={onSearchOpen}
            aria-label="Find a page or link"
            title="Find a page or link (⌘K)"
          >
            <Icon name="search" size={16} />
          </button>
          <button
            type="submit"
            className="btn-map"
            disabled={mappingRoot}
            data-add-site={hasMap ? 'true' : 'false'}
            aria-label={
              hasMap
                ? 'Map the URL you typed. Adds a new site cluster if it is a new site.'
                : 'Map the URL you typed'
            }
            title={
              mappingRoot
                ? 'Wait for the current page to finish mapping.'
                : hasMap
                  ? 'Map the URL you typed. If it is a new site, its cluster is added too.'
                  : 'Map the URL you typed'
            }
          >
            {mappingRoot ? <Spinner size={14} /> : null}
            {mappingRoot ? (
              <span>{hasMap ? 'Mapping page' : 'Mapping'}</span>
            ) : hasMap ? (
              <>
                <span className="btn-map-label-long">Map page</span>
                <span className="btn-map-label-short">Map</span>
              </>
            ) : (
              <span>Map</span>
            )}
          </button>
          {inputError ? (
            <div className="url-error" id="url-error" role="alert">
              {inputError}
            </div>
          ) : null}
        </form>

        <div className="crawl-controls">
          <button
            type="button"
            className={`btn-crawl${playing ? ' is-playing' : ''}`}
            onClick={onToggleCrawl}
            disabled={!playing && !canCrawl}
            title={crawlTitle}
            aria-label={crawlTitle}
            data-scope={scopeLabel}
            aria-pressed={playing}
          >
            <Icon name={playing ? 'pause' : 'play'} size={14} />
            <span>{playing ? 'Pause' : 'Crawl'}</span>
          </button>
          <label className="speed-wrap" title="Delay between fetches: Slow 5 s, Normal 3 s, Fast 1.5 s">
            <span className="sr-only">Crawl speed</span>
            <select
              value={speed}
              onChange={(event) => onSpeedChange(event.target.value as CrawlSpeed)}
              aria-label="Crawl speed. Delay between fetches."
            >
              <option value="slow">Slow</option>
              <option value="normal">Normal</option>
              <option value="fast">Fast</option>
            </select>
            <span className="speed-chevron" aria-hidden="true">
              <Icon name="chevronDown" size={13} />
            </span>
          </label>
        </div>

        <div className="plan-controls" role="group" aria-label="Map pages">
          <div
            className={`page-total${targetUnlimited ? ' is-unlimited' : ''}`}
            title={
              targetUnlimited
                ? `No card limit per site. Crawl and Sitemap keep going ${scopeSuffix} until internal links run out.`
                : `Stop when each site reaches this card limit (1 to ${MAX_PAGE_TARGET} cards per site) ${scopeSuffix}, or switch to Unlimited.`
            }
          >
            <span className="page-total-label">Stop at</span>
            {targetUnlimited ? (
              <span className="page-total-infinity" aria-hidden="true">
                ∞
              </span>
            ) : (
              <input
                className="page-total-input"
                type="number"
                min={1}
                max={MAX_PAGE_TARGET}
                step={1}
                inputMode="numeric"
                value={targetDraft}
                disabled={sitemapRunning}
                title={sitemapRunning ? 'Sitemap is running. Stop Sitemap before changing the card limit.' : undefined}
                aria-label="Cards per site before Crawl or Sitemap stops"
                data-page-target="true"
                onChange={(event) => {
                  const raw = event.target.value;
                  setTargetDraft(raw);
                  const parsed = Number(raw);
                  if (Number.isFinite(parsed) && parsed >= 1) {
                    const next = Math.min(MAX_PAGE_TARGET, Math.trunc(parsed));
                    if (next !== pageTarget) onPageTargetChange(next);
                  }
                }}
                onBlur={commitTargetDraft}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur();
                }}
              />
            )}
            <button
              type="button"
              className={`page-limit-mode${targetUnlimited ? ' is-unlimited' : ''}`}
              onClick={() => onUnlimitedChange(!targetUnlimited)}
              disabled={sitemapRunning}
              aria-pressed={targetUnlimited}
              aria-label={
                targetUnlimited
                  ? 'Card limit per site: Unlimited. Switch to a numeric limit.'
                  : 'Card limit per site: pages. Switch to Unlimited.'
              }
              title={
                sitemapRunning
                  ? 'Sitemap is running. Stop Sitemap before changing the card limit.'
                  : targetUnlimited
                    ? 'Switch back to a card limit per site'
                    : 'Switch to Unlimited: no card limit per site'
              }
              data-unlimited-toggle="true"
            >
              <span className="page-limit-mode-label">
                {targetUnlimited ? 'Unlimited' : 'pages'}
              </span>
              <span className="page-limit-mode-icon" aria-hidden="true">
                ∞
              </span>
            </button>
          </div>
          <button
            type="button"
            className="btn-more"
            onClick={onLoadMore}
            disabled={!canLoadMore}
            data-load-more="true"
            data-scope={scopeLabel}
            title={loadMoreTitle}
            aria-label={loadMoreTitle}
          >
            <Icon name="plus" size={13} />
            <span className="btn-more-label">Load {PAGE_TARGET_STEP} more</span>
          </button>
          <button
            type="button"
            className={`btn-sitemap${sitemapRunning ? ' is-running' : ''}`}
            onClick={onToggleSitemap}
            disabled={!sitemapRunning && !canSitemap}
            aria-pressed={sitemapRunning}
            data-sitemap-toggle="true"
            title={sitemapHint}
            aria-label={sitemapRunning ? `Stop the sitemap ${scopeSuffix}` : `Sitemap ${scopeSuffix}`}
            data-scope={scopeLabel}
          >
            {sitemapRunning ? <Spinner size={13} /> : <Icon name="sitemap" size={14} />}
            <span className="btn-sitemap-label">
              {sitemapRunning ? 'Stop sitemap' : 'Sitemap'}
            </span>
          </button>
        </div>

        <button
          type="button"
          className={`btn-arrows${showAllArrows ? ' is-on' : ''}`}
          onClick={onToggleShowAllArrows}
          aria-pressed={showAllArrows}
          aria-label="Show all arrows"
          title="Show every link arrow on every page"
        >
          <span className="arrows-switch" aria-hidden="true">
            <span className="arrows-knob" />
          </span>
          <span className="arrows-label">Show all arrows</span>
        </button>

        {overviewAvailable ? (
          <button
            type="button"
            className={`btn-overview-top${overviewOpen ? ' is-active' : ''}${
              overviewOffered ? ' is-offered' : ''
            }`}
            onClick={onOpenOverview}
            data-overview-top="true"
            title="Open the tree overview of every card"
          >
            <Icon name="grid" size={14} />
            <span>{formatNumber(pagesMapped)} pages — open Overview</span>
          </button>
        ) : null}
      </div>
    </header>
  );
}
