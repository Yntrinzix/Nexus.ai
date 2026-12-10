import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDead, isPidReused } from './core/board';
import { isOwnedName } from './core/owned';
import { parseRecord, type SessionRecord } from './core/record';

/** Liveness probes, injectable so tests never touch real processes (design §4). */
export interface ProcessProbes {
  /** `process.kill(pid, 0)` semantics: throws ESRCH when dead, EPERM when alive but foreign. */
  kill: (pid: number, signal: 0) => void;
  /** True when any process is attached to `ttysNNN` (no `/dev/` prefix). */
  psTty: (tty: string) => Promise<boolean>;
  /** Raw `ps -o lstart= -p <pid>` output under LC_ALL=C; '' when unavailable. */
  psLstart: (pid: number) => Promise<string>;
}

export interface WatcherUpdate {
  records: SessionRecord[];
  /** Dead pid + detached tty (NEW-1), regardless of `reap`. */
  goneIds: ReadonlySet<string>;
}

export interface WatcherOptions {
  dir: string;
  reap: boolean;
  onUpdate: (update: WatcherUpdate) => void;
  probes?: ProcessProbes;
  pollMs?: number;
  sweepMs?: number;
  /** Internal test seam; undefined in production. */
  hooks?: { afterReapRename?: (reapingPath: string) => Promise<void> | void };
}

export interface Watcher {
  start: () => void;
  stop: () => void;
  /** One poll pass; resolves after any resulting emit. */
  poll: () => Promise<void>;
  /** One liveness sweep (plus guarded reap); resolves after any resulting emit. */
  sweep: () => Promise<void>;
}

const POLL_MS = 750;
const SWEEP_MS = 30_000;
const PS_TIMEOUT_MS = 2000;
const NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}\.json$/;
const TTY_PATTERN = /^ttys\d{1,4}$/;
const PS_ENV = { ...process.env, LC_ALL: 'C' };

const REAPING_PATTERN = /^\.([A-Za-z0-9._-]{1,128})\.[0-9a-f-]{36}\.reaping$/;

const isRecordName = (name: string) => !name.startsWith('.') && NAME_PATTERN.test(name);

const errorCode = (error: unknown) =>
  error instanceof Error && 'code' in error ? error.code : undefined;

const runPs = (args: string[]) =>
  new Promise<{ stdout: string; exitCode: unknown }>((resolve) => {
    execFile('ps', args, { env: PS_ENV, timeout: PS_TIMEOUT_MS }, (error, stdout) =>
      resolve({
        stdout: String(stdout),
        exitCode: error ? errorCode(error) : 0,
      }),
    );
  });

export const defaultProbes: ProcessProbes = {
  kill: (pid, signal) => {
    process.kill(pid, signal);
  },
  // ps exits 1 with no output when nothing matches. Any other failure counts as attached (never reap).
  psTty: async (tty) => {
    const { stdout, exitCode } = await runPs(['-t', tty, '-o', 'pid=']);
    return stdout.trim() !== '' || exitCode !== 1;
  },
  psLstart: async (pid) => (await runPs(['-o', 'lstart=', '-p', String(pid)])).stdout.trim(),
};

const pidAlive = async (pid: number, started: number, probes: ProcessProbes) => {
  try {
    probes.kill(pid, 0);
  } catch (error) {
    if (errorCode(error) !== 'EPERM') return false;
  }
  // started ≤ 0 means the hook never wrote it: skip the reuse guard rather than call every pid reused.
  return started <= 0 || !isPidReused(await probes.psLstart(pid), started);
};

