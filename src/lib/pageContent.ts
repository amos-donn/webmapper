import type { Block, CardItem, InlineRun, LinkRef, PageData, PageLink } from '../../shared/types';
import { hostOf } from '../../shared/url';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clean(value: string | undefined, max = 4000): string {
  if (!value) return '';
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function renderRuns(
  runs: InlineRun[] | undefined,
  links: Map<number, PageLink>,
): string {
  if (!runs || runs.length === 0) return '';
  return runs
    .map((run) => {
      const text = escapeHtml(run.text ?? '');
      if (run.kind === 'link') {
        const link = links.get(run.linkId);
        const kind = link?.external ? 'external' : 'internal';
        const label = clean(run.text, 240);
        return `<span class="wm-link is-${kind}" data-wm-link="${run.linkId}" data-wm-kind="${kind}" title="${escapeHtml(link?.url ?? label)}">${text}</span>`;
      }
      let html = text;
      if (run.code) html = `<code>${html}</code>`;
      if (run.italic) html = `<em>${html}</em>`;
      if (run.bold) html = `<strong>${html}</strong>`;
      return html;
    })
    .join('');
}

function renderLinkRef(
  ref: LinkRef | undefined,
  links: Map<number, PageLink>,
): string {
  if (!ref) return '';
  const link = links.get(ref.linkId);
  const kind = link?.external ? 'external' : 'internal';
  const text = escapeHtml(clean(ref.text || link?.nodeLabel || link?.label || 'Link', 240));
  return `<span class="wm-link is-${kind}" data-wm-link="${ref.linkId}" data-wm-kind="${kind}" title="${escapeHtml(link?.url ?? '')}">${text}</span>`;
}

function renderCard(
  item: CardItem,
  links: Map<number, PageLink>,
): string {
  const title = renderRuns(item.title, links);
  const body = renderRuns(item.body, links);
  const action = renderLinkRef(item.action, links);
  if (!title && !body && !action) return '';
  return `<article class="wm-card">${title ? `<h3>${title}</h3>` : ''}${body ? `<p>${body}</p>` : ''}${action ? `<div class="wm-card-action">${action}</div>` : ''}</article>`;
}

function renderBlock(block: Block, links: Map<number, PageLink>): string {
  switch (block.type) {
    case 'heading': {
      const level = block.level === 1 || block.level === 2 ? block.level : 3;
      const text = renderRuns(block.runs, links);
      return text ? `<h${level}>${text}</h${level}>` : '';
    }
    case 'paragraph': {
      const text = renderRuns(block.runs, links);
      return text ? `<p${block.lead ? ' class="wm-lead"' : ''}>${text}</p>` : '';
    }
    case 'list': {
      const items = block.items
        .map((item) => renderRuns(item, links))
        .filter(Boolean)
        .map((item) => `<li>${item}</li>`)
        .join('');
      if (!items) return '';
      return block.ordered ? `<ol>${items}</ol>` : `<ul>${items}</ul>`;
    }
    case 'cards': {
      const cards = block.items
        .slice(0, 12)
        .map((item) => renderCard(item, links))
        .filter(Boolean)
        .join('');
      return cards ? `<div class="wm-cards">${cards}</div>` : '';
    }
    case 'image': {
      const alt = clean(block.alt, 300);
      const caption = clean(block.caption, 300);
      if (!alt && !caption) return '';
      return `<figure class="wm-image">${alt ? `<p>${escapeHtml(alt)}</p>` : ''}${caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ''}</figure>`;
    }
    case 'code': {
      const text = block.text.trim();
      if (!text) return '';
      return `<pre><code>${escapeHtml(text.slice(0, 6000))}</code></pre>`;
    }
    case 'quote': {
      const text = renderRuns(block.runs, links);
      return text ? `<blockquote>${text}</blockquote>` : '';
    }
    case 'actions': {
      const text = renderRuns(block.runs, links);
      return text ? `<div class="wm-actions">${text}</div>` : '';
    }
    case 'form': {
      const placeholder = clean(block.placeholder, 160);
      const button = clean(block.button, 80);
      if (!placeholder && !button) return '';
      return `<div class="wm-form">${placeholder ? `<span>${escapeHtml(placeholder)}</span>` : ''}${button ? `<strong>${escapeHtml(button)}</strong>` : ''}</div>`;
    }
    case 'table': {
      const rows = block.rows
        .slice(0, 24)
        .map((row) => {
          const cells = row
            .map((cell) => `<td>${renderRuns([cell], links)}</td>`)
            .join('');
          return cells ? `<tr>${cells}</tr>` : '';
        })
        .filter(Boolean)
        .join('');
      return rows ? `<table><tbody>${rows}</tbody></table>` : '';
    }
    case 'note': {
      const text = clean(block.text, 500);
      if (!text || /^this page has no readable content\.?$/i.test(text)) return '';
      return `<p class="wm-note">${escapeHtml(text)}</p>`;
    }
    case 'divider':
      return '<hr />';
    case 'nav':
    case 'footer':
    case 'links':
      // Saved content shows the page body, not a list of scraped links.
      return '';
    default:
      return '';
  }
}

/**
 * Build a clean, light, script-free HTML snapshot from extracted page blocks.
 * It is used when a saved card cannot keep the full cleaned page HTML (large
 * maps or older snapshots). Link runs keep their data-wm-link markers so the
 * card can still measure link boxes for cross-site arrows.
 */
export function renderBlocksToHtml(data: PageData): string {
  const links = new Map<number, PageLink>();
  for (const link of data.links) links.set(link.id, link);
  const title = clean(data.title, 240) || hostOf(data.url);
  const description = clean(data.description, 600);
  const blocks = data.blocks
    .map((block) => renderBlock(block, links))
    .filter(Boolean)
    .join('\n');
  const safeTitle = escapeHtml(title);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=1280" />
<meta name="color-scheme" content="light only" />
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light only; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #ffffff; color: #1c1a17; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; font-size: 16px; line-height: 1.55; }
  main { max-width: 1040px; margin: 0 auto; padding: 30px 36px 56px; }
  header { padding-bottom: 16px; margin-bottom: 22px; border-bottom: 1px solid #e4dfd4; }
  h1 { margin: 0 0 8px; font-size: 30px; line-height: 1.15; letter-spacing: -0.01em; }
  h2 { margin: 26px 0 10px; font-size: 23px; line-height: 1.2; }
  h3 { margin: 18px 0 8px; font-size: 18px; line-height: 1.25; }
  p { margin: 0 0 13px; }
  .wm-byline { margin: 0; color: #6f6a60; font-size: 12.5px; word-break: break-word; }
  .wm-desc { margin: 11px 0 0; color: #4b463e; font-size: 15px; }
  .wm-lead { font-size: 18px; line-height: 1.45; color: #3b362f; }
  ul, ol { margin: 0 0 14px; padding-left: 24px; }
  li { margin: 4px 0; }
  a, .wm-link { color: #1e4fd7; text-decoration: underline; text-underline-offset: 2px; }
  .wm-link.is-external { color: #a64d23; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; background: #f3f0e9; padding: 1px 4px; border-radius: 3px; }
  pre { margin: 0 0 14px; padding: 12px 14px; overflow: hidden; background: #f6f3ec; border: 1px solid #e4dfd4; border-radius: 4px; }
  pre code { background: none; padding: 0; }
  blockquote { margin: 0 0 14px; padding: 4px 0 4px 16px; border-left: 3px solid #c9c3b6; color: #4b463e; }
  figure { margin: 0 0 14px; }
  figure p { margin: 0; color: #6f6a60; font-size: 13px; }
  figcaption { margin-top: 4px; color: #6f6a60; font-size: 12px; }
  .wm-cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin: 0 0 16px; }
  .wm-card { padding: 13px 14px; border: 1px solid #e4dfd4; border-radius: 4px; background: #ffffff; }
  .wm-card h3 { margin: 0 0 6px; font-size: 16px; }
  .wm-card p { margin: 0 0 8px; color: #4b463e; font-size: 14px; }
  .wm-card-action { font-size: 13px; }
  .wm-actions { margin: 0 0 14px; font-size: 15px; }
  .wm-form { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 0 0 14px; padding: 10px 12px; border: 1px solid #e4dfd4; border-radius: 4px; color: #6f6a60; font-size: 13px; }
  .wm-form strong { color: #1c1a17; font-weight: 600; }
  table { width: 100%; margin: 0 0 14px; border-collapse: collapse; font-size: 13.5px; }
  td { padding: 6px 8px; border: 1px solid #e4dfd4; vertical-align: top; }
  hr { margin: 20px 0; border: 0; border-top: 1px solid #e4dfd4; }
  .wm-note { color: #6f6a60; font-size: 13px; }
</style>
</head>
<body>
<main data-wm-saved-content="true">
<header>
<h1>${safeTitle}</h1>
<p class="wm-byline">${escapeHtml(data.url)}</p>
${description ? `<p class="wm-desc">${escapeHtml(description)}</p>` : ''}
</header>
${blocks}
</main>
</body>
</html>`;
}
