import type { ApiErrorCode, MappedPage, PageError } from '../../shared/types';
import { canonicalUrlKey, chromeUrlParts } from '../../shared/url';

export type LinkHealthStatus = 'ok' | 'failed' | 'broken';

export interface LinkHealthEntry {
  key: string;
  url: string;
  status: LinkHealthStatus;
  label: string;
  sourcePageId: string;
  sourceLabel: string;
  sources: number;
  targetPageId: string | null;
  external: boolean;
  errorCode?: ApiErrorCode;
  errorMessage?: string;
}

export interface LinkHealthSummary {
  entries: LinkHealthEntry[];
  counts: Record<LinkHealthStatus, number>;
  failedPageCount: number;
}

const BROKEN_CODES = new Set<ApiErrorCode>([
  'not_found',
  'site_error',
  'invalid_url',
  'not_html',
  'parse',
]);

/** A gone or unreadable target is broken; other fetch errors are failed. */
export function isBrokenError(error?: PageError): boolean {
  return Boolean(error && BROKEN_CODES.has(error.code));
}

function sourceLabelFor(page: MappedPage): string {
  const parts = chromeUrlParts(page.url);
  return `Card ${String(page.order + 1).padStart(2, '0')} · ${parts.host}${parts.path || '/'}`;
}

function isValidLinkUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Build one health entry for each mapped target linked from a mapped page.
 * Links that point to a loaded card are OK. Links to a failed card are broken
 * when the target is gone or unreadable, otherwise failed. Malformed links are
 * broken even when they have no card.
 */
export function buildLinkHealth(pages: readonly MappedPage[]): LinkHealthSummary {
  const byAlias = new Map<string, MappedPage>();
  for (const page of pages) {
    if (page.status === 'loading') continue;
    for (const alias of page.aliases) byAlias.set(alias, page);
    byAlias.set(canonicalUrlKey(page.url), page);
  }

  const entries = new Map<string, LinkHealthEntry>();
  const ordered = [...pages].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  for (const page of ordered) {
    if (page.status !== 'ok' || !page.data) continue;
    const links = [...page.data.links].sort((a, b) => a.number - b.number || a.id - b.id);
    for (const link of links) {
      const canonical = canonicalUrlKey(link.url);
      const target = byAlias.get(canonical) ?? null;
      let status: LinkHealthStatus;
      let key: string;
      if (target) {
        if (target.status === 'loading') continue;
        status =
          target.status === 'ok'
            ? 'ok'
            : isBrokenError(target.error)
              ? 'broken'
              : 'failed';
        key = `page:${target.id}`;
      } else if (!isValidLinkUrl(link.url)) {
        status = 'broken';
        key = `url:${canonical || link.url}`;
      } else {
        // A healthy link that was never mapped is not a health problem.
        continue;
      }
      const existing = entries.get(key);
      if (existing) {
        existing.sources += 1;
        continue;
      }
      entries.set(key, {
        key,
        url: target ? target.url : canonical || link.url,
        status,
        label:
          link.label.trim() ||
          (target ? target.data?.title?.trim() || target.url : link.url),
        sourcePageId: page.id,
        sourceLabel: sourceLabelFor(page),
        sources: 1,
        targetPageId: target ? target.id : null,
        external: link.external,
        ...(target?.error
          ? { errorCode: target.error.code, errorMessage: target.error.message }
          : {}),
      });
    }
  }

  const rank: Record<LinkHealthStatus, number> = { broken: 0, failed: 1, ok: 2 };
  const list = [...entries.values()].sort(
    (a, b) =>
      rank[a.status] - rank[b.status] ||
      a.sourceLabel.localeCompare(b.sourceLabel) ||
      a.url.localeCompare(b.url),
  );
  const counts: Record<LinkHealthStatus, number> = { ok: 0, failed: 0, broken: 0 };
  for (const entry of list) counts[entry.status] += 1;
  return {
    entries: list,
    counts,
    failedPageCount: pages.filter((page) => page.status === 'error').length,
  };
}
