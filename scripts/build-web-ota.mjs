#!/usr/bin/env node
// Packages dist/ into OpenNote-web.zip + SHA-256 verified opennote-ota.json for instant iOS OTA updates.
//
// Usage: node scripts/build-web-ota.mjs [--min-native X.Y.Z] [--version X.Y.Z] [--out <dir>] [--build]

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, def = undefined) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);

if (has('build')) {
  execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
}

const distDir = join(ROOT, 'dist');
if (!existsSync(join(distDir, 'index.html'))) {
  console.error('ota: dist/index.html missing (run `npm run build` or pass `--build`)');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const version = (arg('version', pkg.version) || pkg.version).replace(/^v/i, '');
const minNative = (arg('min-native', process.env.MIN_NATIVE || version) || version).replace(/^v/i, '');

const releaseDir = join(ROOT, 'releases', `v${version}`);
const outDir = arg('out', existsSync(releaseDir) ? releaseDir : join(ROOT, 'releases', `v${version}`));
mkdirSync(outDir, { recursive: true });

const zipPath = join(outDir, 'OpenNote-web.zip');
const manifestPath = join(outDir, 'opennote-ota.json');
rmSync(zipPath, { force: true });

execFileSync('zip', ['-qr', '-X', zipPath, '.'], { cwd: distDir, stdio: 'inherit' });

const bytes = readFileSync(zipPath);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const size = statSync(zipPath).size;

const manifest = {
  version,
  minNative,
  webAsset: 'OpenNote-web.zip',
  sha256,
  size,
};
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`ota bundle ready: v${version} (minNative v${minNative}, ${(size / 1048576).toFixed(2)} MB)`);
console.log(`  archive:  ${zipPath}`);
console.log(`  manifest: ${manifestPath}`);
console.log(`  sha256:   ${sha256}`);
