import { DEFAULT_CARD_DISPLAY, type CardDisplay } from '../../shared/types';

export interface CardDisplayOption {
  key: string;
  label: string;
  value: CardDisplay;
}

export const CARD_DISPLAY_OPTIONS: CardDisplayOption[] = [
  {
    key: 'url,links',
    label: 'URL and link count',
    value: { title: false, url: true, links: true },
  },
  {
    key: 'title,url,links',
    label: 'Title, URL, and link count',
    value: { title: true, url: true, links: true },
  },
  {
    key: 'title,url',
    label: 'Title and URL',
    value: { title: true, url: true, links: false },
  },
  {
    key: 'title,links',
    label: 'Title and link count',
    value: { title: true, url: false, links: true },
  },
  {
    key: 'url',
    label: 'URL only',
    value: { title: false, url: true, links: false },
  },
  {
    key: 'title',
    label: 'Title only',
    value: { title: true, url: false, links: false },
  },
  {
    key: 'links',
    label: 'Link count only',
    value: { title: false, url: false, links: true },
  },
];

export function cardDisplayKey(display: CardDisplay): string {
  const key = CARD_DISPLAY_OPTIONS.find(
    (option) =>
      option.value.title === display.title &&
      option.value.url === display.url &&
      option.value.links === display.links,
  )?.key;
  return key ?? 'url,links';
}

export function cardDisplayFromKey(key: string): CardDisplay {
  return CARD_DISPLAY_OPTIONS.find((option) => option.key === key)?.value ?? DEFAULT_CARD_DISPLAY;
}

export function normalizeCardDisplay(raw: unknown): CardDisplay {
  if (!raw || typeof raw !== 'object') return DEFAULT_CARD_DISPLAY;
  const obj = raw as Record<string, unknown>;
  const next: CardDisplay = {
    title: typeof obj.title === 'boolean' ? obj.title : DEFAULT_CARD_DISPLAY.title,
    url: typeof obj.url === 'boolean' ? obj.url : DEFAULT_CARD_DISPLAY.url,
    links: typeof obj.links === 'boolean' ? obj.links : DEFAULT_CARD_DISPLAY.links,
  };
  if (!next.title && !next.url && !next.links) return DEFAULT_CARD_DISPLAY;
  return next;
}
