/** STUB: red phase. */
const notImplemented = (): never => {
  throw new Error('not implemented');
};

/** execFile-style runner. Resolves {stdout}; rejects with an Error carrying `code` and `stderr`. */
export type TmuxRunner = (file: string, args: string[]) => Promise<{ stdout: string }>;

export interface DirStat {
  mode: number;
  uid: number;
  isSymbolicLink: () => boolean;
  isDirectory: () => boolean;
}
export type DirCheck = { ok: true } | { ok: false; reason: string };
export type TmuxResolution = { state: 'ready'; path: string } | { state: 'tmux-missing' };

export const SESSION_NAME = /^nx-[0-9a-f]{8}$/;
export const makeSessionName = (_randomBytes: (n: number) => Uint8Array): string =>
  notImplemented();
export const resolveTmux = (_deps: {
  exists: (p: string) => boolean;
  pathEnv: string;
}): TmuxResolution => notImplemented();
export const checkSocketDir = (
  _dir: string,
  _fs: { lstatSync: (p: string) => DirStat },
  _uid: number,
): DirCheck => notImplemented();
/** Base argv for every tmux call: -f /dev/null -S <socket>. */
export const baseArgs = (_socket: string): string[] => notImplemented();
/** One argv per explicit option set on the server/session. */
export const optionCommands = (_socket: string, _session: string): string[][] => notImplemented();
export const newSessionArgv = (_o: {
  socket: string;
  session: string;
  cwd: string;
  command: 'cortex' | 'copilot';
}): string[] => notImplemented();
export const attachArgv = (_socket: string, _session: string): string[] => notImplemented();
export const latestSession = (_o: {
  run: TmuxRunner;
  tmux: string;
  socket: string;
}): Promise<string | null> => notImplemented();
export const recoverStaleSocket = (_o: {
  run: TmuxRunner;
  tmux: string;
  socket: string;
  unlink: (p: string) => void;
}): Promise<'live' | 'removed' | 'none'> => notImplemented();
export const closeCard = (_o: {
  run: TmuxRunner;
  tmux: string;
  socket: string;
  session: string;
  confirm: () => boolean | Promise<boolean>;
}): Promise<boolean> => notImplemented();
