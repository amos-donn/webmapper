import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';

await mkdir('dist', { recursive: true });

await build({
  entryPoints: ['worker/index.ts'],
  outfile: 'dist/worker.js',
  bundle: true,
  format: 'esm',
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
console.log('Worker bundled and sites.manifest.json written.');
