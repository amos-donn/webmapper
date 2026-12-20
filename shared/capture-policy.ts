// Lazy files that a page asks for after boot but that are optional for the
// first interactive view. Skipping them keeps runtime captures small.
export function isOptionalLazyScript(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (/(^|\.)youtube\.com$/i.test(host)) {
      const path = parsed.pathname;
      // The huge late app module bundle is optional; the player scripts
      // (base.js, offline.js, remote.js, miniplayer.js) stay available.
      if (path.includes('/s/_/ytmainappweb/_/js/')) {
        const match = path.match(/\/m=([^/]+)/);
        if (match) {
          const modules = match[1].split(',');
          if (modules.includes('late') || modules.includes('app')) return true;
        }
      }
    }
  } catch {
    // Not a URL; capture the normal way.
  }
  return false;
}
