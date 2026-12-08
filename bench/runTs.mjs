// Bundles a TypeScript test or bench that reaches browser modules and runs it in Node:
// stylesheets and fonts load empty, Vite's `?url` imports give "", and `window` is the global.
// Usage: node bench/runTs.mjs <entry.ts> [args…]
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

const [entry, ...args] = process.argv.slice(2);
if (!entry) {
  console.error('usage: node bench/runTs.mjs <entry.ts> [args…]');
  process.exit(2);
}
const outfile = `node_modules/.cache/${basename(entry).replace(/\.ts$/, '')}.mjs`;
await build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error',
  outfile,
  banner: { js: 'globalThis.window ??= globalThis;' },
  define: { __APP_VERSION__: '"test"' },
  loader: { '.css': 'empty', '.woff2': 'empty', '.woff': 'empty', '.ttf': 'empty' },
  plugins: [{
    name: 'vite-url',
    setup(b) {
      b.onResolve({ filter: /\?url$/ }, (a) => ({ path: a.path, namespace: 'vite-url' }));
      b.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({ contents: 'export default ""' }));
    },
  }],
});
const r = spawnSync(process.execPath, ['--no-warnings', outfile, ...args], { stdio: 'inherit' });
process.exit(r.status ?? 1);
