import { build } from 'esbuild';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';

await mkdir('dist', { recursive: true });

await build({
  entryPoints: ['worker/index.ts'],
  outfile: 'dist/worker.js',
  bundle: true,
  format: 'esm',
  external: ['cloudflare:sockets'],
  target: 'es2022',
  platform: 'browser',
  conditions: ['workerd', 'worker', 'browser'],
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
});

const manifest = {
  entrypoint: 'worker.js',
  compatibilityDate: '2026-12-01',
  modules: [{ name: 'worker.js', type: 'esm', path: 'dist/worker.js' }],
  assetsDirectory: 'dist/client',
  spa: true,
};

await writeFile('sites.manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
// GitHub Pages serves 404.html for unknown paths. A copy of the app shell lets
// deep links and refreshes load the single-page app.
await copyFile('dist/client/index.html', 'dist/client/404.html');
console.log('Worker bundled, sites.manifest.json written, and 404.html copied.');
