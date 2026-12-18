export type CrossLinkMode = 'exact' | 'site';
export type RenderFallback = 'compact' | 'retry';

export interface AppSettings {
  /** Draw cross-links between mapped sites. */
  crossLinks: boolean;
  /** exact: page-to-page when mapped, else site cluster; site: always target the site cluster. */
  crossLinkMode: CrossLinkMode;
  /** Queue and fetch external link targets into their own site clusters. */
  fetchExternal: boolean;
  /** What a card shows when its page cannot render inside the frame. */
  renderFallback: RenderFallback;
  /** Quiet mode: unrendered cards wait under a soft cloud until clicked. */
  cloudMode: boolean;
  /** Full page: clicking a card fetches and renders that whole page on demand. */
  fullPage: boolean;
  /** Skip robots.txt checks at the user's request after they accept the agreement. */
  ignoreRobots: boolean;
  /** When the user accepted the ignore-robots agreement, stored in browser storage. */
  robotsAcceptedAt: string | null;
}

export const SETTINGS_KEY = 'webmapper.settings';

export const DEFAULT_SETTINGS: AppSettings = {
  crossLinks: true,
  crossLinkMode: 'exact',
  fetchExternal: false,
  renderFallback: 'compact',
  cloudMode: false,
  fullPage: false,
  ignoreRobots: false,
  robotsAcceptedAt: null,
};

export function normalizeSettings(raw: unknown): AppSettings {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const robotsAcceptedAt =
    typeof input.robotsAcceptedAt === 'string' && input.robotsAcceptedAt.trim()
      ? input.robotsAcceptedAt
      : null;
  return {
    crossLinks: typeof input.crossLinks === 'boolean' ? input.crossLinks : DEFAULT_SETTINGS.crossLinks,
    crossLinkMode: input.crossLinkMode === 'site' ? 'site' : 'exact',
    fetchExternal:
      typeof input.fetchExternal === 'boolean' ? input.fetchExternal : DEFAULT_SETTINGS.fetchExternal,
    renderFallback: input.renderFallback === 'retry' ? 'retry' : 'compact',
    cloudMode: typeof input.cloudMode === 'boolean' ? input.cloudMode : DEFAULT_SETTINGS.cloudMode,
    fullPage: typeof input.fullPage === 'boolean' ? input.fullPage : DEFAULT_SETTINGS.fullPage,
    ignoreRobots:
      input.ignoreRobots === true && robotsAcceptedAt !== null
        ? true
        : DEFAULT_SETTINGS.ignoreRobots,
    robotsAcceptedAt,
  };
}

/** True only when the toggle is on and a saved agreement exists in this browser. */
export function ignoreRobotsActive(): boolean {
  const settings = readSettings();
  return settings.ignoreRobots === true && Boolean(settings.robotsAcceptedAt);
}

export function readSettings(): AppSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AppSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(normalizeSettings(settings)));
  } catch {
    // Storage can be unavailable in private modes; settings still apply for this session.
  }
}
