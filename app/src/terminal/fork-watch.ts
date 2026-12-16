import {
  chmodSync,
  type FSWatcher,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { type ForkDeps, type ForkRecord, handleForkRequest } from './fork-requests';
import type { OwnedLaunchRequest } from './owned-launch';

const RESCAN_MS = 2000;
const ORPHAN_MS = 2 * 60_000;

interface Options {
  home: string;
  uid: number;
  record(id: string): ForkRecord | undefined;
  startOwnedWith(req: OwnedLaunchRequest): Promise<'opened' | 'unavailable' | 'error'>;
  log(event: string, data?: Record<string, unknown>): void;
}

/**
 * Watches `$NEXUS_HOME/requests` for `nexus-fork` requests and leaves `.app` (our pid) so the script
 * knows the app is up. The folder must be ours and private, else nothing is watched.
 */
export function startForkWatch(options: Options): () => void {
  const dir = path.join(options.home, 'requests');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== options.uid) {
      options.log('fork.dir-refused', { reason: 'not our folder' });
      return () => {};
    }
    chmodSync(dir, 0o700);
  } catch (error) {
    options.log('fork.dir-failed', { error: String(error) });
    return () => {};
  }

  const marker = path.join(dir, '.app');
  const handled = new Set<string>();
  const deps: ForkDeps = {
    uid: options.uid,
    now: () => Date.now(),
    at: () => new Date().toISOString(),
    dir,
    lstat: (file) => {
      try {
        const s = lstatSync(file);
        return {
          isFile: s.isFile(),
          isSymlink: s.isSymbolicLink(),
          uid: s.uid,
          mode: s.mode & 0o777,
          mtimeMs: s.mtimeMs,
        };
      } catch {
        return null;
      }
    },
    read: (file) => readFileSync(file, 'utf8'),
    claim: (file) => {
      try {
        renameSync(file, `${file.slice(0, -'.json'.length)}.claimed`);
        return true;
      } catch {
        return false;
      }
    },
    remove: (file) => rmSync(file, { force: true }),
    writeResult: (id, result) => {
      const target = path.join(dir, `${id}.result`);
      const tmp = `${target}.tmp`;
      writeFileSync(tmp, JSON.stringify(result), { mode: 0o600 });
      renameSync(tmp, target);
    },
    record: options.record,
    isDir: (folder) => {
      try {
        return statSync(folder).isDirectory();
      } catch {
        return false;
      }
    },
    startOwnedWith: options.startOwnedWith,
    handled,
    log: options.log,
  };

  // One queue across scans, so overlapping watcher events never launch out of order.
  let queue = Promise.resolve();
  const scan = () => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    // Answers nobody collected (script gone or timed out) and half-written files don't pile up.
    for (const name of names.filter((n) => /\.(result|tmp|claimed)$/.test(n))) {
      const info = deps.lstat(path.join(dir, name));
      if (info && Date.now() - info.mtimeMs > ORPHAN_MS)
        rmSync(path.join(dir, name), { force: true });
    }
    // Oldest first so "branch 3" opens branch 1, 2, 3 in order.
    const files = names
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(dir, name))
      .sort((a, b) => (deps.lstat(a)?.mtimeMs ?? 0) - (deps.lstat(b)?.mtimeMs ?? 0));
    for (const file of files) {
      queue = queue
        .then(() => handleForkRequest(file, deps))
        .then(() => {})
        .catch((error: unknown) => options.log('fork.scan-failed', { error: String(error) }));
    }
  };

  writeFileSync(marker, String(process.pid), { mode: 0o600 });
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(dir, () => scan());
    watcher.on('error', () => {});
  } catch {
    // the interval below still picks requests up
  }
  const timer = setInterval(scan, RESCAN_MS);
  scan();

  return () => {
    clearInterval(timer);
    watcher?.close();
    rmSync(marker, { force: true });
  };
}
