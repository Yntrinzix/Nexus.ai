// npm can drop the exec bit from node-pty's prebuilt spawn-helper; without it every spawn fails.
import { chmodSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../node_modules/node-pty/prebuilds', import.meta.url));

export const chmodSpawnHelpers = () => {
  if (!existsSync(root)) return;
  for (const dir of readdirSync(root)) {
    const helper = join(root, dir, 'spawn-helper');
    if (existsSync(helper)) chmodSync(helper, 0o755);
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) chmodSpawnHelpers();
