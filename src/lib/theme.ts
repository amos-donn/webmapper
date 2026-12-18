export type Theme = 'light' | 'dark';

/** Theme preference chosen by the user. Separate from saved maps and scrapes. */
export const THEME_KEY = 'webmapper.theme';

export function systemTheme(): Theme {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function readStoredTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(THEME_KEY);
    return value === 'dark' || value === 'light' ? value : null;
  } catch {
    return null;
  }
}

export function saveThemePreference(theme: Theme): void {
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage can be unavailable; the theme still changes for this visit.
  }
}

export function resolveInitialTheme(): Theme {
  const shown = document.documentElement.dataset.theme;
  if (shown === 'dark' || shown === 'light') return shown;
  return readStoredTheme() ?? systemTheme();
}

export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'dark' ? '#181817' : '#faf9f6';
}

export function watchSystemTheme(onChange: (theme: Theme) => void): () => void {
  let media: MediaQueryList | null = null;
  try {
    media = window.matchMedia('(prefers-color-scheme: dark)');
  } catch {
    return () => {};
  }
  const handle = () => {
    if (readStoredTheme() === null) onChange(media?.matches ? 'dark' : 'light');
  };
  media.addEventListener?.('change', handle);
  return () => media?.removeEventListener?.('change', handle);
}
