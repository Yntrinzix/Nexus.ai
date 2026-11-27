import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAdapter } from './adapter';
import {
  type Clock,
  FOCUS_SCRIPT,
  GRANTED_TIMEOUT_MS,
  KILL_GRACE_MS,
  type ProcessRunner,
  type RunResult,
  SELECTED_SCRIPT,
  SELECTED_TIMEOUT_MS,
  UNKNOWN_TIMEOUT_MS,
} from './terminal-app';

interface FakeProc {
  readonly file: string;
  readonly args: readonly string[];
  killed: boolean;
  settled: boolean;
  resolve(res: RunResult): void;
}

const makeRunner = () => {
  const calls: FakeProc[] = [];
  let live = 0;
  let maxLive = 0;
  const run: ProcessRunner = (file, args) => {
    let res: (r: RunResult) => void = () => {};
    const result = new Promise<RunResult>((r) => {
      res = r;
    });
    const proc: FakeProc = {
      file,
      args: [...args],
      killed: false,
      settled: false,
      resolve(r) {
        if (proc.settled) return;
        proc.settled = true;
        live -= 1;
        res(r);
      },
    };
    live += 1;
    maxLive = Math.max(maxLive, live);
    calls.push(proc);
    return {
      result,
      kill() {
        proc.killed = true;
        proc.resolve({ exitCode: null, stdout: '', stderr: '' });
      },
    };
  };
  return { run, calls, maxLive: () => maxLive, live: () => live };
};

const makeClock = () => {
  let now = 0;
  const timers: { at: number; cb: () => void; active: boolean }[] = [];
  const clock: Clock = {
    setTimer(cb, ms) {
      const t = { at: now + ms, cb, active: true };
      timers.push(t);
      return () => {
        t.active = false;
      };
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers) {
      if (t.active && t.at <= now) {
        t.active = false;
        t.cb();
      }
    }
  };
  return { clock, advance };
};

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const ok = (stdout = 'ok'): RunResult => ({ exitCode: 0, stdout: `${stdout}\n`, stderr: '' });
const denied: RunResult = {
  exitCode: 1,
  stdout: '',
  stderr: 'execution error: Not authorized to send Apple events to Terminal. (-1743)',
};

const setup = () => {
  const r = makeRunner();
  const c = makeClock();
  const adapter = createAdapter('terminal-app', { run: r.run, clock: c.clock });
  return { ...r, ...c, adapter };
};

const grant = async (s: ReturnType<typeof setup>) => {
  const p = s.adapter.focus('/dev/ttys001');
  s.calls.at(-1)?.resolve(ok());
  await p;
  expect(s.adapter.permission).toBe('granted');
};

const TTY = '/dev/ttys021';

describe('createAdapter', () => {
  // Risk: a typo in adapter name silently gives an undefined adapter
  it('throws for unknown adapter names', () => {
    expect(() => createAdapter('iterm')).toThrow(/Unknown terminal adapter/);
  });
});

