import type { MouseEvent as ReactMouseEvent } from 'react';
import type { InlineRun, LinkRef, MappedPage, PageLink, TextRun } from '../../shared/types';
import { Icon } from './Icons';

interface PagePreviewProps {
  page: MappedPage;
  onOpenLink: (page: MappedPage, link: PageLink) => void;
}

function textClass(run: TextRun): string | undefined {
  const classes: string[] = [];
  if (run.bold) classes.push('wm-strong');
  if (run.italic) classes.push('wm-em');
  if (run.code) classes.push('wm-inline-code');
  return classes.length > 0 ? classes.join(' ') : undefined;
}

export function PagePreview({ page, onOpenLink }: PagePreviewProps) {
  const data = page.data;
  if (!data) return null;

  const handleClick = (event: ReactMouseEvent<HTMLAnchorElement>, link: PageLink) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    onOpenLink(page, link);
  };

  const renderLink = (link: PageLink, text: string, key: string, extraClass = '', button = false) => (
    <a
      key={key}
      href={link.url}
      target="_blank"
      rel="noopener noreferrer"
      className={`wm-link ${link.external ? 'is-external' : 'is-internal'}${button ? ' wm-btn' : ''}${extraClass ? ` ${extraClass}` : ''}`}
      data-link-id={link.id}
      title={link.url}
      onClick={(event) => handleClick(event, link)}
    >
      {text}
    </a>
  );

  const renderRef = (ref: LinkRef, key: string, extraClass = '') => {
    const link = data.links[ref.linkId];
    if (!link) return <span key={key}>{ref.text}</span>;
    return renderLink(link, ref.text, key, extraClass, Boolean(ref.button));
  };

  const renderRuns = (runs: InlineRun[], prefix: string, buttonsAll = false) =>
    runs.map((run, index) => {
      const key = `${prefix}-${index}`;
      if (run.kind === 'text') {
        const cls = textClass(run);
        return (
          <span key={key} className={cls}>
            {run.text}
          </span>
        );
      }
      const link = data.links[run.linkId];
      if (!link) return <span key={key}>{run.text}</span>;
      return renderLink(link, run.text, key, '', Boolean(run.button) || buttonsAll);
    });

  const renderBlock = (block: (typeof data.blocks)[number], index: number) => {
    const key = `b-${index}`;
    switch (block.type) {
      case 'nav': {
        const brandLink = block.brandLink ? data.links[block.brandLink.linkId] : undefined;
        return (
          <div className="wm-nav" key={key}>
            <div className="wm-brand">
              {brandLink ? renderLink(brandLink, block.brand, `${key}-brand`, 'wm-brand-link') : block.brand}
            </div>
            {block.links.length > 0 ? (
              <div className="wm-nav-links">{block.links.map((ref, i) => renderRef(ref, `${key}-n-${i}`, 'wm-nav-link'))}</div>
            ) : null}
          </div>
        );
      }
      case 'heading': {
        const Heading = block.level === 1 ? 'h1' : block.level === 2 ? 'h2' : 'h3';
        return (
          <Heading key={key} className={`wm-heading wm-h${block.level}`}>
            {renderRuns(block.runs, key)}
          </Heading>
        );
      }
      case 'paragraph':
        return (
          <p key={key} className={`wm-p${block.lead ? ' wm-lead' : ''}`}>
            {renderRuns(block.runs, key)}
          </p>
        );
      case 'list': {
        const List = block.ordered ? 'ol' : 'ul';
        return (
          <List key={key} className="wm-list">
            {block.items.map((item, i) => (
              <li key={`${key}-${i}`}>{renderRuns(item, `${key}-${i}`)}</li>
            ))}
          </List>
        );
      }
      case 'cards':
        return (
          <div className="wm-cards" key={key}>
            {block.items.map((card, i) => (
              <div className="wm-card" key={`${key}-${i}`}>
                {card.title ? (
                  <div className="wm-card-title">{renderRuns(card.title, `${key}-${i}-t`)}</div>
                ) : null}
                {card.body ? (
                  <p className="wm-card-body">{renderRuns(card.body, `${key}-${i}-b`)}</p>
                ) : null}
                {card.action ? (
                  <div className="wm-card-action">{renderRef(card.action, `${key}-${i}-a`)}</div>
                ) : null}
              </div>
            ))}
          </div>
        );
      case 'image':
        return (
          <figure className={`wm-image is-${block.shape}`} key={key}>
            <div className="wm-image-box">
              <Icon name="image" size={22} />
              <span className="wm-image-alt">{block.alt}</span>
            </div>
            {block.caption ? <figcaption>{block.caption}</figcaption> : null}
          </figure>
        );
      case 'code':
        return (
          <pre className="wm-code" key={key}>
            <code>{block.text}</code>
          </pre>
        );
      case 'quote':
        return (
          <blockquote className="wm-quote" key={key}>
            {renderRuns(block.runs, key)}
          </blockquote>
        );
      case 'actions':
        return (
          <div className="wm-actions" key={key}>
            {renderRuns(block.runs, key, true)}
          </div>
        );
      case 'form':
        return (
          <div className="wm-form" key={key} aria-hidden="true">
            <span className="wm-form-icon">
              <Icon name="search" size={13} />
            </span>
            <span className="wm-form-placeholder">{block.placeholder}</span>
            <span className="wm-form-button">{block.button}</span>
          </div>
        );
      case 'table':
        return (
          <div className="wm-table" key={key} role="presentation">
            {block.rows.map((row, r) => (
              <div className="wm-tr" key={`${key}-${r}`}>
                {row.map((cell, c) => (
                  <div className="wm-td" key={`${key}-${r}-${c}`}>
                    {renderRuns([cell], `${key}-${r}-${c}`)}
                  </div>
                ))}
              </div>
            ))}
          </div>
        );
      case 'links':
        return (
          <div className="wm-links-block" key={key}>
            {block.title ? <div className="wm-links-title">{block.title}</div> : null}
            <div className="wm-link-chips">
              {block.links.map((ref, i) => renderRef(ref, `${key}-l-${i}`, 'wm-chip'))}
            </div>
          </div>
        );
      case 'footer':
        return (
          <footer className="wm-footer" key={key}>
            {renderRuns(block.runs, key)}
          </footer>
        );
      case 'divider':
        return <hr className="wm-divider" key={key} />;
      case 'note':
        return (
          <div className="wm-note" key={key}>
            {block.text}
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <div className="page-preview">
      {data.blocks.map(renderBlock)}
      {data.counts.hidden > 0 ? (
        <div className="wm-note wm-note-overflow">
          Arrows are drawn for the first {data.counts.mapped} unique links. {data.counts.hidden} more were
          found on this page.
        </div>
      ) : null}
    </div>
  );
}
