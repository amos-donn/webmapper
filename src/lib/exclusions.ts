import type { MappedPage, PageData, QueueItem } from '../../shared/types';
import { canonicalUrlKey, siteDomain } from '../../shared/url';

export interface ExclusionRule {
  id: string;
  kind: 'site' | 'pattern';
  value: string;
}

let exclusionCounter = 0;

function ruleId(kind: 'site' | 'pattern', value: string): string {
  exclusionCounter += 1;
  return `${kind}-${Date.now().toString(36)}-${exclusionCounter}-${value}`;
}

export function makeExclusionRule(
  kind: 'site' | 'pattern',
  value: string,
  id?: string,
): ExclusionRule {
  return { id: id ?? ruleId(kind, value), kind, value };
}

function looksLikeBareDomain(text: string): boolean {
  return /^(?:www\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d+)?$/i.test(
    text,
  );
}

/**
 * One field handles both kinds of rule. A bare domain becomes a site rule;
 * anything with a path or * becomes a URL pattern.
 */
export function normalizeExclusionInput(
  raw: string,
): { kind: 'site' | 'pattern'; value: string } | null {
  let text = raw.trim();
  if (!text) return null;

  if (/^site:/i.test(text)) {
    let rest = text.replace(/^site:/i, '').trim();
    if (!rest) return null;
    rest = rest.replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
    const host = rest.replace(/^www\./i, '').replace(/\.$/, '').toLowerCase();
    if (!host || !host.includes('.') || host.includes('*')) return null;
    return { kind: 'site', value: siteDomain(`https://${host}`) };
  }

  let bare = text;
  let onlySite = false;
  if (/^https?:\/\//i.test(text)) {
    const withoutScheme = text.replace(/^https?:\/\//i, '');
    const slash = withoutScheme.indexOf('/');
    const hasQuery = withoutScheme.includes('?');
    if (slash === -1 || (slash === withoutScheme.length - 1 && !hasQuery)) {
      bare = withoutScheme.split(/[/?#]/)[0];
      onlySite = true;
    }
  } else if (looksLikeBareDomain(text)) {
    bare = text;
    onlySite = true;
  }

  if (onlySite) {
    const host = bare.split(/[/?#]/)[0].replace(/^www\./i, '').replace(/\.$/, '').toLowerCase();
    if (!host || !host.includes('.') || host.includes('*')) return null;
    return { kind: 'site', value: siteDomain(`https://${host}`) };
  }

  if (text.length > 240) text = text.slice(0, 240);
  return { kind: 'pattern', value: text };
}

function wildcardRegex(pattern: string): RegExp {
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(escaped, 'i');
}

export function exclusionMatchesUrl(rule: ExclusionRule, url: string): boolean {
  if (!rule.value) return false;
  if (rule.kind === 'site') {
    let host: string;
    try {
      host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
    } catch {
      return false;
    }
    const wanted = rule.value.toLowerCase();
    return host === wanted || host.endsWith(`.${wanted}`) || siteDomain(url) === wanted;
  }
  if (rule.value.includes('*')) {
    return wildcardRegex(rule.value).test(url);
  }
  return url.toLowerCase().includes(rule.value.toLowerCase());
}

export function matchesExclusions(url: string, rules: readonly ExclusionRule[]): boolean {
  if (!url || rules.length === 0) return false;
  return rules.some((rule) => exclusionMatchesUrl(rule, url));
}

/** Remove matching links from a page and keep its counts and link numbers clean. */
export function filterPageDataLinks(
  data: PageData,
  rules: readonly ExclusionRule[],
): PageData {
  if (rules.length === 0) return data;
  const kept = data.links.filter((link) => !matchesExclusions(link.url, rules));
  if (kept.length === data.links.length) return data;
  let removedInternal = 0;
  let removedExternal = 0;
  for (const link of data.links) {
    if (matchesExclusions(link.url, rules)) {
      if (link.external) removedExternal += 1;
      else removedInternal += 1;
    }
  }
  const links = kept.map((link, index) => ({ ...link, number: index + 1 }));
  return {
    ...data,
    links,
    counts: {
      ...data.counts,
      internal: Math.max(0, data.counts.internal - removedInternal),
      external: Math.max(0, data.counts.external - removedExternal),
      total: Math.max(0, data.counts.total - removedInternal - removedExternal),
      mapped: links.length,
      hidden: Math.max(0, data.counts.hidden),
    },
  };
}

export interface PrunedMap {
  pages: MappedPage[];
  queue: QueueItem[];
  removedPages: number;
  removedQueue: number;
  removedLinks: number;
}

/** Remove excluded pages and queued links, and strip excluded links from every card. */
export function pruneMapWithExclusions(
  pages: MappedPage[],
  queue: QueueItem[],
  rules: readonly ExclusionRule[],
): PrunedMap {
  if (rules.length === 0) {
    return { pages, queue, removedPages: 0, removedQueue: 0, removedLinks: 0 };
  }
  const excludedIds = new Set<string>();
  for (const page of pages) {
    if (
      matchesExclusions(page.url, rules) ||
      page.aliases.some((alias) => matchesExclusions(alias, rules))
    ) {
      excludedIds.add(page.id);
    }
  }

  const nextPages: MappedPage[] = [];
  let removedLinks = 0;
  for (const page of pages) {
    if (excludedIds.has(page.id)) continue;
    let next = page;
    if (next.parentId && excludedIds.has(next.parentId)) {
      next = {
        ...next,
        parentId: null,
        parentLinkId: null,
        viaExternal: false,
        col: 0,
      };
    }
    if (next.data) {
      const data = filterPageDataLinks(next.data, rules);
      if (data !== next.data) {
        removedLinks += next.data.links.length - data.links.length;
        next = { ...next, data };
      }
    }
    nextPages.push(next);
  }

  const nextQueue = queue.filter(
    (item) => !excludedIds.has(item.fromPageId) && !matchesExclusions(item.url, rules),
  );

  return {
    pages: nextPages,
    queue: nextQueue,
    removedPages: excludedIds.size,
    removedQueue: queue.length - nextQueue.length,
    removedLinks,
  };
}

export function filterDraftWithExclusions<
  T extends { url: string; aliases: string[]; data?: PageData },
  Q extends { url: string },
>(
  draft: T,
  internalQueue: Q[],
  rules: readonly ExclusionRule[],
): { draft: T; internalQueue: Q[] } | null {
  if (
    matchesExclusions(draft.url, rules) ||
    draft.aliases.some((alias) => matchesExclusions(alias, rules))
  ) {
    return null;
  }
  const nextDraft =
    draft.data && rules.length > 0
      ? { ...draft, data: filterPageDataLinks(draft.data, rules) }
      : draft;
  return {
    draft: nextDraft,
    internalQueue: internalQueue.filter(
      (item) => !matchesExclusions(canonicalUrlKey(item.url), rules),
    ),
  };
}

export function exclusionRuleLabel(rule: ExclusionRule): string {
  return `${rule.kind === 'site' ? 'Site' : 'Pattern'} · ${rule.value}`;
}
