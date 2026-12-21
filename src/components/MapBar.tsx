import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { MAX_RENDERED_CARDS, type CardDisplay } from '../../shared/types';
import { formatNumber } from '../../shared/url';
import { CARD_DISPLAY_OPTIONS, cardDisplayFromKey, cardDisplayKey } from '../lib/cardDisplay';
import {
  DEFAULT_CRAWL_SCOPE,
  hasCrawlRestriction,
  MAX_CRAWL_DEPTH,
  normalizeCrawlScope,
  type CrawlScope,
} from '../lib/crawlScope';
import type { LinkHealthSummary } from '../lib/linkHealth';
import {
  exclusionRuleLabel,
  type ExclusionRule,
} from '../lib/exclusions';
import {
  ALL_SITES,
  siteScopeLabel,
  type SiteSummary,
} from '../lib/sites';
import type { AppSettings } from '../lib/settings';
import { DAILY_CALL_LIMIT, useCallCounts } from '../lib/callCounter';
import { PRESET_LABELS, type ThemeSettings } from '../lib/customTheme';
import type { Theme } from '../lib/theme';
import {
  decodeScrapeCode,
  deleteNamedScrape,
  listSavedScrapes,
  readNamedScrape,
  savedScrapeCode,
  type RestoredMap,
  type SaveScrapeResult,
  type SavedScrapeSummary,
} from '../lib/savedMap';
import { Icon } from './Icons';

const ThemePanel = lazy(() =>
  import('./ThemePanel').then((module) => ({ default: module.ThemePanel })),
);

const preloadThemePanel = () => {
  void import('./ThemePanel');
};

interface MapBarProps {
  sites: SiteSummary[];
  totalPages: number;
  activeSite: string;
  onSiteChange: (site: string) => void;
  exclusions: ExclusionRule[];
  onAddExclusion: (raw: string) => boolean;
  onRemoveExclusion: (id: string) => void;
  cardDisplay: CardDisplay;
  onCardDisplayChange: (display: CardDisplay) => void;
  crawlScope: CrawlScope;
  onCrawlScopeChange: (scope: CrawlScope) => void;
  linkHealth: LinkHealthSummary;
  retryingPageIds: ReadonlySet<string>;
  retryingFailed: boolean;
  onRetryPage: (pageId: string) => void;
  onRetryFailed: () => void;
  onShowPage: (pageId: string) => void;
  settings: AppSettings;
  onSettingsChange: (patch: Partial<AppSettings>) => void;
  onUnloadRenders: () => void;
  openToolsNonce: number;
  theme: Theme;
  themeSettings: ThemeSettings | null;
  onThemeSettingsChange: (next: ThemeSettings) => void;
  onBuiltInTheme: (mode: Theme) => void;
  pageTarget: number;
  defaultScrapeName: string;
  onSaveScrape: (name: string) => SaveScrapeResult;
  onOpenScrape: (restored: RestoredMap, name: string) => void;
  onNotice: (message: string) => void;
  viewMode: 'map' | 'compact';
  onViewModeChange: (mode: 'map' | 'compact') => void;
  onStartPresentation: (site: string) => void;
  presentableSites: ReadonlySet<string>;
  onDeleteSite: (site: string) => void;
  onOpenSiteInteract: (site: string) => void;
}

type Panel = 'tools' | 'saved' | null;

function savedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function MapBar({
  sites,
  totalPages,
  activeSite,
  onSiteChange,
  exclusions,
  onAddExclusion,
  onRemoveExclusion,
  cardDisplay,
  onCardDisplayChange,
  crawlScope,
  onCrawlScopeChange,
  linkHealth,
  retryingPageIds,
  retryingFailed,
  onRetryPage,
  onRetryFailed,
  onShowPage,
  settings,
  onSettingsChange,
  onUnloadRenders,
  openToolsNonce,
  theme,
  themeSettings,
  onThemeSettingsChange,
  onBuiltInTheme,
  pageTarget,
  defaultScrapeName,
  onSaveScrape,
  onOpenScrape,
  onNotice,
  viewMode,
  onViewModeChange,
  onStartPresentation,
  presentableSites,
  onDeleteSite,
  onOpenSiteInteract,
}: MapBarProps) {
  const barRef = useRef<HTMLDivElement>(null);
  const settingsToggleRef = useRef<HTMLButtonElement>(null);
  const settingsCloseRef = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [siteMenu, setSiteMenu] = useState<{ site: string; top: number; left: number } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [robotsAgreed, setRobotsAgreed] = useState(false);
  const callState = useCallCounts();
  const dailyPercent = Math.max(0, Math.min(100, (callState.dailyCalls / DAILY_CALL_LIMIT) * 100));
  const siteMenuRef = useRef<HTMLDivElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const deleteConfirmRef = useRef<HTMLButtonElement>(null);
  const menuButtonRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const [exclusionInput, setExclusionInput] = useState('');
  const [prefixInput, setPrefixInput] = useState(crawlScope.pathPrefix);
  const [depthInput, setDepthInput] = useState(
    crawlScope.maxDepth === null ? '' : String(crawlScope.maxDepth),
  );
  const [showOkLinks, setShowOkLinks] = useState(false);
  const [scrapeName, setScrapeName] = useState(defaultScrapeName);
  const [savedList, setSavedList] = useState<SavedScrapeSummary[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [codeItem, setCodeItem] = useState<{ id: string; name: string; code: string } | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [shareInput, setShareInput] = useState('');
  const [shareError, setShareError] = useState<string | null>(null);
  const codeAreaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (panel !== 'tools') return;
    setPrefixInput(crawlScope.pathPrefix);
    setDepthInput(crawlScope.maxDepth === null ? '' : String(crawlScope.maxDepth));
  }, [panel, crawlScope.pathPrefix, crawlScope.maxDepth]);

  useEffect(() => {
    if (panel === 'tools') setShowOkLinks(false);
  }, [panel]);

  const healthProblems = linkHealth.entries.filter((entry) => entry.status !== 'ok');
  const healthOk = linkHealth.entries.filter((entry) => entry.status === 'ok');
  const healthVisible = showOkLinks ? [...healthProblems, ...healthOk] : healthProblems;

  const handleCrawlScopeSubmit = (event: FormEvent) => {
    event.preventDefault();
    const next = normalizeCrawlScope({
      pathPrefix: prefixInput,
      maxDepth: depthInput.trim() === '' ? null : depthInput,
    });
    setPrefixInput(next.pathPrefix);
    setDepthInput(next.maxDepth === null ? '' : String(next.maxDepth));
    onCrawlScopeChange(next);
  };

  const handleCrawlScopeClear = () => {
    setPrefixInput('');
    setDepthInput('');
    onCrawlScopeChange(DEFAULT_CRAWL_SCOPE);
  };

  useEffect(() => {
    if (!panel) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && barRef.current && !barRef.current.contains(target)) {
        setPanel(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const wasSettings = panel === 'tools';
      setPanel(null);
      if (wasSettings) {
        window.requestAnimationFrame(() => {
          settingsToggleRef.current?.focus({ preventScroll: true });
        });
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [panel]);

  useEffect(() => {
    if (panel !== 'tools') return;
    const raf = window.requestAnimationFrame(() => {
      settingsCloseRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [panel]);

  useEffect(() => {
    if (panel === 'saved') setSavedList(listSavedScrapes());
  }, [panel]);

  useEffect(() => {
    if (openToolsNonce > 0) setPanel('tools');
  }, [openToolsNonce]);

  useEffect(() => {
    if (!codeItem) return;
    const el = codeAreaRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.select();
  }, [codeItem]);

  const scopeLabel = siteScopeLabel(activeSite);
  const activeThemeName = themeSettings
    ? PRESET_LABELS[themeSettings.preset] ?? 'Custom'
    : PRESET_LABELS[theme] ?? theme;

  const toggleTools = () => {
    setSiteMenu(null);
    setPanel((current) => (current === 'tools' ? null : 'tools'));
  };

  const toggleSaved = () => {
    setSiteMenu(null);
    if (panel === 'saved') {
      setPanel(null);
      return;
    }
    setPanel('saved');
    setScrapeName(defaultScrapeName);
    setSaveError(null);
    setSaveNote(null);
    setCodeItem(null);
    setCopiedCode(false);
    setShareError(null);
    setSavedList(listSavedScrapes());
  };

  const handleExclusionSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const raw = exclusionInput.trim();
    if (!raw) return;
    const added = onAddExclusion(raw);
    if (added) setExclusionInput('');
  };

  const handleSave = () => {
    const result = onSaveScrape(scrapeName);
    if (!result.ok) {
      setSaveError(result.error ?? 'Could not save this scrape.');
      setSaveNote(null);
      return;
    }
    setSaveError(null);
    setSaveNote(result.overwritten ? 'Updated this saved scrape.' : 'Saved this scrape.');
    setSavedList(listSavedScrapes());
  };

  const handleOpen = (id: string, name: string) => {
    const restored = readNamedScrape(id);
    if (!restored) {
      setSaveError('Could not read this saved scrape.');
      setSavedList(listSavedScrapes());
      return;
    }
    setPanel(null);
    onOpenScrape(restored, name);
  };

  const handleCode = (id: string, name: string) => {
    const code = savedScrapeCode(id);
    if (!code) {
      setSaveError('Could not read this saved scrape.');
      return;
    }
    setSaveError(null);
    setCopiedCode(false);
    setCodeItem({ id, name, code });
  };

  const handleCopyCode = async () => {
    if (!codeItem) return;
    try {
      await navigator.clipboard.writeText(codeItem.code);
      setCopiedCode(true);
    } catch {
      codeAreaRef.current?.focus();
      codeAreaRef.current?.select();
      onNotice('Select the code and copy it.');
    }
  };

  const handleDelete = (id: string, name: string) => {
    const removed = deleteNamedScrape(id);
    if (!removed) {
      setSaveError('That saved scrape was already removed.');
    } else {
      setSaveError(null);
      setSaveNote(`Deleted “${name}”.`);
    }
    setCodeItem((current) => (current?.id === id ? null : current));
    setSavedList(listSavedScrapes());
  };

  const handleOpenCode = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const raw = shareInput.trim();
    if (!raw) {
      setShareError('Paste a share code first.');
      return;
    }
    const restored = decodeScrapeCode(raw);
    if (!restored) {
      setShareError('That share code is not valid. Paste the whole code and try again.');
      return;
    }
    setShareError(null);
    setShareInput('');
    setPanel(null);
    onOpenScrape(restored, 'Shared scrape');
  };

  const toggleSiteMenu = (site: string, button: HTMLButtonElement) => {
    setPanel(null);
    setSiteMenu((current) => {
      if (current?.site === site) return null;
      const rect = button.getBoundingClientRect();
      const menuWidth = 196;
      const menuHeight = 176;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
      const top =
        rect.bottom + 6 + menuHeight > window.innerHeight
          ? Math.max(8, rect.top - menuHeight - 6)
          : rect.bottom + 6;
      return { site, top, left };
    });
  };

  const closeSiteMenu = (restoreFocus = false) => {
    const site = siteMenu?.site;
    setSiteMenu(null);
    if (restoreFocus && site) {
      window.requestAnimationFrame(() => menuButtonRefs.current.get(site)?.focus());
    }
  };

  const runSiteAction = (action: 'show' | 'delete' | 'interact', site: string) => {
    if (action === 'delete') {
      setSiteMenu(null);
      setPendingDelete(site);
      return;
    }
    closeSiteMenu();
    if (action === 'show') {
      if (presentableSites.has(site)) onStartPresentation(site);
    } else if (action === 'interact') {
      onOpenSiteInteract(site);
    }
  };

  const handleSiteMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const menu = siteMenuRef.current;
    if (!menu) return;
    const items = Array.from(
      menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    );
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeSiteMenu(true);
      return;
    }
    if (event.key === 'Tab') {
      closeSiteMenu();
      return;
    }
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length].focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length].focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1].focus();
    }
  };

  const closeDeleteDialog = (restoreFocus: boolean) => {
    const site = pendingDelete;
    setPendingDelete(null);
    if (restoreFocus && site) {
      window.requestAnimationFrame(() => menuButtonRefs.current.get(site)?.focus());
    }
  };

  useEffect(() => {
    if (!siteMenu) return;
    const menu = siteMenuRef.current;
    if (menu) {
      const first = menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      first?.focus({ preventScroll: true });
    }
    const onPointerDown = (event: PointerEvent) => {
      const targetNode = event.target as Element | null;
      if (targetNode && siteMenuRef.current?.contains(targetNode)) return;
      if (targetNode?.closest('[data-site-menu-button]')) return;
      setSiteMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        const site = siteMenu.site;
        setSiteMenu(null);
        window.requestAnimationFrame(() => menuButtonRefs.current.get(site)?.focus());
      }
    };
    const onResize = () => setSiteMenu(null);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
    };
  }, [siteMenu]);

  useEffect(() => {
    if (!pendingDelete) return;
    deleteCancelRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        const site = pendingDelete;
        setPendingDelete(null);
        window.requestAnimationFrame(() => menuButtonRefs.current.get(site)?.focus());
        return;
      }
      if (event.key !== 'Tab') return;
      const buttons = [deleteCancelRef.current, deleteConfirmRef.current].filter(
        (item): item is HTMLButtonElement => Boolean(item),
      );
      if (buttons.length === 0) return;
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (event.shiftKey) {
        if (index <= 0) {
          event.preventDefault();
          buttons[buttons.length - 1].focus();
        }
      } else if (index === -1 || index === buttons.length - 1) {
        event.preventDefault();
        buttons[0].focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pendingDelete]);

  const deleteSiteSummary = pendingDelete
    ? sites.find((item) => item.site === pendingDelete)
    : undefined;

  return (
    <div className="mapbar" ref={barRef} data-mapbar="true">
      <div className="site-tabs-wrap">
        <span className="site-tabs-label">Scope</span>
        <div className="site-tabs" role="tablist" aria-label="Show and act on all sites or one site">
          <button
            type="button"
            role="tab"
            aria-selected={activeSite === ALL_SITES}
            className={`site-tab${activeSite === ALL_SITES ? ' is-active' : ''}`}
            data-site-tab={ALL_SITES}
            title="Show all sites. Crawl, Sitemap and Load more act across all sites."
            onClick={() => onSiteChange(ALL_SITES)}
          >
            <span>All sites</span>
            <span className="site-tab-count">{formatNumber(totalPages)}</span>
          </button>
          {sites.map((site) => {
            const menuOpen = siteMenu?.site === site.site;
            return (
              <div key={site.site} className="site-tab-group" role="presentation">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeSite === site.site}
                  className={`site-tab${activeSite === site.site ? ' is-active' : ''}`}
                  data-site-tab={site.site}
                  title={`Show only ${site.site}. Crawl, Sitemap and Load more act on ${site.site}.`}
                  onClick={() => onSiteChange(site.site)}
                >
                  <span className="site-tab-name">{site.site}</span>
                  <span className="site-tab-count">{formatNumber(site.count)}</span>
                </button>
                <button
                  type="button"
                  className={`site-tab-menu-btn${menuOpen ? ' is-open' : ''}`}
                  ref={(node) => {
                    if (node) menuButtonRefs.current.set(site.site, node);
                    else menuButtonRefs.current.delete(site.site);
                  }}
                  onClick={(event) => toggleSiteMenu(site.site, event.currentTarget)}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-controls={menuOpen ? 'site-menu-popover' : undefined}
                  aria-label={`Actions for ${site.site}`}
                  title={`Actions for ${site.site}: Show, Delete, Interact`}
                  data-site-menu-button={site.site}
                >
                  <Icon name="dots" size={14} />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {siteMenu ? (
        <div
          ref={siteMenuRef}
          id="site-menu-popover"
          className="site-menu"
          role="menu"
          aria-label={`Actions for ${siteMenu.site}`}
          data-site-menu={siteMenu.site}
          style={{ top: siteMenu.top, left: siteMenu.left }}
          onKeyDown={handleSiteMenuKeyDown}
        >
          <button
            type="button"
            role="menuitem"
            className="site-menu-item"
            data-site-action="show"
            disabled={!presentableSites.has(siteMenu.site)}
            title={
              presentableSites.has(siteMenu.site)
                ? `Show ${siteMenu.site} as a presentation`
                : 'Wait for a page on this site to finish loading'
            }
            onClick={() => runSiteAction('show', siteMenu.site)}
          >
            <Icon name="play" size={13} />
            <span>Show</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="site-menu-item is-danger"
            data-site-action="delete"
            onClick={() => runSiteAction('delete', siteMenu.site)}
          >
            <Icon name="trash" size={13} />
            <span>Delete</span>
          </button>
          <div className="site-menu-rule" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="site-menu-item"
            data-site-action="interact"
            onClick={() => runSiteAction('interact', siteMenu.site)}
          >
            <Icon name="lock" size={13} />
            <span>Open in Interact</span>
          </button>
        </div>
      ) : null}

      <span className="scope-note" data-scope-label={scopeLabel}>
        Actions: <strong>{scopeLabel}</strong>
      </span>

      <div className="mapbar-actions">
        <div className="view-switch" role="group" aria-label="View mode">
          <button
            type="button"
            className={`view-switch-btn${viewMode === 'map' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'map'}
            data-view-mode="map"
            onClick={() => onViewModeChange('map')}
            title="Map view: cards on a canvas"
          >
            Map
          </button>
          <button
            type="button"
            className={`view-switch-btn${viewMode === 'compact' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'compact'}
            data-view-mode="compact"
            onClick={() => onViewModeChange('compact')}
            title="Compact view: a tight grid of page thumbnails"
          >
            Compact
          </button>
        </div>
        <div
          className="fullpage-switch"
          role="group"
          aria-label="Full page scroll"
          data-full-page-toggle="true"
          title="Full page scroll. Off: cards keep their top preview. On: click a page to fetch and read the whole page in a scrollable viewer, only on demand."
        >
          <span className="fullpage-switch-label">Full page</span>
          <button
            type="button"
            className={`fullpage-switch-btn${settings.fullPage ? '' : ' is-active'}`}
            aria-pressed={!settings.fullPage}
            onClick={() => onSettingsChange({ fullPage: false })}
            data-full-page-mode="off"
            title="Full page Off: cards keep today's top preview"
          >
            Off
          </button>
          <button
            type="button"
            className={`fullpage-switch-btn${settings.fullPage ? ' is-active' : ''}`}
            aria-pressed={settings.fullPage}
            onClick={() => onSettingsChange({ fullPage: true })}
            data-full-page-mode="on"
            title="Full page On: click any page to fetch and scroll the whole page"
          >
            On
          </button>
        </div>
        <button
          ref={settingsToggleRef}
          type="button"
          className={`mapbar-btn${panel === 'tools' ? ' is-active' : ''}`}
          onClick={toggleTools}
          aria-expanded={panel === 'tools'}
          aria-controls="map-settings-panel"
          data-tools-toggle="true"
          data-settings-toggle="true"
          aria-label="Settings"
          title="Settings: theme, exclusions, crawl scope, card contents and limits"
          onPointerEnter={preloadThemePanel}
          onFocus={preloadThemePanel}
          onTouchStart={preloadThemePanel}
        >
          <Icon name="sliders" size={14} />
          <span>Settings</span>
        </button>
        <button
          type="button"
          className={`mapbar-btn${panel === 'saved' ? ' is-active' : ''}`}
          onClick={toggleSaved}
          aria-expanded={panel === 'saved'}
          aria-controls="saved-scrapes-panel"
          data-saved-toggle="true"
          aria-label="Saved scrapes"
          title="Saved scrapes: save, reopen or delete this map"
        >
          <Icon name="bookmark" size={14} />
          <span>Saved</span>
        </button>
      </div>

      {panel === 'tools' ? (
        <div className="map-popover tools-popover settings-popover" id="map-settings-panel" role="dialog" aria-label="Settings" data-tools-panel="true" data-settings-panel="true">
          <div className="popover-head">
            <span className="eyebrow">Settings</span>
            <button
              ref={settingsCloseRef}
              type="button"
              className="popover-close"
              onClick={() => {
                setPanel(null);
                window.requestAnimationFrame(() => {
                  settingsToggleRef.current?.focus({ preventScroll: true });
                });
              }}
              aria-label="Close settings"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
          <div className="popover-scroll">
            <section className="tool-section settings-theme-section" data-settings-theme="true">
              <div className="tool-title-row">
                <div className="tool-title">Theme</div>
                <span className="settings-theme-name" data-settings-theme-name="true">{activeThemeName}</span>
              </div>
              <div className="setting-field">
                <div className="setting-row is-choice">
                  <span className="setting-label">Light or dark</span>
                  <div
                    className="theme-mode-switch"
                    role="group"
                    aria-label="Light or dark theme"
                    data-theme-mode-switch="true"
                    data-theme-state={theme}
                  >
                    <button
                      type="button"
                      className={`theme-mode-btn${theme === 'light' ? ' is-active' : ''}`}
                      aria-pressed={theme === 'light'}
                      onClick={() => onBuiltInTheme('light')}
                      data-theme-mode="light"
                      data-theme-toggle={theme === 'dark' ? 'true' : undefined}
                      data-theme-state={theme}
                      title={theme === 'dark' ? 'Switch to light theme' : 'Light theme'}
                    >
                      <Icon name="sun" size={12} />
                      <span>Light</span>
                    </button>
                    <button
                      type="button"
                      className={`theme-mode-btn${theme === 'dark' ? ' is-active' : ''}`}
                      aria-pressed={theme === 'dark'}
                      onClick={() => onBuiltInTheme('dark')}
                      data-theme-mode="dark"
                      data-theme-toggle={theme === 'light' ? 'true' : undefined}
                      data-theme-state={theme}
                      title={theme === 'light' ? 'Switch to dark theme' : 'Dark theme'}
                    >
                      <Icon name="moon" size={12} />
                      <span>Dark</span>
                    </button>
                  </div>
                </div>
                <p className="setting-hint">
                  Switch between the built-in light and dark themes. Presets below set the full scheme, including fonts and colours.
                </p>
              </div>
              <Suspense fallback={<p className="setting-hint">Loading theme controls…</p>}>
                <ThemePanel
                  theme={theme}
                  settings={themeSettings}
                  onChange={onThemeSettingsChange}
                  onBuiltIn={onBuiltInTheme}
                />
              </Suspense>
            </section>

            <div className="tool-rule" />

            <section className="tool-section">
              <div className="tool-title">Exclude links</div>
              <form className="tool-inline" onSubmit={handleExclusionSubmit}>
                <input
                  type="text"
                  value={exclusionInput}
                  onChange={(event) => setExclusionInput(event.target.value)}
                  placeholder="Site or URL pattern"
                  aria-label="Site or URL pattern to exclude"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  data-exclusion-input="true"
                />
                <button type="submit" className="tool-inline-btn" data-exclusion-add="true">
                  Exclude
                </button>
              </form>
              <p className="tool-hint">
                Type a site like macrumors.com, or a URL pattern with * for any text. Matching cards,
                links and queued pages are removed.
              </p>
              {exclusions.length > 0 ? (
                <ul className="exclusion-list" aria-label="Excluded sites and patterns">
                  {exclusions.map((rule) => (
                    <li
                      key={rule.id}
                      className="exclusion-row"
                      data-exclusion-rule={`${rule.kind}:${rule.value}`}
                    >
                      <span className="exclusion-text">
                        <span className="exclusion-kind">{rule.kind === 'site' ? 'Site' : 'Pattern'}</span>
                        <span className="exclusion-value">{rule.value}</span>
                      </span>
                      <button
                        type="button"
                        className="exclusion-remove"
                        onClick={() => onRemoveExclusion(rule.id)}
                        aria-label={`Remove exclusion ${exclusionRuleLabel(rule)}`}
                        title="Remove this rule"
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="tool-empty">No exclusions yet.</p>
              )}
            </section>

            <div className="tool-rule" />

            <section className="tool-section">
              <label className="tool-field" htmlFor="card-display-select">
                <span className="tool-title">Card shows</span>
                <select
                  id="card-display-select"
                  value={cardDisplayKey(cardDisplay)}
                  onChange={(event) => onCardDisplayChange(cardDisplayFromKey(event.target.value))}
                  data-card-display="true"
                >
                  {CARD_DISPLAY_OPTIONS.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="tool-hint">Choose what appears in each card header. The default keeps the clean URL and link count.</p>
            </section>

            <div className="tool-rule" />

            <section className="tool-section">
              <div className="tool-title">Card limit</div>
              <p className="tool-hint">
                {Number.isFinite(pageTarget)
                  ? `${formatNumber(pageTarget)} cards per site.`
                  : 'No card limit per site.'}{' '}
                Set it with Stop at in the top bar. Exclusions, card display and saved scrapes stay
                with this map.
              </p>
            </section>

            <div className="tool-rule" />

            <section className="tool-section" data-crawl-scope-section="true">
              <div className="tool-title-row">
                <div className="tool-title">Crawl scope</div>
                {hasCrawlRestriction(crawlScope) ? (
                  <button
                    type="button"
                    className="crawl-scope-clear"
                    onClick={handleCrawlScopeClear}
                    data-crawl-scope-clear="true"
                  >
                    Clear
                  </button>
                ) : null}
              </div>
              <form className="crawl-scope-form" onSubmit={handleCrawlScopeSubmit}>
                <label className="tool-field crawl-scope-field" htmlFor="crawl-scope-prefix">
                  <span className="crawl-scope-label">Path prefix</span>
                  <input
                    id="crawl-scope-prefix"
                    type="text"
                    value={prefixInput}
                    onChange={(event) => setPrefixInput(event.target.value)}
                    placeholder="/blog/"
                    aria-label="Crawl path prefix"
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    data-crawl-prefix="true"
                  />
                </label>
                <label className="tool-field crawl-scope-field" htmlFor="crawl-scope-depth">
                  <span className="crawl-scope-label">Max depth</span>
                  <input
                    id="crawl-scope-depth"
                    type="number"
                    min={0}
                    max={MAX_CRAWL_DEPTH}
                    step={1}
                    inputMode="numeric"
                    value={depthInput}
                    onChange={(event) => setDepthInput(event.target.value)}
                    placeholder="Any"
                    aria-label="Maximum link depth from start page"
                    data-crawl-depth="true"
                  />
                </label>
                <button
                  type="submit"
                  className="tool-inline-btn crawl-scope-apply"
                  data-crawl-scope-apply="true"
                >
                  Apply
                </button>
              </form>
              <p className="tool-hint" data-crawl-scope-hint="true">
                {hasCrawlRestriction(crawlScope)
                  ? `Active: ${[
                      crawlScope.pathPrefix && crawlScope.pathPrefix !== '/'
                        ? `path ${crawlScope.pathPrefix}`
                        : '',
                      crawlScope.maxDepth !== null ? `depth ${crawlScope.maxDepth}` : '',
                    ]
                      .filter(Boolean)
                      .join(', ')}. `
                  : ''}
                Only queue links under the path prefix, up to the max depth from each start page.
                Depth 0 keeps start pages only. Leave a field blank for no limit.
              </p>
            </section>

            <div className="tool-rule" />

            <section className="tool-section" data-link-health-section="true">
              <div className="tool-title-row">
                <div className="tool-title">Link health</div>
                {linkHealth.failedPageCount > 0 ? (
                  <button
                    type="button"
                    className="health-retry-all"
                    onClick={onRetryFailed}
                    disabled={retryingFailed}
                    data-retry-failed="true"
                  >
                    {retryingFailed
                      ? 'Retrying…'
                      : `Retry failed (${formatNumber(linkHealth.failedPageCount)})`}
                  </button>
                ) : null}
              </div>
              <div className="health-summary" aria-label="Link health counts">
                <span className="health-count is-ok" data-health-count="ok">
                  <strong>{formatNumber(linkHealth.counts.ok)}</strong> OK
                </span>
                <span className="health-count is-failed" data-health-count="failed">
                  <strong>{formatNumber(linkHealth.counts.failed)}</strong> failed
                </span>
                <span className="health-count is-broken" data-health-count="broken">
                  <strong>{formatNumber(linkHealth.counts.broken)}</strong> broken
                </span>
              </div>
              <p className="tool-hint">
                Counts cover links on mapped pages that point to a mapped card. Broken means the
                page is gone or cannot be read. Failed means the fetch did not work.
              </p>
              {linkHealth.entries.length === 0 ? (
                <p className="tool-empty">No mapped links yet.</p>
              ) : (
                <>
                  {healthVisible.length === 0 ? (
                    <p className="tool-empty" data-health-clear="true">
                      No failed or broken links.
                    </p>
                  ) : (
                    <ul className="health-list" aria-label="Link health list">
                      {healthVisible.map((entry) => {
                        const sourceText = `${entry.sourceLabel}${
                          entry.sources > 1 ? ` · ${entry.sources} links` : ''
                        }${entry.errorMessage ? ` · ${entry.errorMessage}` : ''}`;
                        const statusLabel =
                          entry.status === 'ok'
                            ? 'OK'
                            : entry.status === 'failed'
                              ? 'Failed'
                              : 'Broken';
                        const retrying = Boolean(
                          entry.targetPageId && retryingPageIds.has(entry.targetPageId),
                        );
                        return (
                          <li
                            key={entry.key}
                            className={`health-row is-${entry.status}`}
                            data-health-row={entry.status}
                            data-health-url={entry.url}
                            data-health-target={entry.targetPageId ?? undefined}
                          >
                            <div className="health-main">
                              <span className={`health-tag is-${entry.status}`}>{statusLabel}</span>
                              <span className="health-text">
                                <span className="health-label" title={entry.label}>
                                  {entry.label}
                                </span>
                                <span className="health-url" title={entry.url}>
                                  {entry.url}
                                </span>
                                <span className="health-source" title={sourceText}>
                                  {sourceText}
                                </span>
                              </span>
                            </div>
                            <div className="health-actions">
                              {entry.targetPageId ? (
                                <button
                                  type="button"
                                  className="health-action"
                                  onClick={() => {
                                    onShowPage(entry.targetPageId!);
                                    setPanel(null);
                                  }}
                                  data-health-show={entry.targetPageId}
                                >
                                  Show
                                </button>
                              ) : null}
                              {entry.status !== 'ok' && entry.targetPageId ? (
                                <button
                                  type="button"
                                  className="health-action"
                                  onClick={() => onRetryPage(entry.targetPageId!)}
                                  disabled={retrying}
                                  data-health-retry={entry.targetPageId}
                                >
                                  {retrying ? 'Retrying…' : 'Retry'}
                                </button>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {healthOk.length > 0 ? (
                    <button
                      type="button"
                      className="health-toggle"
                      onClick={() => setShowOkLinks((value) => !value)}
                      data-health-toggle-ok="true"
                    >
                      {showOkLinks
                        ? 'Hide OK links'
                        : `Show ${formatNumber(healthOk.length)} OK ${
                            healthOk.length === 1 ? 'link' : 'links'
                          }`}
                    </button>
                  ) : null}
                </>
              )}
            </section>

            <div className="tool-rule" />

            <section className="tool-section settings-box" data-settings-box="true">
              <div className="tool-title">Map behavior</div>
              <div className="setting-field" data-full-page-setting="true">
                <div className="setting-row is-choice">
                  <span className="setting-label">Full page scroll</span>
                  <div className="fullpage-seg" role="group" aria-label="Full page scroll setting">
                    <button
                      type="button"
                      className={`fullpage-seg-btn${settings.fullPage ? '' : ' is-active'}`}
                      aria-pressed={!settings.fullPage}
                      onClick={() => onSettingsChange({ fullPage: false })}
                      data-full-page-setting-mode="off"
                    >
                      Off
                    </button>
                    <button
                      type="button"
                      className={`fullpage-seg-btn${settings.fullPage ? ' is-active' : ''}`}
                      aria-pressed={settings.fullPage}
                      onClick={() => onSettingsChange({ fullPage: true })}
                      data-full-page-setting-mode="on"
                    >
                      On
                    </button>
                  </div>
                </div>
                <p className="setting-hint">
                  Off keeps today&rsquo;s top preview on cards. On loads only the page you click:
                  clicking a card fetches and renders that whole page in a scrollable viewer. No
                  full pages load upfront.
                </p>
              </div>
              <div className="setting-field">
                <label className="setting-row">
                  <span className="setting-label">Cross-links between sites</span>
                  <input
                    type="checkbox"
                    className="setting-input"
                    checked={settings.crossLinks}
                    onChange={(event) => onSettingsChange({ crossLinks: event.target.checked })}
                    data-setting="crossLinks"
                  />
                  <span className="setting-switch" aria-hidden="true">
                    <span className="setting-knob" />
                  </span>
                </label>
                <p className="setting-hint">Draw arrows between mapped sites. Off hides them.</p>
              </div>

              <label className="setting-field" htmlFor="cross-link-mode-select">
                <span className="setting-label">Cross-link target</span>
                <select
                  id="cross-link-mode-select"
                  className="setting-select"
                  value={settings.crossLinkMode}
                  onChange={(event) =>
                    onSettingsChange({
                      crossLinkMode: event.target.value === 'site' ? 'site' : 'exact',
                    })
                  }
                  data-setting="crossLinkMode"
                >
                  <option value="exact">Exact page links</option>
                  <option value="site">Site-level links</option>
                </select>
                <p className="setting-hint">
                  {settings.crossLinkMode === 'exact'
                    ? 'Use the mapped page when both exist; otherwise point at the target site cluster.'
                    : 'Always point at the nearest card in the target site cluster.'}
                </p>
              </label>

              <div className="setting-field">
                <label className="setting-row">
                  <span className="setting-label">Fetch external links too</span>
                  <input
                    type="checkbox"
                    className="setting-input"
                    checked={settings.fetchExternal}
                    onChange={(event) => onSettingsChange({ fetchExternal: event.target.checked })}
                    data-setting="fetchExternal"
                  />
                  <span className="setting-switch" aria-hidden="true">
                    <span className="setting-knob" />
                  </span>
                </label>
                <p className="setting-hint">
                  Off: external links are listed, not fetched. On: Crawl and Expand fetch them into their
                  own site clusters, one at a time{settings.ignoreRobots ? '.' : ', respecting robots.txt.'}
                </p>
              </div>

              <div className="setting-field" data-ignore-robots-setting="true">
                <label className="setting-row">
                  <span className="setting-label">Ignore robots.txt</span>
                  <input
                    type="checkbox"
                    className="setting-input"
                    checked={settings.ignoreRobots}
                    disabled={!settings.ignoreRobots && !robotsAgreed}
                    onChange={(event) => {
                      if (event.target.checked) {
                        if (!robotsAgreed && !settings.robotsAcceptedAt) return;
                        onSettingsChange({
                          ignoreRobots: true,
                          robotsAcceptedAt: settings.robotsAcceptedAt || new Date().toISOString(),
                        });
                      } else {
                        onSettingsChange({ ignoreRobots: false });
                      }
                    }}
                    data-setting="ignoreRobots"
                  />
                  <span className="setting-switch" aria-hidden="true">
                    <span className="setting-knob" />
                  </span>
                </label>
                {!settings.ignoreRobots ? (
                  <label className="robots-agreement">
                    <input
                      type="checkbox"
                      checked={robotsAgreed}
                      onChange={(event) => setRobotsAgreed(event.target.checked)}
                      data-robots-agreement="true"
                    />
                    <span>
                      Webmapper will ignore robots.txt at my request. This goes against the site owner&rsquo;s
                      stated wishes. I take full responsibility.
                    </span>
                  </label>
                ) : null}
                <p className="setting-hint">
                  {settings.ignoreRobots
                    ? 'On: Webmapper skips robots.txt checks for Map and Interact at your request. It still never passes bot challenges or CAPTCHAs.'
                    : 'Off by default. Tick the agreement first to turn it on. This does not unlock bot checks or CAPTCHAs.'}
                </p>
              </div>

              <label className="setting-field" htmlFor="render-fallback-select">
                <span className="setting-label">When a page cannot render</span>
                <select
                  id="render-fallback-select"
                  className="setting-select"
                  value={settings.renderFallback}
                  onChange={(event) =>
                    onSettingsChange({
                      renderFallback: event.target.value === 'retry' ? 'retry' : 'compact',
                    })
                  }
                  data-setting="renderFallback"
                >
                  <option value="compact">Compact card (title and URL)</option>
                  <option value="retry">Try again</option>
                </select>
                <p className="setting-hint">
                  {settings.renderFallback === 'compact'
                    ? 'Shows a clean card with the title and URL.'
                    : 'Adds a Try again action that re-reads the page.'}
                </p>
              </label>

              <div className="setting-field">
                <label className="setting-row">
                  <span className="setting-label">Cloud mode</span>
                  <input
                    type="checkbox"
                    className="setting-input"
                    checked={settings.cloudMode}
                    onChange={(event) => onSettingsChange({ cloudMode: event.target.checked })}
                    data-setting="cloudMode"
                  />
                  <span className="setting-switch" aria-hidden="true">
                    <span className="setting-knob" />
                  </span>
                </label>
                <p className="setting-hint">
                  Near-screen cards wait under a soft cloud. Hover lifts the cloud; a click shows the
                  real page; moving away unloads it again.
                </p>
              </div>

              <div className="setting-field">
                <button
                  type="button"
                  className="tool-inline-btn unload-renders-btn"
                  data-unload-renders="true"
                  onClick={onUnloadRenders}
                >
                  Unload renders
                </button>
                <p className="setting-hint">
                  Unloads rendered pages now. Only cards near the screen render, and at most{' '}
                  {MAX_RENDERED_CARDS} stay rendered at once.
                </p>
              </div>

              <div className="settings-calls" data-settings-calls="true">
                <div className="tool-title">Saving API calls</div>
                <div className="setting-field">
                  <label className="setting-row">
                    <span className="setting-label">Light mode</span>
                    <input
                      type="checkbox"
                      className="setting-input"
                      checked={settings.lightMode}
                      onChange={(event) => {
                        const on = event.target.checked;
                        onSettingsChange({
                          lightMode: on,
                          iframesOff: on,
                          externalFilesOff: on,
                          scriptsOff: on,
                        });
                      }}
                      data-setting="lightMode"
                    />
                    <span className="setting-switch" aria-hidden="true">
                      <span className="setting-knob" />
                    </span>
                  </label>
                  <p className="setting-hint">
                    One master switch. Turns Iframes off, External files off and Scripts off on
                    together.
                  </p>
                </div>

                <div className="setting-field">
                  <label className="setting-row">
                    <span className="setting-label">Iframes off</span>
                    <input
                      type="checkbox"
                      className="setting-input"
                      checked={settings.iframesOff}
                      onChange={(event) => {
                        const next = event.target.checked;
                        onSettingsChange({
                          iframesOff: next,
                          ...(settings.lightMode ? { lightMode: false } : {}),
                        });
                      }}
                      data-setting="iframesOff"
                    />
                    <span className="setting-switch" aria-hidden="true">
                      <span className="setting-knob" />
                    </span>
                  </label>
                  <p className="setting-hint">
                    Skip embedded frames and the files they need. A plain placeholder shows where
                    the frame was.
                  </p>
                </div>

                <div className="setting-field">
                  <label className="setting-row">
                    <span className="setting-label">External files off</span>
                    <input
                      type="checkbox"
                      className="setting-input"
                      checked={settings.externalFilesOff}
                      onChange={(event) => {
                        const next = event.target.checked;
                        onSettingsChange({
                          externalFilesOff: next,
                          ...(settings.lightMode ? { lightMode: false } : {}),
                        });
                      }}
                      data-setting="externalFilesOff"
                    />
                    <span className="setting-switch" aria-hidden="true">
                      <span className="setting-knob" />
                    </span>
                  </label>
                  <p className="setting-hint">
                    Load only CSS, JS, fonts and images from the page&rsquo;s own domain. Skip files
                    from other domains.
                  </p>
                </div>

                <div className="setting-field">
                  <label className="setting-row">
                    <span className="setting-label">Scripts off</span>
                    <input
                      type="checkbox"
                      className="setting-input"
                      checked={settings.scriptsOff}
                      onChange={(event) => {
                        const next = event.target.checked;
                        onSettingsChange({
                          scriptsOff: next,
                          ...(settings.lightMode ? { lightMode: false } : {}),
                        });
                      }}
                      data-setting="scriptsOff"
                    />
                    <span className="setting-switch" aria-hidden="true">
                      <span className="setting-knob" />
                    </span>
                  </label>
                  <p className="setting-hint">
                    Show pages as a reader view from the HTML and the site&rsquo;s own styles. Skip
                    live API calls, WebSockets and script chunks.
                  </p>
                </div>

                <div className="setting-field">
                  <label className="setting-row">
                    <span className="setting-label">Offline</span>
                    <input
                      type="checkbox"
                      className="setting-input"
                      checked={settings.offline}
                      onChange={(event) => onSettingsChange({ offline: event.target.checked })}
                      data-setting="offline"
                    />
                    <span className="setting-switch" aria-hidden="true">
                      <span className="setting-knob" />
                    </span>
                  </label>
                  <p className="setting-hint">
                    Make zero Worker API calls. Only pages already saved in this browser open.
                    Anything else shows a card that says it is not saved.
                  </p>
                </div>

                <div className="calls-box" data-calls-box="true">
                  <div className="calls-row">
                    <span className="setting-label">This session</span>
                    <span className="calls-value" data-session-calls={callState.sessionCalls}>
                      {formatNumber(callState.sessionCalls)}{' '}
                      {callState.sessionCalls === 1 ? 'call' : 'calls'} used
                    </span>
                  </div>
                  <div className="calls-daily" data-daily-calls={callState.dailyCalls}>
                    <div className="calls-daily-head">
                      <span>Rough Webmapper calls today</span>
                      <span className="calls-daily-value">
                        {formatNumber(callState.dailyCalls)} / {formatNumber(DAILY_CALL_LIMIT)}
                      </span>
                    </div>
                    <div
                      className="calls-daily-track"
                      role="img"
                      aria-label={`Rough estimate: ${formatNumber(callState.dailyCalls)} of ${formatNumber(DAILY_CALL_LIMIT)} Webmapper calls today`}
                    >
                      <span
                        className="calls-daily-fill"
                        style={{ width: callState.dailyCalls > 0 ? `max(2px, ${dailyPercent}%)` : '0%' }}
                      />
                    </div>
                    <p className="setting-hint">
                      Rough estimate only, counted in this browser. Webmapper cannot read Cloudflare&rsquo;s
                      real remaining quota. The 100,000 daily limit is shared by all of amos-donn&rsquo;s
                      Workers. Resets at 00:00 UTC (19:00 ET).
                    </p>
                  </div>
                </div>
              </div>
            </section>

            <p className="shortcut-line">F fit map · O overview · ⌘K search · Esc close</p>
          </div>
        </div>
      ) : null}

      {panel === 'saved' ? (
        <div className="map-popover saved-popover" id="saved-scrapes-panel" role="dialog" aria-label="Saved scrapes" data-saved-panel="true">
          <div className="popover-head">
            <span className="eyebrow">Saved scrapes</span>
            <button type="button" className="popover-close" onClick={() => setPanel(null)} aria-label="Close saved scrapes">
              <Icon name="close" size={14} />
            </button>
          </div>
          <div className="popover-scroll">
            <div className="saved-save-row">
              <input
                type="text"
                value={scrapeName}
                onChange={(event) => {
                  setScrapeName(event.target.value);
                  if (saveError) setSaveError(null);
                }}
                placeholder="Name this scrape"
                aria-label="Scrape name"
                maxLength={120}
                data-scrape-name="true"
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    handleSave();
                  }
                }}
              />
              <button type="button" className="tool-inline-btn is-primary" onClick={handleSave} data-save-scrape="true">
                Save map
              </button>
            </div>
            <p className="tool-hint">Saves every site, card, exclusion and card setting in this browser.</p>
            {saveError ? (
              <p className="popover-error" role="alert" data-save-error="true">
                {saveError}
              </p>
            ) : null}
            {saveNote ? (
              <p className="popover-note" role="status" data-save-note="true">
                {saveNote}
              </p>
            ) : null}

            <div className="tool-rule" />

            {savedList.length > 0 ? (
              <ul className="saved-list" aria-label="Saved scrapes">
                {savedList.map((item) => (
                  <li key={item.id} className="saved-row" data-saved-scrape={item.id}>
                    <div className="saved-row-main">
                      <span className="saved-name">{item.name}</span>
                      <span className="saved-meta">
                        {formatNumber(item.sites)} {item.sites === 1 ? 'site' : 'sites'} ·{' '}
                        {formatNumber(item.pages)} {item.pages === 1 ? 'page' : 'pages'} ·{' '}
                        {savedDate(item.savedAt)}
                      </span>
                    </div>
                    <div className="saved-row-actions">
                      <button
                        type="button"
                        className="saved-action"
                        onClick={() => handleOpen(item.id, item.name)}
                        data-open-scrape={item.id}
                      >
                        Open
                      </button>
                      <button
                        type="button"
                        className="saved-action"
                        onClick={() => handleCode(item.id, item.name)}
                        data-share-scrape={item.id}
                      >
                        Code
                      </button>
                      <button
                        type="button"
                        className="saved-action is-danger"
                        onClick={() => handleDelete(item.id, item.name)}
                        data-delete-scrape={item.id}
                        aria-label={`Delete saved scrape ${item.name}`}
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="tool-empty">No saved scrapes yet. Name this map and select Save map.</p>
            )}

            {codeItem ? (
              <div className="share-code-box" data-share-code-box="true">
                <div className="share-code-head">
                  <span>Share code · {codeItem.name}</span>
                  <div className="share-code-actions">
                    <button type="button" className="saved-action" onClick={() => void handleCopyCode()} data-copy-code="true">
                      <Icon name="copy" size={12} />
                      <span>{copiedCode ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button
                      type="button"
                      className="saved-action"
                      onClick={() => setCodeItem(null)}
                      aria-label="Close share code"
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </div>
                </div>
                <textarea
                  ref={codeAreaRef}
                  readOnly
                  rows={3}
                  value={codeItem.code}
                  aria-label={`Share code for ${codeItem.name}`}
                  data-share-code="true"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <p className="tool-hint">Copy this whole code. Open it on another machine with Open code below.</p>
              </div>
            ) : null}

            <div className="tool-rule" />

            <form className="tool-inline saved-code-open" onSubmit={handleOpenCode}>
              <input
                type="text"
                value={shareInput}
                onChange={(event) => {
                  setShareInput(event.target.value);
                  if (shareError) setShareError(null);
                }}
                placeholder="Paste a share code"
                aria-label="Share code"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                data-share-code-input="true"
              />
              <button type="submit" className="tool-inline-btn" data-open-code="true">
                Open code
              </button>
            </form>
            {shareError ? (
              <p className="popover-error" role="alert" data-code-error="true">
                {shareError}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {pendingDelete ? (
        <div
          className="site-delete-backdrop"
          data-site-delete-dialog={pendingDelete}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeDeleteDialog(true);
          }}
        >
          <div
            className="site-delete-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="site-delete-title"
            aria-describedby="site-delete-desc"
          >
            <h3 id="site-delete-title">Delete {pendingDelete}?</h3>
            <p id="site-delete-desc">
              This removes {formatNumber(deleteSiteSummary?.count ?? 0)}{' '}
              {(deleteSiteSummary?.count ?? 0) === 1 ? 'page' : 'pages'} for this site from the map.
              Other sites stay as they are.
            </p>
            <div className="site-delete-actions">
              <button
                ref={deleteCancelRef}
                type="button"
                className="site-dialog-btn"
                onClick={() => closeDeleteDialog(true)}
                data-site-delete-cancel="true"
              >
                Cancel
              </button>
              <button
                ref={deleteConfirmRef}
                type="button"
                className="site-dialog-btn is-danger"
                onClick={() => {
                  const site = pendingDelete;
                  setPendingDelete(null);
                  onDeleteSite(site);
                }}
                data-site-delete-confirm="true"
              >
                Delete site
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
