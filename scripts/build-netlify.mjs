import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const outDir = 'netlify-deploy';
const functionsDir = `${outDir}/functions`;
const publicDir = `${outDir}/public`;

await mkdir(functionsDir, { recursive: true });
await mkdir(publicDir, { recursive: true });

await build({
  entryPoints: ['netlify/functions/api.ts'],
  outfile: `${functionsDir}/api.mjs`,
  bundle: true,
  format: 'esm',
  target: 'node22',
  platform: 'node',
  alias: {
    'cloudflare:sockets': resolve('netlify/socket-stub.ts'),
  },
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
});

await writeFile(
  `${outDir}/netlify.toml`,
  `[build]
  publish = "public"
  functions = "functions"

[functions]
  node_bundler = "esbuild"
`,
);

console.log('Netlify deploy folder written to netlify-deploy (functions only, no built frontend).');
