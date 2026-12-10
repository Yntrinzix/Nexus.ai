import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chmodSpawnHelpers } from './chmod-spawn-helper.mjs';

// Match Electron 45.5.0: Chromium 156, Node 24.22 (QA-T0-008).
const outdir = 'build';
const node = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  // node-pty is native: it loads from node_modules (unpacked in a packaged app), never bundled.
  external: ['electron', 'node-pty'],
  target: 'node24.22',
};

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await Promise.all([
  build({ ...node, entryPoints: ['src/main.ts'], outfile: `${outdir}/main.js` }),
  build({ ...node, entryPoints: ['src/preload.ts'], outfile: `${outdir}/preload.js` }),
  build({
    ...node,
    entryPoints: ['src/terminal-preload.ts'],
    outfile: `${outdir}/terminal-preload.js`,
  }),
  build({
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome156',
    minify: true,
    entryPoints: ['src/ui/terminal-main.ts'],
    outfile: `${outdir}/terminal.js`,
  }),
  copyFile('node_modules/@xterm/xterm/css/xterm.css', `${outdir}/xterm.css`),
  copyFile('src/terminal.css', `${outdir}/terminal.css`),
  copyFile('src/terminal.html', `${outdir}/terminal.html`),
  build({
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'chrome156',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    minify: true,
    entryPoints: ['src/ui/main.tsx'],
    outfile: `${outdir}/renderer.js`,
  }),
  // Tailwind inlines the Geist @font-face rules; their url(./files/…) then resolves to build/files.
  promisify(execFile)('node_modules/.bin/tailwindcss', [
    '-i',
    'src/ui/index.css',
    '-o',
    `${outdir}/style.css`,
    '--minify',
  ]),
  cp('node_modules/@fontsource-variable/geist/files', `${outdir}/files`, { recursive: true }),
  copyFile('src/index.html', `${outdir}/index.html`),
  copyFile('src/help.html', `${outdir}/help.html`),
]);
chmodSpawnHelpers();
