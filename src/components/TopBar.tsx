import type { FormEvent } from 'react';
import type { CrawlSpeed } from '../../shared/types';
import { formatNumber } from '../../shared/url';
import { BrandMark, Icon, Spinner } from './Icons';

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
  pagesMapped: number;
  linksFound: number;
  errorCount: number;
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
  pagesMapped,
  linksFound,
  errorCount,
}: TopBarProps) {
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit();
  };

  const crawlTitle = playing
    ? 'Pause the crawl'
    : canCrawl
      ? 'Crawl same-site links, one page at a time'
      : pagesMapped === 0
        ? 'Map a page first'
        : 'No same-site pages are waiting to be fetched';

  return (
    <header className="topbar">
      <div className="brand" aria-label="Webmapper">
        <BrandMark size={28} />
        <span className="brand-name">Webmapper</span>
      </div>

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
            placeholder="Enter a web address, like example.com"
            aria-label="Web address"
            aria-invalid={Boolean(inputError)}
            aria-describedby={inputError ? 'url-error' : undefined}
          />
        </div>
        <button type="submit" className="btn-map" disabled={mappingRoot}>
          {mappingRoot ? <Spinner size={14} /> : null}
          <span>{mappingRoot ? 'Mapping' : 'Map'}</span>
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

      <div className="status-line" aria-live="polite" aria-atomic="true">
        <span className="status-item">
          <strong>{formatNumber(pagesMapped)}</strong> {pagesMapped === 1 ? 'page' : 'pages'}
        </span>
        <span className="status-sep" aria-hidden="true">
          ·
        </span>
        <span className="status-item">
          <strong>{formatNumber(linksFound)}</strong> {linksFound === 1 ? 'link' : 'links'}
        </span>
        {errorCount > 0 ? (
          <>
            <span className="status-sep" aria-hidden="true">
              ·
            </span>
            <span className="status-item status-error">
              {formatNumber(errorCount)} failed
            </span>
          </>
        ) : null}
      </div>
    </header>
  );
}
