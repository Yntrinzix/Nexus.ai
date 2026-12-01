import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type BriefPush,
  briefState,
  isProvider,
  latestBriefDate,
  localDate,
  parseBrief,
  providerOf,
  withProvider,
} from './core/brief';

export const BRIEF_LABEL = 'ai.nexus.brief';
const LAUNCHCTL = '/bin/launchctl';
const LAUNCHCTL_TIMEOUT_MS = 5000;
// launchctl's "Could not find service" exit status.
const NO_SERVICE = 113;
const POLL_MS = 5000;

/** Runs `/bin/launchctl <args>`; resolves to the exit status, null when killed. Injectable for tests. */
export type Launchctl = (args: string[]) => Promise<number | null>;

export type RunNowResult = 'started' | 'not-installed' | 'error';
export type SetProviderResult = 'saved' | 'invalid' | 'error';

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
  const brief = parseBrief({
    date,
    md: (await readText(mdPath)) ?? '',
    facts: await readText(join(dir, `${date}.facts.json`)),
    mtime: await mtimeOf(mdPath),
  });
  return { brief, state: briefState(now, brief), provider };
};

/** Sets `provider` in config.json, keeping other keys; tmp + rename so run.py never reads half a file (AC18). */
export const setProvider = async (aiHome: string, value: unknown): Promise<SetProviderResult> => {
  if (!isProvider(value)) return 'invalid';
  const dir = briefsDir(aiHome);
  const file = join(dir, 'config.json');
  const tmp = join(dir, `.config.json.${randomUUID()}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    const next = withProvider(await readText(file), value);
    if (next === null) return 'error'; // malformed config: leave it for a human rather than drop its keys
    await writeFile(tmp, next, { mode: 0o600 });
    await rename(tmp, file);
    return 'saved';
  } catch {
    await rm(tmp, { force: true }).catch(() => {});
    return 'error';
  }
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
