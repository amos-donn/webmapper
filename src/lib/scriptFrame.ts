import { MAX_LINKS_PER_PAGE } from '../../shared/types';

export interface ScriptFrameLink {
  url: string;
  label: string;
}

export interface ScriptFrameContent {
  title: string;
  text: string;
  links: ScriptFrameLink[];
}

export interface ScriptFrameMessage extends ScriptFrameContent {
  phase: 'ready' | 'empty';
}

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/**
 * Validate the one-way message sent by our bridge inside an opaque-origin
 * srcdoc frame. Only plain text and http(s) links are accepted; nothing here
 * is evaluated or inserted as HTML.
 */
export function parseScriptFrameMessage(raw: unknown): ScriptFrameMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  if (input.source !== 'webmapper-script-frame') return null;
  if (input.phase !== 'ready' && input.phase !== 'empty') return null;
  const title = clean(input.title, 160);
  const text = clean(input.text, 1400);
  const links: ScriptFrameLink[] = [];
  const seen = new Set<string>();
  if (Array.isArray(input.links)) {
    for (const item of input.links) {
      if (links.length >= MAX_LINKS_PER_PAGE) break;
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.url !== 'string') continue;
      let parsed: URL;
      try {
        parsed = new URL(entry.url);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      parsed.hash = '';
      const url = parsed.href;
      if (seen.has(url)) continue;
      seen.add(url);
      const label = clean(entry.label, 120) || parsed.hostname;
      links.push({ url, label });
    }
  }
  return { phase: input.phase, title, text, links };
}
