import type { TmuxRunner } from './tmux';
import {
  checkSocketDir,
  type DirCheck,
  type DirStat,
  latestSession,
  recoverStaleSocket,
} from './tmux';

export interface SocketDirFs {
  lstatSync: (p: string) => DirStat;
  mkdirSync: (p: string, o: { recursive: boolean; mode: number }) => unknown;
}

/** Creates the private socket dir (0700) if absent, then refuses anything lstat finds unsafe. */
export const ensureSocketDir = (dir: string, fs: SocketDirFs, uid: number): DirCheck => {
  try {
    fs.lstatSync(dir);
  } catch (e) {
    if ((e as { code?: unknown })?.code !== 'ENOENT') return { ok: false, reason: String(e) };
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      return { ok: false, reason: String(err) };
    }
  }
  return checkSocketDir(dir, fs, uid);
};

export type LaunchPlan =
  | { kind: 'attach'; session: string }
  | { kind: 'none' }
  | { kind: 'error'; reason: string };

/** Launch: clear a dead socket, then attach to the most recently active surviving session. */
export const planLaunch = async (o: {
  run: TmuxRunner;
  tmux: string;
  socket: string;
  socketExists: boolean;
  unlink: (p: string) => void;
}): Promise<LaunchPlan> => {
  if (!o.socketExists) return { kind: 'none' };
  try {
    const state = await recoverStaleSocket(o);
    if (state !== 'live') return { kind: 'none' };
    const session = await latestSession(o);
    return session ? { kind: 'attach', session } : { kind: 'none' };
  } catch (e) {
    return { kind: 'error', reason: String(e) };
  }
};
