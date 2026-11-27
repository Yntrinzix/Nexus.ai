import { execFile } from 'node:child_process';
import type { FocusResult, Permission, TerminalAdapter } from './adapter';

export const FOCUS_SCRIPT = `on run argv
  set wanted to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is wanted then
          if miniaturized of w then set miniaturized of w to false
          set selected of t to true
          set index of w to 1
          activate
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  return "not-found"
end run`;

export const SELECTED_SCRIPT = `tell application "Terminal"
  if frontmost then return tty of selected tab of front window
  return ""
end tell`;

/** The TCC prompt may be on screen while permission is unknown (NEW-3). */
export const UNKNOWN_TIMEOUT_MS = 120_000;
export const GRANTED_TIMEOUT_MS = 5_000;
export const SELECTED_TIMEOUT_MS = 1_000;
/** After SIGTERM, wait this long before SIGKILL and settling the job regardless. */
export const KILL_GRACE_MS = 1_000;

const TTY_PATTERN = /^\/dev\/ttys\d{1,4}$/;
const DENIED_PATTERN = /\(-1743\)/;

export interface RunResult {
  /** `null` when the process was killed or never started. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunningProcess {
  readonly result: Promise<RunResult>;
  kill(signal?: NodeJS.Signals): void;
}

export type ProcessRunner = (file: string, args: readonly string[]) => RunningProcess;

export interface Clock {
  /** Returns a cancel function. */
  setTimer(callback: () => void, ms: number): () => void;
}

export interface TerminalAppDeps {
  readonly run: ProcessRunner;
  readonly clock: Clock;
}

export const execFileRunner: ProcessRunner = (file, args) => {
  let kill = (_signal?: NodeJS.Signals): void => {};
  const result = new Promise<RunResult>((resolve) => {
    const child = execFile(file, [...args], (err, stdout, stderr) => {
      const exitCode = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      resolve({ exitCode, stdout, stderr });
    });
    kill = (signal) => {
      child.kill(signal);
    };
  });
  return { result, kill: (signal) => kill(signal) };
};

export const systemClock: Clock = {
  setTimer: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    return () => clearTimeout(handle);
  },
};

type Outcome =
  | { readonly kind: 'exit'; readonly stdout: string }
  | { readonly kind: 'denied' }
  | { readonly kind: 'failed' };

interface Job {
  readonly kind: 'user' | 'background';
  readonly tty: string | null;
  readonly proc: RunningProcess;
  readonly result: Promise<FocusResult> | null;
}

interface PendingFocus {
  readonly tty: string;
  readonly result: Promise<FocusResult>;
  readonly resolve: (result: FocusResult) => void;
}

const FAILED: Outcome = { kind: 'failed' };
const FAILED_RUN: RunResult = { exitCode: null, stdout: '', stderr: '' };

const toFocusResult = (outcome: Outcome): FocusResult => {
  if (outcome.kind === 'denied') return 'denied';
  if (outcome.kind === 'failed') return 'error';
  const out = outcome.stdout.trim();
  return out === 'ok' || out === 'not-found' ? out : 'error';
};

const toSelectedTty = (outcome: Outcome): string | null => {
  if (outcome.kind !== 'exit') return null;
  const out = outcome.stdout.trim();
  return TTY_PATTERN.test(out) ? out : null;
};

export const createTerminalApp = (deps: Partial<TerminalAppDeps> = {}): TerminalAdapter => {
  const run = deps.run ?? execFileRunner;
  const clock = deps.clock ?? systemClock;

  let permission: Permission = 'unknown';
  let current: Job | null = null;
  let pending: PendingFocus | null = null;

  const start = (
    script: string,
    args: readonly string[],
    timeoutMs: number,
  ): { proc: RunningProcess; outcome: Promise<Outcome> } => {
    let proc: RunningProcess;
    try {
      proc = run('osascript', ['-e', script, ...args]);
    } catch {
      // A synchronous spawn failure must still settle the job so the queue advances.
      return {
        proc: { result: Promise.resolve(FAILED_RUN), kill: () => {} },
        outcome: Promise.resolve(FAILED),
      };
    }

    let forceSettle: () => void = () => {};
    const forced = new Promise<RunResult>((resolve) => {
      forceSettle = () => resolve(FAILED_RUN);
    });
    let cancelGrace: (() => void) | null = null;
    const terminate = (): void => {
      if (cancelGrace) return;
      proc.kill('SIGTERM');
      // osascript may ignore SIGTERM; escalate and settle without waiting for exit.
      cancelGrace = clock.setTimer(() => {
        proc.kill('SIGKILL');
        forceSettle();
      }, KILL_GRACE_MS);
    };
    const killable: RunningProcess = { result: proc.result, kill: terminate };

    const cancel = clock.setTimer(terminate, timeoutMs);
    const outcome = Promise.race([proc.result, forced])
      .then((res): Outcome => {
        if (DENIED_PATTERN.test(res.stderr)) {
          permission = 'denied';
          return { kind: 'denied' };
        }
        if (res.exitCode !== 0) return { kind: 'failed' };
        permission = 'granted';
        return { kind: 'exit', stdout: res.stdout };
      })
      // A timeout or pre-emption kill never changes permission (NEW-3).
      .catch((): Outcome => FAILED)
      .finally(() => {
        cancel();
        cancelGrace?.();
      });
    return { proc: killable, outcome };
  };

  const userTimeout = (): number =>
    permission === 'granted' ? GRANTED_TIMEOUT_MS : UNKNOWN_TIMEOUT_MS;

  const finish = (): void => {
    current = null;
    const next = pending;
    if (!next) return;
    pending = null;
    runUser(next.tty, next.result, next.resolve);
  };

  const runUser = (
    tty: string,
    result: Promise<FocusResult>,
    resolve: (r: FocusResult) => void,
  ): void => {
    const { proc, outcome } = start(FOCUS_SCRIPT, [tty], userTimeout());
    current = { kind: 'user', tty, proc, result };
    void outcome.then((o) => {
      resolve(toFocusResult(o));
      finish();
    });
  };

  const deferred = () => {
    let resolve: (r: FocusResult) => void = () => {};
    const result = new Promise<FocusResult>((r) => {
      resolve = r;
    });
    return { result, resolve };
  };

  const focus = (tty: string): Promise<FocusResult> => {
    if (!TTY_PATTERN.test(tty)) return Promise.resolve('error');

    if (pending) {
      if (pending.tty === tty) return pending.result;
      pending.resolve('superseded');
      pending = null;
    } else if (current?.kind === 'user' && current.tty === tty && current.result) {
      return current.result;
    }

    const { result, resolve } = deferred();
    if (!current) {
      runUser(tty, result, resolve);
      return result;
    }
    pending = { tty, result, resolve };
    if (current.kind === 'background') current.proc.kill();
    return result;
  };

  const selectedTty = async (): Promise<string | null | 'busy'> => {
    if (permission !== 'granted') return null;
    if (current || pending) return 'busy';
    const { proc, outcome } = start(SELECTED_SCRIPT, [], SELECTED_TIMEOUT_MS);
    current = { kind: 'background', tty: null, proc, result: null };
    const o = await outcome;
    // Pre-empted: `pending` is set, so the output may be from a killed process.
    const preempted = pending !== null;
    finish();
    return preempted ? null : toSelectedTty(o);
  };

  return {
    get permission() {
      return permission;
    },
    focus,
    selectedTty,
  };
};

export const isTerminalTty = (value: string): boolean => TTY_PATTERN.test(value);
