import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const SITE_BASE = '/webmapper/';

// Preload the two Latin font files used on first paint. They are hashed by the
// build, so the links are added once the bundle file names are known.
function fontPreloadPlugin(): Plugin {
  return {
    name: 'webmapper-font-preload',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const bundle = ctx.bundle;
        if (!bundle) return html;
        const wanted = ['inter-latin-wght-normal', 'jetbrains-mono-latin-wght-normal'];
        const links: string[] = [];
        for (const fileName of Object.keys(bundle)) {
          if (!fileName.endsWith('.woff2')) continue;
          if (!wanted.some((name) => fileName.includes(name))) continue;
          links.push(
            `<link rel="preload" as="font" type="font/woff2" crossorigin href="${SITE_BASE}${fileName}">`,
          );
        }
        let out = html;
        // Load the main stylesheet without blocking first paint. The boot
        // shell is styled inline in index.html and stays visible until the
        // stylesheet is ready; main.tsx waits for the same flag before mount.
        const sheet = out.match(/<link\s+rel="stylesheet"[^>]*href="([^"]+\.css)"[^>]*>/);
        if (sheet) {
          const href = sheet[1];
          const asyncLink =
            `<link id="wm-main-css" rel="preload" as="style" href="${href}" ` +
            `onload="this.onload=null;this.rel='stylesheet';this.media='all';document.documentElement.dataset.wmCss='ready'" ` +
            `onerror="document.documentElement.dataset.wmCss='error'">\n` +
            `    <noscript><link rel="stylesheet" href="${href}"></noscript>`;
          out = out.replace(sheet[0], asyncLink);
        }
        // Start fetching the app bundle early, but run it after the first
        // paint so the inline boot shell is never blocked by script parsing.
        const moduleScript = out.match(/<script\s+type="module"[^>]*src="([^"]+\.js)"[^>]*><\/script>/);
        if (moduleScript) {
          const src = moduleScript[1];
          const loader =
            `<script>(function(){var src=${JSON.stringify(src)};var started=false;` +
            `function go(){if(started)return;started=true;var s=document.createElement('script');s.type='module';s.crossOrigin='anonymous';s.src=src;document.body.appendChild(s);}` +
            `function wait(){requestAnimationFrame(function(){requestAnimationFrame(function(){setTimeout(go,0);});});setTimeout(go,150);}` +
            `if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',wait,{once:true});}else{wait();}})();</script>`;
          out = out.replace(moduleScript[0], loader);
          links.unshift(`<link rel="modulepreload" crossorigin href="${src}">`);
        }
        if (links.length > 0) {
          out = out.replace('</head>', `    ${links.join('\n    ')}\n  </head>`);
        }
        return out;
      },
    },
  };
}

export default defineConfig({
  base: SITE_BASE,
  plugins: [react(), fontPreloadPlugin()],
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
  },
  server: {
    port: 3000,
    host: '0.0.0.0',
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
});
