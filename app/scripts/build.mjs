import { copyFile, mkdir, rm } from 'node:fs/promises';
import { build } from 'esbuild';

const outdir = 'build';
const node = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  target: 'node22',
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
    target: 'chrome130',
    entryPoints: ['src/renderer.ts'],
    outfile: `${outdir}/renderer.js`,
  }),
  copyFile('src/index.html', `${outdir}/index.html`),
  copyFile('src/style.css', `${outdir}/style.css`),
]);
