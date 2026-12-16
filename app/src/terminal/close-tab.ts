import { execFile } from 'node:child_process';

/**
 * Closes the Terminal tab on a tty the way Terminal itself does: hang up (SIGHUP) everything
 * attached to it. Terminal's AppleScript can't close a single tab, so when the profile leaves
 * the emptied tab open, the window is closed too, but only if that tab is its only one.
 */

export type CloseResult = 'closed' | 'not-found' | 'still-running' | 'error';

export interface CloseDeps {
  /** pids attached to `ttysNNN`; [] when none. */
  pidsOn: (tty: string) => Promise<number[]>;
  signal: (pid: number, signal: NodeJS.Signals) => void;
  /** Runs CLOSE_EMPTY_SCRIPT for the tty; resolves to its stdout. */
  closeEmpty: (tty: string) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
}

const TTY_PATTERN = /^\/dev\/(ttys\d{1,4})$/;
const STEP_MS = 250;
const HUP_WAIT_MS = 1500;
const TERM_WAIT_MS = 1500;

/** Closes the window only when its single tab has nothing running; never touches other tabs. */
export const CLOSE_EMPTY_SCRIPT = `on run argv
  set wanted to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is wanted then
          if busy of t then return "busy"
          if (count tabs of w) is 1 then
            close w
            return "closed"
          end if
          return "left-open"
        end if
      end repeat
    end repeat
  end tell
  return "gone"
end run`;

const run = (file: string, args: string[]) =>
  new Promise<string>((resolve) => {
    execFile(
      file,
      args,
      { env: { ...process.env, LC_ALL: 'C' }, timeout: 5000 },
      (_error, stdout) => resolve(String(stdout).trim()),
    );
  });

export const defaultCloseDeps: CloseDeps = {
  pidsOn: async (tty) =>
    (await run('ps', ['-t', tty, '-o', 'pid=']))
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 1),
  signal: (pid, signal) => process.kill(pid, signal),
  closeEmpty: (tty) => run('osascript', ['-e', CLOSE_EMPTY_SCRIPT, tty]),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const waitUntilEmpty = async (name: string, ms: number, deps: CloseDeps) => {
  for (let waited = 0; waited < ms; waited += STEP_MS) {
    if ((await deps.pidsOn(name)).length === 0) return true;
    await deps.sleep(STEP_MS);
  }
  return (await deps.pidsOn(name)).length === 0;
};

const signalAll = (pids: readonly number[], signal: NodeJS.Signals, deps: CloseDeps) => {
  for (const pid of pids) {
    try {
      deps.signal(pid, signal);
    } catch {
      // Already exited, or not ours: nothing to do.
    }
  }
};

export const closeTerminalTab = async (
  tty: string,
  deps: CloseDeps = defaultCloseDeps,
): Promise<CloseResult> => {
  const name = TTY_PATTERN.exec(tty)?.[1];
  if (!name) return 'error';
  try {
    const pids = await deps.pidsOn(name);
    if (pids.length === 0) return (await deps.closeEmpty(tty)) === 'gone' ? 'not-found' : 'closed';

    signalAll(pids, 'SIGHUP', deps);
    if (!(await waitUntilEmpty(name, HUP_WAIT_MS, deps))) {
      // Something ignored the hang-up (e.g. a nohup'd job): ask it to stop once more, no SIGKILL.
      signalAll(await deps.pidsOn(name), 'SIGTERM', deps);
      if (!(await waitUntilEmpty(name, TERM_WAIT_MS, deps))) return 'still-running';
    }
    const tab = await deps.closeEmpty(tty);
    return tab === 'busy' ? 'still-running' : 'closed';
  } catch {
    return 'error';
  }
};

export type TabContent = 'agent-only' | 'other' | 'unknown';

export interface Proc {
  pid: number;
  ppid: number;
  command: string;
}

/** What may share a tab with the agent: the login and shell that started it. */
const SHELLS = new Set(['login', 'zsh', 'bash', 'sh', 'fish']);

const isShell = (command: string) => SHELLS.has(command.replace(/^-/, ''));

/**
 * Whether the tab holds anything besides the agent: its login and shell, the agent itself and
 * its descendants (its tools) are fine. Anything unreadable is `unknown`, never `agent-only`.
 */
export const inspectTab = async (
  tty: string,
  agentPid: number | undefined,
  deps: { procsOn: (tty: string) => Promise<Proc[]>; ttyOf?: (pid: number) => Promise<string> },
): Promise<TabContent> => {
  const name = TTY_PATTERN.exec(tty)?.[1];
  if (!name || agentPid === undefined) return 'unknown';
  let procs: Proc[];
  try {
    procs = await deps.procsOn(name);
    // A wrapper such as kiro-cli-term runs the shell on a nested pty the tab doesn't list.
    if (!procs.some((proc) => proc.pid === agentPid) && deps.ttyOf) {
      const raw = (await deps.ttyOf(agentPid)).trim();
      const inner = TTY_PATTERN.exec(raw.startsWith('/dev/') ? raw : `/dev/${raw}`)?.[1];
      if (inner && inner !== name) procs = [...procs, ...(await deps.procsOn(inner))];
    }
  } catch {
    return 'unknown';
  }
  if (!procs.some((proc) => proc.pid === agentPid)) return 'unknown';
  const agentTree = new Set([agentPid]);
  // Repeat until no new child joins: ps lists in pid order, which is not parent-first.
  for (let grew = true; grew; ) {
    grew = false;
    for (const proc of procs)
      if (agentTree.has(proc.ppid) && !agentTree.has(proc.pid)) {
        agentTree.add(proc.pid);
        grew = true;
      }
  }
  // Whatever launched the agent (login, a wrapper) belongs to the tab too.
  const launchers = new Set<number>();
  const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
  for (let cur = byPid.get(agentPid)?.ppid; cur !== undefined && byPid.has(cur); ) {
    if (launchers.has(cur)) break;
    launchers.add(cur);
    cur = byPid.get(cur)?.ppid;
  }
  return procs.every(
    (proc) => agentTree.has(proc.pid) || launchers.has(proc.pid) || isShell(proc.command),
  )
    ? 'agent-only'
    : 'other';
};

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(.+)$/;

export const defaultProcsOn = async (tty: string): Promise<Proc[]> =>
  (await run('ps', ['-t', tty, '-o', 'pid=,ppid=,comm='])).split('\n').flatMap((line) => {
    const [, pid, ppid, command] = PS_LINE.exec(line) ?? [];
    return pid && ppid && command
      ? [{ pid: Number(pid), ppid: Number(ppid), command: command.split('/').pop() ?? command }]
      : [];
  });

export const defaultTtyOf = async (pid: number): Promise<string> =>
  (await run('ps', ['-p', String(pid), '-o', 'tty='])).trim();