describe('injection safety (AC33)', () => {
  // Risk: tty reaches AppleScript source → arbitrary script execution
  it('AC33: focus spawns osascript with exactly [-e, FOCUS_SCRIPT, tty]', async () => {
    const s = setup();
    const p = s.adapter.focus(TTY);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]?.file).toBe('osascript');
    expect(s.calls[0]?.args).toEqual(['-e', FOCUS_SCRIPT, TTY]);
    s.calls[0]?.resolve(ok());
    await p;
  });

  // Risk: script text varying per call means values are being interpolated
  it('AC33: script text is constant and never contains the tty or a title', async () => {
    const s = setup();
    for (const tty of ['/dev/ttys001', '/dev/ttys999']) {
      const p = s.adapter.focus(tty);
      s.calls.at(-1)?.resolve(ok());
      await p;
    }
    expect(s.calls[0]?.args[1]).toBe(s.calls[1]?.args[1]);
    expect(FOCUS_SCRIPT).not.toMatch(/ttys\d/);
    expect(FOCUS_SCRIPT).toMatch(/on run argv/);
    expect(SELECTED_SCRIPT).not.toMatch(/ttys\d/);
    expect(FOCUS_SCRIPT).not.toMatch(/custom title/);
  });

  // Risk: future edit builds a script with interpolation/concatenation
  it('AC33: no *_SCRIPT constant uses template interpolation or +', () => {
    const src = readFileSync(join(__dirname, 'terminal-app.ts'), 'utf8');
    const decls = [...src.matchAll(/export const (\w+_SCRIPT) = (`[^`]*`)\s*;/g)];
    expect(decls.map((d) => d[1]).sort()).toEqual(['FOCUS_SCRIPT', 'SELECTED_SCRIPT']);
    for (const d of decls) expect(d[2]).not.toContain('${');
    expect(src).not.toMatch(/_SCRIPT\s*\+|\+\s*\w*_SCRIPT/);
    expect(src).not.toMatch(/shell\s*:/);
  });

  // Risk: hostile tty escapes the argv boundary or a shell
  it.each([
    '/dev/ttys1"; do shell script "x',
    '/dev/ttys1\n',
    '/dev/ttys',
    '/dev/tty1',
    'ttys001',
    '/dev/ttys12345',
    '',
    '/dev/ttys001 ',
  ])('AC24/AC33: invalid tty %j is rejected before spawn', async (tty) => {
    const s = setup();
    expect(await s.adapter.focus(tty)).toBe('error');
    expect(s.calls).toHaveLength(0);
    expect(s.adapter.permission).toBe('unknown');
  });
});

describe('results (AC23, AC24)', () => {
  // Risk: user sees wrong feedback after clicking a row
  it('AC23: stdout ok → ok', async () => {
    const s = setup();
    const p = s.adapter.focus(TTY);
    s.calls[0]?.resolve(ok('ok'));
    expect(await p).toBe('ok');
  });

  // Risk: "Tab not found" never shown
  it('AC24: stdout not-found → not-found', async () => {
    const s = setup();
    const p = s.adapter.focus(TTY);
    s.calls[0]?.resolve(ok('not-found'));
    expect(await p).toBe('not-found');
    expect(s.adapter.permission).toBe('granted');
  });
});

describe('single-flight priorities (AC25, NEW-2)', () => {
  // Risk: two osascript processes race and focus the wrong tab
  it('AC25: identical concurrent focus shares one call', async () => {
    const s = setup();
    const a = s.adapter.focus(TTY);
    const b = s.adapter.focus(TTY);
    expect(s.calls).toHaveLength(1);
    s.calls[0]?.resolve(ok());
    expect(await a).toBe('ok');
    expect(await b).toBe('ok');
    expect(s.calls).toHaveLength(1);
  });

  // Risk: second click answered with first tab's result, or refused
  it('AC25: different tty waits; latest pending wins, older superseded, never busy', async () => {
    const s = setup();
    const a = s.adapter.focus('/dev/ttys001');
    const b = s.adapter.focus('/dev/ttys002');
    const c = s.adapter.focus('/dev/ttys003');
    expect(s.calls).toHaveLength(1);
    expect(await b).toBe('superseded');
    s.calls[0]?.resolve(ok('not-found'));
    expect(await a).toBe('not-found');
    await flush();
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1]?.args).toEqual(['-e', FOCUS_SCRIPT, '/dev/ttys003']);
    s.calls[1]?.resolve(ok('ok'));
    expect(await c).toBe('ok');
    expect(s.maxLive()).toBe(1);
  });

  // Risk: pending same-tty click spawns a duplicate call
  it('AC25: same tty as pending shares the pending result', async () => {
    const s = setup();
    const a = s.adapter.focus('/dev/ttys001');
    const b = s.adapter.focus('/dev/ttys002');
    const b2 = s.adapter.focus('/dev/ttys002');
    s.calls[0]?.resolve(ok());
    await a;
    await flush();
    s.calls[1]?.resolve(ok());
    expect(await b).toBe('ok');
    expect(await b2).toBe('ok');
    expect(s.calls).toHaveLength(2);
  });

  // Risk: user click blocked behind a background frontmost check
  it('AC25: focus pre-empts in-flight selectedTty (killed, focus runs, check → null)', async () => {
    const s = setup();
    await grant(s);
    const check = s.adapter.selectedTty();
    expect(s.calls.at(-1)?.args).toEqual(['-e', SELECTED_SCRIPT]);
    const f = s.adapter.focus(TTY);
    expect(s.calls.at(-1)?.killed).toBe(true);
    expect(await check).toBeNull();
    await flush();
    const last = s.calls.at(-1);
    expect(last?.args).toEqual(['-e', FOCUS_SCRIPT, TTY]);
    last?.resolve(ok());
    expect(await f).toBe('ok');
    expect(s.maxLive()).toBe(1);
  });

  // Risk: background polling stacks processes
  it('AC25: selectedTty returns busy while a focus or check is in flight', async () => {
    const s = setup();
    await grant(s);
    const f = s.adapter.focus(TTY);
    expect(await s.adapter.selectedTty()).toBe('busy');
    s.calls.at(-1)?.resolve(ok());
    await f;
    const c1 = s.adapter.selectedTty();
    expect(await s.adapter.selectedTty()).toBe('busy');
    s.calls.at(-1)?.resolve(ok(TTY));
    expect(await c1).toBe(TTY);
    expect(s.maxLive()).toBe(1);
  });

  // Risk: garbage stdout treated as a tty → notification wrongly suppressed
  it('AC21: selectedTty error or bad output → null', async () => {
    const s = setup();
    await grant(s);
    const c1 = s.adapter.selectedTty();
    s.calls.at(-1)?.resolve({ exitCode: 1, stdout: '', stderr: 'boom' });
    expect(await c1).toBeNull();
    const c2 = s.adapter.selectedTty();
    s.calls.at(-1)?.resolve(ok(''));
    expect(await c2).toBeNull();
    const c3 = s.adapter.selectedTty();
    s.calls.at(-1)?.resolve(ok('/dev/ttys1"; x'));
    expect(await c3).toBeNull();
  });
});

describe('permission (AC21, AC25, NEW-3)', () => {
  // Risk: background call triggers TCC prompt without a user action
  it('AC21/AC25: starts unknown; selectedTty does not spawn until granted', async () => {
    const s = setup();
    expect(s.adapter.permission).toBe('unknown');
    expect(await s.adapter.selectedTty()).toBeNull();
    expect(s.calls).toHaveLength(0);
  });

  // Risk: denied loop re-prompts or spams osascript
  it('AC25: -1743 → denied; no automatic retry; next focus spawns; success → granted', async () => {
    const s = setup();
    const p = s.adapter.focus(TTY);
    s.calls[0]?.resolve(denied);
    expect(await p).toBe('denied');
    expect(s.adapter.permission).toBe('denied');
    expect(await s.adapter.selectedTty()).toBeNull();
    s.advance(10 * 60_000);
    await flush();
    expect(s.calls).toHaveLength(1);
    const p2 = s.adapter.focus(TTY);
    expect(s.calls).toHaveLength(2);
    s.calls[1]?.resolve(ok());
    expect(await p2).toBe('ok');
    expect(s.adapter.permission).toBe('granted');
  });

  // Risk: TCC prompt on screen gets killed early and user is told denied
  it('AC25/NEW-3: while unknown, hanging call killed only at 120 s; stays unknown', async () => {
    const s = setup();
    const p = s.adapter.focus(TTY);
    s.advance(UNKNOWN_TIMEOUT_MS - 1);
    expect(s.calls[0]?.killed).toBe(false);
    s.advance(1);
    expect(s.calls[0]?.killed).toBe(true);
    expect(await p).toBe('error');
    expect(s.adapter.permission).toBe('unknown');
    expect(UNKNOWN_TIMEOUT_MS).toBe(120_000);
  });

  // Risk: a hung Terminal blocks every click for 2 minutes after grant
  it('AC25: once granted, focus timeout is 5 s and kill keeps granted', async () => {
    const s = setup();
    await grant(s);
    const p = s.adapter.focus(TTY);
    s.advance(GRANTED_TIMEOUT_MS - 1);
    expect(s.calls.at(-1)?.killed).toBe(false);
    s.advance(1);
    expect(s.calls.at(-1)?.killed).toBe(true);
    expect(await p).toBe('error');
    expect(s.adapter.permission).toBe('granted');
    expect(GRANTED_TIMEOUT_MS).toBe(5_000);
  });

  // Risk: frontmost check hangs and blocks notification path
  it('AC21: selectedTty is capped at 1 s and resolves null', async () => {
    const s = setup();
    await grant(s);
    const c = s.adapter.selectedTty();
    s.advance(SELECTED_TIMEOUT_MS);
    expect(s.calls.at(-1)?.killed).toBe(true);
    expect(await c).toBeNull();
    expect(s.adapter.permission).toBe('granted');
  });

  // Risk: a stale timer kills the next process after early completion
  it('AC25: completed call cancels its timer', async () => {
    const s = setup();
    await grant(s);
    const p = s.adapter.focus(TTY);
    s.calls.at(-1)?.resolve(ok());
    await p;
    s.advance(UNKNOWN_TIMEOUT_MS);
    expect(s.calls.every((c) => !c.killed)).toBe(true);
  });
});

interface StubbornProc {
  readonly args: readonly string[];
  readonly signals: (NodeJS.Signals | undefined)[];
  resolve(res: RunResult): void;
}

/** A fake whose result never resolves on kill; it only records signals. */
const setupStubborn = () => {
  const calls: StubbornProc[] = [];
  let throwNext = false;
  const run: ProcessRunner = (_file, args) => {
    if (throwNext) {
      throwNext = false;
      throw new Error('spawn EAGAIN');
    }
    let res: (r: RunResult) => void = () => {};
    const result = new Promise<RunResult>((r) => {
      res = r;
    });
    const proc: StubbornProc = { args: [...args], signals: [], resolve: (r) => res(r) };
    calls.push(proc);
    return { result, kill: (signal) => proc.signals.push(signal) };
  };
  const c = makeClock();
  const adapter = createAdapter('terminal-app', { run, clock: c.clock });
  return { ...c, adapter, calls, throwOnce: () => (throwNext = true) };
};

type Stubborn = ReturnType<typeof setupStubborn>;

const grantStubborn = async (s: Stubborn) => {
  const p = s.adapter.focus('/dev/ttys001');
  s.calls.at(-1)?.resolve(ok());
  await p;
  expect(s.adapter.permission).toBe('granted');
};

describe('kill escalation and spawn failure (AC25 hardening)', () => {
  // Risk: osascript ignoring SIGTERM wedges the queue forever; every later click hangs.
  // Revert-proof: pre-hardening code only awaited proc.result after kill() → focus never settles.
  it('QA-T4-001 AC25: timeout SIGTERM → SIGKILL after grace; job settles, queue advances', async () => {
    const s = setupStubborn();
    await grantStubborn(s);
    const first = s.adapter.focus(TTY);
    const second = s.adapter.focus('/dev/ttys022');
    const hung = s.calls.at(-1);
    s.advance(GRANTED_TIMEOUT_MS);
    expect(hung?.signals).toEqual(['SIGTERM']);
    s.advance(KILL_GRACE_MS - 1);
    await flush();
    expect(hung?.signals).toEqual(['SIGTERM']);
    s.advance(1);
    expect(hung?.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(await first).toBe('error');
    await flush();
    expect(s.calls.at(-1)?.args.at(-1)).toBe('/dev/ttys022');
    s.calls.at(-1)?.resolve(ok());
    expect(await second).toBe('ok');
    expect(s.adapter.permission).toBe('granted');
    expect(KILL_GRACE_MS).toBe(1_000);
  });

  // Risk: user click is stranded behind a background frontmost check that ignores SIGTERM.
  // Revert-proof: pre-hardening, selectedTty and the queued focus would never resolve.
  it('QA-T4-001 AC25: pre-empted stubborn selectedTty escalates; focus then runs', async () => {
    const s = setupStubborn();
    await grantStubborn(s);
    const sel = s.adapter.selectedTty();
    const bg = s.calls.at(-1);
    const f = s.adapter.focus(TTY);
    expect(bg?.signals).toEqual(['SIGTERM']);
    s.advance(KILL_GRACE_MS);
    expect(bg?.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(await sel).toBeNull();
    await flush();
    expect(s.calls.at(-1)?.args.at(-1)).toBe(TTY);
    s.calls.at(-1)?.resolve(ok());
    expect(await f).toBe('ok');
    expect(s.adapter.permission).toBe('granted');
  });

  // Risk: a leftover grace timer SIGKILLs / double-settles after a normal exit.
  // Revert-proof: if cancelGrace is not called in finally, SIGKILL is sent here.
  it('QA-T4-001 AC25: exit inside grace window cancels SIGKILL; no double kill', async () => {
    const s = setupStubborn();
    await grantStubborn(s);
    const p = s.adapter.focus(TTY);
    const proc = s.calls.at(-1);
    s.advance(GRANTED_TIMEOUT_MS);
    s.advance(KILL_GRACE_MS / 2);
    proc?.resolve({ exitCode: null, stdout: '', stderr: '' });
    expect(await p).toBe('error');
    s.advance(10 * KILL_GRACE_MS);
    await flush();
    expect(proc?.signals).toEqual(['SIGTERM']);
    expect(s.adapter.permission).toBe('granted');
  });

  // Risk: a synchronous spawn throw leaves `current` set → every later focus is stuck.
  // Revert-proof: pre-hardening, run() threw out of focus/selectedTty and `current` stayed wedged.
  it('QA-T4-002 AC25: run() throwing → focus error, selectedTty null, queue not wedged', async () => {
    const s = setupStubborn();
    s.throwOnce();
    expect(await s.adapter.focus(TTY)).toBe('error');
    await grantStubborn(s);
    s.throwOnce();
    expect(await s.adapter.selectedTty()).toBeNull();
    await flush();
    const p = s.adapter.focus(TTY);
    s.calls.at(-1)?.resolve(ok());
    expect(await p).toBe('ok');
    expect(s.adapter.permission).toBe('granted');
  });
});
