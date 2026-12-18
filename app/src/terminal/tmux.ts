import { OWNED_NAME_PATTERN } from '../core/owned';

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

/** One definition of an owned session name lives in core/owned. */
export const SESSION_NAME = OWNED_NAME_PATTERN;

export const makeSessionName = (randomBytes: (n: number) => Uint8Array): string =>
  `nx-${Array.from(randomBytes(4), (b) => b.toString(16).padStart(2, '0')).join('')}`;

/** Pinned Homebrew locations only: a PATH walk would let any writable PATH entry become the tmux we run. */
export const TMUX_CANDIDATES = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux'] as const;

export const resolveTmux = (deps: { exists: (p: string) => boolean }): TmuxResolution => {
  const path = TMUX_CANDIDATES.find((p) => deps.exists(p));
  return path ? { state: 'ready', path } : { state: 'tmux-missing' };
};

export const checkSocketDir = (
  dir: string,
  fs: { lstatSync: (p: string) => DirStat },
  uid: number,
): DirCheck => {
  let st: DirStat;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return { ok: false, reason: 'socket directory missing' };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'socket directory is a symlink' };
  if (!st.isDirectory()) return { ok: false, reason: 'socket path is not a directory' };
  if (st.uid !== uid) return { ok: false, reason: 'socket directory has the wrong owner' };
  if ((st.mode & 0o777) !== 0o700) return { ok: false, reason: 'socket directory is not 0700' };
  return { ok: true };
};

/** Base argv for every tmux call: -f /dev/null -S <socket>. */
export const baseArgs = (socket: string): string[] => ['-f', '/dev/null', '-S', socket];

/** One argv per explicit option. An empty argv element is how tmux gets an empty value (verified on tmux 3.8a). */
export const optionCommands = (socket: string, _session: string): string[][] =>
  [
    ['set-option', '-g', 'status', 'off'],
    ['set-option', '-g', 'mouse', 'on'],
    ['set-option', '-s', 'set-clipboard', 'off'],
    ['set-option', '-g', 'allow-passthrough', 'off'],
    ['set-option', '-g', 'allow-rename', 'off'],
    // No prefix key: a pane can't split or open windows that Nexus would never map to a session.
    ['set-option', '-g', 'prefix', 'None'],
    ['set-option', '-g', 'prefix2', 'None'],
    ['set-option', '-g', 'update-environment', ''],
  ].map((cmd) => [...baseArgs(socket), ...cmd]);

export const newSessionArgv = (o: {
  socket: string;
  session: string;
  cwd: string;
  command: 'cortex' | 'copilot';
  /** Full shell string to run instead of the bare command, e.g. with its no-prompt flag. */
  launch?: string;
  /** Launch variables for the agent (already validated); identity below always wins. */
  env?: Record<string, string>;
}): string[] => [
  ...baseArgs(o.socket),
  'new-session',
  '-d',
  '-s',
  o.session,
  '-c',
  o.cwd,
  // The server's own environment belongs to its first session, so each session gets its identity here.
  ...Object.entries(o.env ?? {})
    .filter(([name]) => name !== 'NEXUS_OWNED' && name !== 'NEXUS_SESSION')
    .flatMap(([name, value]) => ['-e', `${name}=${value}`]),
  '-e',
  'NEXUS_OWNED=1',
  '-e',
  `NEXUS_SESSION=${o.session}`,
  'zsh',
  '-l',
  '-i',
  '-c',
  o.launch ?? o.command,
];

export const attachArgv = (socket: string, session: string): string[] => [
  ...baseArgs(socket),
  'attach-session',
  '-t',
  session,
];

const stderrOf = (e: unknown): string => String((e as { stderr?: unknown })?.stderr ?? '');
const isNoServer = (e: unknown): boolean =>
  (e as { code?: unknown })?.code === 'ECONNREFUSED' || /no server running/i.test(stderrOf(e));

const listSessions = (run: TmuxRunner, tmux: string, socket: string) =>
  run(tmux, [...baseArgs(socket), 'list-sessions', '-F', '#{session_name} #{session_activity}']);

export const latestSession = async (o: {
  run: TmuxRunner;
  tmux: string;
  socket: string;
}): Promise<string | null> => {
  let stdout: string;
  try {
    ({ stdout } = await listSessions(o.run, o.tmux, o.socket));
  } catch (e) {
    if (isNoServer(e)) return null;
    throw e;
  }
  let best: { name: string; activity: number } | null = null;
  for (const line of stdout.split('\n')) {
    const [name = '', activity = ''] = line.trim().split(' ');
    if (!SESSION_NAME.test(name)) continue;
    const n = Number(activity);
    if (!best || n > best.activity) best = { name, activity: n };
  }
  return best?.name ?? null;
};

/** Only a definitive "no server" answer from tmux allows removing the socket file. */
export const recoverStaleSocket = async (o: {
  run: TmuxRunner;
  tmux: string;
  socket: string;
  unlink: (p: string) => void;
}): Promise<'live' | 'removed' | 'none'> => {
  try {
    await listSessions(o.run, o.tmux, o.socket);
    return 'live';
  } catch (e) {
    if (!isNoServer(e)) throw e;
  }
  try {
    o.unlink(o.socket);
  } catch (e) {
    if ((e as { code?: unknown })?.code === 'ENOENT') return 'none';
    throw e;
  }
  return 'removed';
};

export const closeCard = async (o: {
  run: TmuxRunner;
  tmux: string;
  socket: string;
  session: string;
  confirm: () => boolean | Promise<boolean>;
}): Promise<boolean> => {
  if (!SESSION_NAME.test(o.session)) return false;
  if (!(await o.confirm())) return false;
  await o.run(o.tmux, [...baseArgs(o.socket), 'kill-session', '-t', o.session]);
  return true;
};

export const listPanesArgv = (socket: string): string[] => [
  ...baseArgs(socket),
  'list-panes',
  '-a',
  '-F',
  '#{session_name} #{pane_pid} #{pane_tty}',
];

const targetOk = (session: string) => SESSION_NAME.test(session);

/** The pane's visible text, to see that nothing is changing before Nexus types into it. */
export const capturePaneArgv = (socket: string, session: string): string[] => {
  if (!targetOk(session)) throw new Error('invalid session name');
  return [...baseArgs(socket), 'capture-pane', '-p', '-t', session];
};

/** Last keystroke time (epoch seconds) of each client attached to the session. */
export const clientActivityArgv = (socket: string, session: string): string[] => {
  if (!targetOk(session)) throw new Error('invalid session name');
  return [...baseArgs(socket), 'list-clients', '-t', session, '-F', '#{client_activity}'];
};

/** Literal text, never key names: `-l` plus `--` so nothing in `text` is read as a tmux key or option. */
export const sendTextArgv = (socket: string, session: string, text: string): string[] => {
  if (!targetOk(session)) throw new Error('invalid session name');
  if (!/^[\x20-\x7e]{1,300}$/.test(text)) throw new Error('unsafe text');
  return [...baseArgs(socket), 'send-keys', '-t', session, '-l', '--', text];
};

export const sendEnterArgv = (socket: string, session: string): string[] => {
  if (!targetOk(session)) throw new Error('invalid session name');
  return [...baseArgs(socket), 'send-keys', '-t', session, 'Enter'];
};
