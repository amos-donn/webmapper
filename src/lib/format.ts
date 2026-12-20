export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function fmt(value: number): string {
  return value.toFixed(1);
}

import type { MappedPage } from '../../shared/types';

export function readTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(date);
}

export function pagePath(page: MappedPage): string {
  try {
    const url = new URL(page.url);
    return `${url.pathname || '/'}${url.search}`;
  } catch {
    return '/';
  }
}