/** Missing pid, pid ≤ 1 or missing tty is "unknown" and never dead (DA1). A failing probe counts as alive (AC10). */
const checkDead = async (record: SessionRecord, probes: ProcessProbes) => {
  const { pid, tty, started } = record;
  if (pid === undefined || pid <= 1) return false;
  // Owned sessions run inside tmux and have no tty to probe: the pid is the only evidence.
  if (tty === '') {
    if (!isOwnedName(record.nexusSession)) return false;
    try {
      return !(await pidAlive(pid, started, probes));
    } catch {
      return false;
    }
  }
  try {
    if (await pidAlive(pid, started, probes)) return false;
    // Anything but a plain ttysNNN never reaches ps and counts as attached.
    const name = tty.replace(/^\/dev\//, '');
    if (!TTY_PATTERN.test(name)) return false;
    return isDead(false, await probes.psTty(name));
  } catch {
    return false;
  }
};

const readText = async (path: string) => {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
};

const listAll = async (dir: string) => {
  try {
    return await readdir(dir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return [];
    throw error;
  }
};

interface Entry {
  mtimeMs: number;
  size: number;
  ino: number;
  record: SessionRecord | null;
}

const fingerprint = (entries: ReadonlyMap<string, Entry>, goneIds: ReadonlySet<string>) =>
  JSON.stringify([
    [...entries.values()].flatMap(({ record }) => (record ? [record] : [])),
    [...goneIds].sort(),
  ]);

export const createWatcher = ({
  dir,
  reap,
  onUpdate,
  probes = defaultProbes,
  pollMs = POLL_MS,
  sweepMs = SWEEP_MS,
  hooks,
}: WatcherOptions): Watcher => {
  // Keyed by file name; sorted on emit so readdir order never causes a spurious diff.
  const entries = new Map<string, Entry>();
  const goneIds = new Set<string>();
  let lastEmitted: string | undefined;
  let queue = Promise.resolve();
  let timers: NodeJS.Timeout[] = [];

  const emitIfChanged = () => {
    const sorted = new Map([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const next = fingerprint(sorted, goneIds);
    if (next === lastEmitted) return;
    lastEmitted = next;
    const records = [...sorted.values()].flatMap(({ record }) => (record ? [record] : []));
    onUpdate({ records, goneIds: new Set(goneIds) });
  };

  const forget = (name: string) => {
    const record = entries.get(name)?.record;
    if (record) goneIds.delete(record.sessionId);
    entries.delete(name);
  };

  const refresh = async (name: string) => {
    const path = join(dir, name);
    const info = await stat(path).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    });
    if (!info?.isFile()) return forget(name);

    const previous = entries.get(name);
    if (
      previous &&
      previous.mtimeMs === info.mtimeMs &&
      previous.size === info.size &&
      previous.ino === info.ino
    )
      return;

    const text = await readText(path);
    if (text === null) return forget(name);

    // Invalid content keeps the last good record (AC3) but records the new stat so we don't re-read it.
    const parsed = parseRecord(name, text);
    const record = parsed ?? previous?.record ?? null;
    if (parsed && previous?.record && parsed.updated !== previous.record.updated) {
      goneIds.delete(parsed.sessionId);
    }
    entries.set(name, {
      mtimeMs: info.mtimeMs,
      size: info.size,
      ino: info.ino,
      record,
    });
  };

  const ignoreMissing = (error: unknown) => {
    if (errorCode(error) !== 'ENOENT') throw error;
  };

  /** Puts a moved-aside copy back as `<id>.json` without clobbering a newer one, then drops the copy. */
  const restore = async (reaping: string, path: string) => {
    // link fails with EEXIST if the hook already wrote a newer <id>.json.
    await link(reaping, path).catch((error: unknown) => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
    await unlink(reaping).catch(ignoreMissing);
  };

  /** A reap whose restore failed leaves its copy behind; bring it back before listing. */
  const recoverStranded = async (all: readonly string[]) => {
    const present = new Set(all);
    for (const name of all) {
      const id = REAPING_PATTERN.exec(name)?.[1];
      if (id === undefined) continue;
      const reaping = join(dir, name);
      // A leftover only exists if <id>.json was missing when moved aside, so any <id>.json now is newer.
      const recovery = present.has(`${id}.json`)
        ? unlink(reaping).catch(ignoreMissing)
        : restore(reaping, join(dir, `${id}.json`));
      await recovery.catch(() => undefined);
    }
  };

  const runPoll = async () => {
    let all = await listAll(dir);
    if (all.some((name) => REAPING_PATTERN.test(name))) {
      await recoverStranded(all);
      all = await listAll(dir);
    }
    const names = new Set(all.filter(isRecordName));
    for (const name of [...entries.keys()]) if (!names.has(name)) forget(name);
    for (const name of names) await refresh(name);
    emitIfChanged();
  };

  /**
   * Deletes only `<id>.json`, and only if `updated` has not moved since the liveness check (DA2).
   * The file is first moved to a dotfile the poll ignores, so a hook rewrite can't land between check and unlink.
   */
  const reapIfUnchanged = async (name: string, checked: SessionRecord) => {
    const path = join(dir, `${checked.sessionId}.json`);
    const reaping = join(dir, `.${checked.sessionId}.${randomUUID()}.reaping`);
    try {
      await rename(path, reaping);
    } catch (error) {
      ignoreMissing(error);
      return;
    }
    // Once moved aside the copy must end up deleted (unchanged) or restored, even on a thrown error.
    let reaped = false;
    try {
      await hooks?.afterReapRename?.(reaping);
      const text = await readText(reaping);
      const current = text === null ? null : parseRecord(name, text);
      if (current !== null && current.updated === checked.updated) {
        await unlink(reaping).catch(ignoreMissing);
        reaped = true;
        forget(name);
      }
    } finally {
      // A failed restore leaves the copy for the next poll to recover; never delete it here.
      if (!reaped) await restore(reaping, path);
    }
  };

  const sweepOne = async (name: string, record: SessionRecord) => {
    try {
      if (!(await checkDead(record, probes))) {
        goneIds.delete(record.sessionId);
        return;
      }
      goneIds.add(record.sessionId);
      if (reap) await reapIfUnchanged(name, record);
    } catch {
      // A failure only affects this record: keep it and treat it as alive.
      goneIds.delete(record.sessionId);
    }
  };

  const runSweep = async () => {
    for (const [name, { record }] of [...entries]) {
      if (record) await sweepOne(name, record);
    }
    emitIfChanged();
  };

  // Poll and sweep share one queue so they never interleave on `entries`.
  const enqueue = (task: () => Promise<void>) => {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  };

  const poll = () => enqueue(runPoll);
  const sweep = () => enqueue(runSweep);
  const background = (task: () => Promise<void>) => () => {
    task().catch(() => undefined);
  };

  return {
    poll,
    sweep,
    start: () => {
      if (timers.length > 0) return;
      background(poll)();
      background(sweep)();
      timers = [setInterval(background(poll), pollMs), setInterval(background(sweep), sweepMs)];
    },
    stop: () => {
      for (const timer of timers) clearInterval(timer);
      timers = [];
    },
  };
};
