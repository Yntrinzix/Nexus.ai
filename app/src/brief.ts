import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  applyDeferrals,
  type BriefPush,
  briefState,
  isDeferId,
  isDeferMode,
  isProvider,
  isSig,
  latestBriefDate,
  localDate,
  parseBrief,
  parseSections,
  providerOf,
  withDeferral,
  withoutDeferral,
  withProvider,
} from './core/brief';

export const BRIEF_LABEL = 'ai.nexus.brief';
const LAUNCHCTL = '/bin/launchctl';
const LAUNCHCTL_TIMEOUT_MS = 5000;
// launchctl's "Could not find service" exit status.
const NO_SERVICE = 113;
const POLL_MS = 5000;
const DEFERRED = 'deferred.json';

/** Runs `/bin/launchctl <args>`; resolves to the exit status, null when killed. Injectable for tests. */
export type Launchctl = (args: string[]) => Promise<number | null>;

export type RunNowResult = 'started' | 'not-installed' | 'error';
export type SetProviderResult = 'saved' | 'invalid' | 'error';
export type DeferralResult = 'saved' | 'invalid' | 'error';

export const defaultLaunchctl: Launchctl = (args) =>
  new Promise((resolve) => {
    execFile(LAUNCHCTL, args, { timeout: LAUNCHCTL_TIMEOUT_MS }, (error) => {
      if (!error) return resolve(0);
      resolve(typeof error.code === 'number' ? error.code : null);
    });
  });

const briefsDir = (aiHome: string) => join(aiHome, 'Briefs');

const readText = async (path: string) => {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
};

const listNames = async (dir: string) => {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
};

const mtimeOf = async (path: string) => {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
};

/** The latest brief, its state at `now` and the configured provider. Never throws (AC19). */
export const readBrief = async (aiHome: string, now: Date): Promise<BriefPush> => {
  const dir = briefsDir(aiHome);
  const date = latestBriefDate(await listNames(dir), localDate(now));
  const provider = providerOf(await readText(join(dir, 'config.json')));
  if (date === null) return { brief: null, state: briefState(now, null), provider };
  const mdPath = join(dir, `${date}.md`);
  const sections = parseSections(await readText(join(dir, `${date}.brief.json`)));
  const brief = parseBrief({
    date,
    md: (await readText(mdPath)) ?? '',
    facts: await readText(join(dir, `${date}.facts.json`)),
    mtime: await mtimeOf(mdPath),
    sections: sections && applyDeferrals(sections, await readText(join(dir, DEFERRED)), now),
  });
  return { brief, state: briefState(now, brief), provider };
};

/** The file's text, null only when it doesn't exist; any other read error throws, so it's never overwritten. */
const readExisting = async (path: string) => {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

let rewrites: Promise<unknown> = Promise.resolve();

/**
 * Rewrites a Briefs file from its current text; tmp + rename so run.py never reads half a file. `update` returning
 * null means the existing file is malformed: leave it for a human rather than drop its keys.
 */
const rewrite = (
  aiHome: string,
  name: string,
  update: (raw: string | null) => string | null,
): Promise<'saved' | 'error'> => {
  // One at a time: two quick Defers would otherwise both read the old file and the last rename would win
  const next = rewrites.then(() => rewriteNow(aiHome, name, update));
  rewrites = next.catch(() => {});
  return next;
};

const rewriteNow = async (
  aiHome: string,
  name: string,
  update: (raw: string | null) => string | null,
): Promise<'saved' | 'error'> => {
  const dir = briefsDir(aiHome);
  const tmp = join(dir, `.${name}.${randomUUID()}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    const next = update(await readExisting(join(dir, name)));
    if (next === null) return 'error';
    await writeFile(tmp, next, { mode: 0o600 });
    await rename(tmp, join(dir, name));
    return 'saved';
  } catch {
    await rm(tmp, { force: true }).catch(() => {});
    return 'error';
  }
};

/** Sets `provider` in config.json, keeping other keys (AC18). */
export const setProvider = async (aiHome: string, value: unknown): Promise<SetProviderResult> =>
  isProvider(value) ? rewrite(aiHome, 'config.json', (raw) => withProvider(raw, value)) : 'invalid';

/** Defers one brief item in deferred.json; only writes that file, never calls GitHub or Jira (AC63, AC64). */
export const setDeferral = async (
  aiHome: string,
  id: unknown,
  mode: unknown,
  sig: unknown,
  now: Date,
): Promise<DeferralResult> => {
  if (!isDeferId(id) || !isDeferMode(mode)) return 'invalid';
  if (mode === 'change' && !isSig(sig)) return 'invalid';
  const itemSig = isSig(sig) ? sig : '';
  return rewrite(aiHome, DEFERRED, (raw) => withDeferral(raw, id, mode, itemSig, now));
};

/** Undefers one item; with no deferred.json there's nothing to undo, so nothing is written. */
export const clearDeferral = async (aiHome: string, id: unknown): Promise<DeferralResult> => {
  if (!isDeferId(id)) return 'invalid';
  if ((await readText(join(briefsDir(aiHome), DEFERRED))) === null) return 'saved';
  return rewrite(aiHome, DEFERRED, (raw) => withoutDeferral(raw, id));
};

/** Only kicks the launchd job: Nexus never runs gather or summarise itself (AC17). */
export const runNow = async (uid: number, launchctl: Launchctl): Promise<RunNowResult> => {
  try {
    const code = await launchctl(['kickstart', `gui/${uid}/${BRIEF_LABEL}`]);
    if (code === 0) return 'started';
    return code === NO_SERVICE ? 'not-installed' : 'error';
  } catch {
    return 'error';
  }
};

export interface BriefWatcherOptions {
  aiHome: string;
  onUpdate: (push: BriefPush) => void;
  now?: () => Date;
  pollMs?: number;
}

/** Polls the Briefs dir like the session watcher; emits only when the push changes (files or 08:45). */
export const createBriefWatcher = ({
  aiHome,
  onUpdate,
  now = () => new Date(),
  pollMs = POLL_MS,
}: BriefWatcherOptions) => {
  let last: BriefPush | null = null;
  let lastKey = '';
  let timer: NodeJS.Timeout | undefined;
  const poll = async () => {
    const push = await readBrief(aiHome, now());
    const key = JSON.stringify(push);
    if (key === lastKey) return;
    lastKey = key;
    last = push;
    onUpdate(push);
  };
  return {
    poll,
    latest: () => last,
    start: () => {
      void poll();
      timer = setInterval(() => void poll(), pollMs);
    },
    stop: () => clearInterval(timer),
  };
};
