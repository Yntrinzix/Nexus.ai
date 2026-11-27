import { copyFile, mkdir, rm } from 'node:fs/promises';
import { build } from 'esbuild';

// Match Electron 45.5.0: Chromium 156, Node 24.22 (QA-T0-008).
const outdir = 'build';
const node = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  target: 'node24.22',
};

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await Promise.all([
  build({ ...node, entryPoints: ['src/main.ts'], outfile: `${outdir}/main.js` }),
  build({ ...node, entryPoints: ['src/preload.ts'], outfile: `${outdir}/preload.js` }),
  build({
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome156',
    entryPoints: ['src/renderer.ts'],
    outfile: `${outdir}/renderer.js`,
  }),
  copyFile('src/index.html', `${outdir}/index.html`),
  copyFile('src/style.css', `${outdir}/style.css`),
]);
