import { describe, expect, it, vi } from 'vitest';
import {
  attachArgv,
  baseArgs,
  checkSocketDir,
  closeCard,
  type DirStat,
  latestSession,
  makeSessionName,
  newSessionArgv,
  optionCommands,
  recoverStaleSocket,
  resolveTmux,
  SESSION_NAME,
  type TmuxRunner,
} from './tmux';

const SOCK = '/Users/a/Library/Application Support/Nexus/tmux/default.sock';
const TMUX = '/opt/homebrew/bin/tmux';
const flat = (argvs: string[][]) => argvs.map((a) => a.join(' ')).join('\n');

describe('AC-T7 session names', () => {
  it('AC-T7.1 nx-<8 hex> from the injected rng bytes', () => {
    const name = makeSessionName((n) => Uint8Array.from({ length: n }, (_, i) => 0xa0 + i));
    expect(name).toMatch(SESSION_NAME);
    expect(name).toBe('nx-a0a1a2a3');
  });
  it('AC-T7.2 two different rng outputs give different names', () => {
    const a = makeSessionName(() => Uint8Array.from([1, 2, 3, 4]));
    const b = makeSessionName(() => Uint8Array.from([4, 3, 2, 1]));
    expect(a).not.toBe(b);
  });
});

describe('AC-T8 binary lookup', () => {
  it('AC-T8.1 prefers /opt/homebrew/bin, then /usr/local/bin', () => {
    const all = new Set([TMUX, '/usr/local/bin/tmux']);
    expect(resolveTmux({ exists: (p) => all.has(p) })).toEqual({ state: 'ready', path: TMUX });
    all.delete(TMUX);
    expect(resolveTmux({ exists: (p) => all.has(p) })).toEqual({
      state: 'ready',
      path: '/usr/local/bin/tmux',
    });
  });
  it('AC-T8.2 none found => tmux-missing', () => {
    expect(resolveTmux({ exists: () => false })).toEqual({ state: 'tmux-missing' });
  });
  it('SEC-2 never looks at PATH: a tmux only on PATH is not used', () => {
    const asked: string[] = [];
    const r = resolveTmux({
      exists: (p) => {
        asked.push(p);
        return p === '/usr/bin/tmux';
      },
    });
    expect(r).toEqual({ state: 'tmux-missing' });
    expect(asked.every((p) => p.startsWith('/opt/homebrew/') || p.startsWith('/usr/local/'))).toBe(
      true,
    );
  });
});

describe('AC-T9 socket dir safety', () => {
  const dir = '/Users/a/Library/Application Support/Nexus/tmux';
  const st = (over: Partial<DirStat> = {}): DirStat => ({
    mode: 0o040700,
    uid: 501,
    isSymbolicLink: () => false,
    isDirectory: () => true,
    ...over,
  });
  const check = (s: DirStat) => checkSocketDir(dir, { lstatSync: () => s }, 501);
  it('AC-T9.1 accepts a 0700 directory owned by the uid', () => {
    expect(check(st())).toEqual({ ok: true });
  });
  it('AC-T9.2 refuses wrong mode (group/other access)', () => {
    for (const mode of [0o040755, 0o040750, 0o040701, 0o040777, 0o040770])
      expect(check(st({ mode })).ok).toBe(false);
  });
  it('AC-T9.3 refuses wrong owner', () => {
    expect(check(st({ uid: 0 })).ok).toBe(false);
  });
  it('AC-T9.4 refuses a symlink even if the target looks right', () => {
    expect(check(st({ isSymbolicLink: () => true })).ok).toBe(false);
  });
  it('AC-T9.5 refuses a non-directory', () => {
    expect(check(st({ isDirectory: () => false })).ok).toBe(false);
  });
  it('AC-T9.6 refuses when the dir is missing (lstat throws)', () => {
    const r = checkSocketDir(
      dir,
      {
        lstatSync: () => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      },
      501,
    );
    expect(r.ok).toBe(false);
  });
});

describe('new-session launch string', () => {
  const last = (a: string[]) => a[a.length - 1];
  it('runs the bare command by default and the launch string (with its flag) when given', () => {
    const o = { socket: SOCK, session: 'nx-0123abcd', cwd: '/r', command: 'copilot' as const };
    expect(last(newSessionArgv(o))).toBe('copilot');
    expect(last(newSessionArgv({ ...o, launch: 'copilot --yolo' }))).toBe('copilot --yolo');
  });
});

describe('AC-T10 tmux argv and options', () => {
  it('AC-T10.1 every call ignores user config and uses the private socket', () => {
    const base = baseArgs(SOCK);
    expect(base.slice(0, 2)).toEqual(['-f', '/dev/null']);
    expect(base).toEqual(expect.arrayContaining(['-S', SOCK]));
    for (const a of [
      ...optionCommands(SOCK, 'nx-0123abcd'),
      newSessionArgv({ socket: SOCK, session: 'nx-0123abcd', cwd: '/r', command: 'cortex' }),
      attachArgv(SOCK, 'nx-0123abcd'),
    ]) {
      const i = a.indexOf('-f');
      expect(i).toBeGreaterThanOrEqual(0);
      expect(a[i + 1]).toBe('/dev/null');
      expect(a).toEqual(expect.arrayContaining(['-S', SOCK]));
    }
  });
  it('AC-T10.2 hardening options are set explicitly', () => {
    const text = flat(optionCommands(SOCK, 'nx-0123abcd'));
    expect(text).toMatch(/status off/);
    expect(text).toMatch(/mouse on/);
    expect(text).toMatch(/set-clipboard off/);
    expect(text).toMatch(/allow-passthrough off/);
    expect(text).toMatch(/allow-rename off/);
    expect(optionCommands(SOCK, 'nx-0123abcd')).toContainEqual([
      ...baseArgs(SOCK),
      'set-option',
      '-g',
      'update-environment',
      '',
    ]);
    // QA-008: no prefix means a pane can't split itself into a pane Nexus never mapped.
    expect(text).toMatch(/prefix None/);
    expect(text).toMatch(/prefix2 None/);
  });
  it('AC-T10.3 new-session argv is an array, runs zsh -l -i, no shell, no board text', () => {
    const argv = newSessionArgv({
      socket: SOCK,
      session: 'nx-0123abcd',
      cwd: '/Users/a/repo',
      command: 'copilot',
    });
    expect(Array.isArray(argv)).toBe(true);
    expect(argv).toEqual(expect.arrayContaining(['new-session', '-d', '-s', 'nx-0123abcd']));
    expect(argv).toEqual(expect.arrayContaining(['-c', '/Users/a/repo']));
    expect(argv).not.toContain('sh');
    expect(argv).not.toContain('bash');
    expect(argv.join(' ')).not.toMatch(/[;&|`$]/);
    // the agent command is the final argv elements, never a joined string with the folder
    expect(argv.join(' ')).toMatch(/zsh -l -i/);
    expect(argv.some((a) => a.includes('copilot'))).toBe(true);
  });
  it('AC-T10.4 session name in argv is always the generated one, not derived from cwd', () => {
    const argv = newSessionArgv({
      socket: SOCK,
      session: 'nx-0123abcd',
      cwd: '/Users/a/My Secret Card Title',
      command: 'cortex',
    });
    const s = argv.indexOf('-s');
    expect(argv[s + 1]).toMatch(SESSION_NAME);
  });
  it('AC-T10.5 attach argv targets the named session', () => {
    expect(attachArgv(SOCK, 'nx-0123abcd')).toEqual(
      expect.arrayContaining(['attach-session', '-t', 'nx-0123abcd']),
    );
  });
});

describe('AC-T11 launch attaches to the most recently active session', () => {
  const runner = (stdout: string): TmuxRunner => vi.fn(async () => ({ stdout }));
  it('AC-T11.1 picks the highest session_activity via execFile argv', async () => {
    const run = runner('nx-aaaaaaaa 100\nnx-bbbbbbbb 300\nnx-cccccccc 200\n');
    expect(await latestSession({ run, tmux: TMUX, socket: SOCK })).toBe('nx-bbbbbbbb');
    const [file, args] = vi.mocked(run).mock.calls[0] as [string, string[]];
    expect(file).toBe(TMUX);
    expect(Array.isArray(args)).toBe(true);
    expect(args).toContain('list-sessions');
    expect(args.join(' ')).toContain('#{session_activity}');
  });
  it('AC-T11.2 ignores sessions not named nx-<8hex> (not ours)', () => {
    const run = runner('mine 999\nnx-aaaaaaaa 100\n');
    return expect(latestSession({ run, tmux: TMUX, socket: SOCK })).resolves.toBe('nx-aaaaaaaa');
  });
  it('AC-T11.3 no sessions or no server => null', async () => {
    expect(await latestSession({ run: runner(''), tmux: TMUX, socket: SOCK })).toBeNull();
    const dead: TmuxRunner = async () => {
      throw Object.assign(new Error('x'), { stderr: 'no server running on /s', code: 1 });
    };
    expect(await latestSession({ run: dead, tmux: TMUX, socket: SOCK })).toBeNull();
  });
});

describe('AC-T12 stale socket recovery', () => {
  const failing =
    (e: Record<string, unknown>): TmuxRunner =>
    async () => {
      throw Object.assign(new Error('tmux failed'), e);
    };
  it('AC-T12.1 deletes only after "no server running"', async () => {
    const unlink = vi.fn();
    const r = await recoverStaleSocket({
      run: failing({ stderr: `no server running on ${SOCK}`, code: 1 }),
      tmux: TMUX,
      socket: SOCK,
      unlink,
    });
    expect(r).toBe('removed');
    expect(unlink).toHaveBeenCalledWith(SOCK);
  });
  it('AC-T12.2 deletes on ECONNREFUSED', async () => {
    const unlink = vi.fn();
    const r = await recoverStaleSocket({
      run: failing({ stderr: 'error connecting to /s (Connection refused)', code: 'ECONNREFUSED' }),
      tmux: TMUX,
      socket: SOCK,
      unlink,
    });
    expect(r).toBe('removed');
    expect(unlink).toHaveBeenCalledWith(SOCK);
  });
  it('AC-T12.3 NEVER deletes when the server answers', async () => {
    const unlink = vi.fn();
    const r = await recoverStaleSocket({
      run: async () => ({ stdout: 'nx-aaaaaaaa 100\n' }),
      tmux: TMUX,
      socket: SOCK,
      unlink,
    });
    expect(r).toBe('live');
    expect(unlink).not.toHaveBeenCalled();
  });
  it('AC-T12.4 NEVER deletes on an unrelated failure (timeout, EACCES, unknown)', async () => {
    for (const e of [
      { stderr: 'permission denied', code: 'EACCES' },
      { stderr: '', code: 'ETIMEDOUT' },
      { stderr: 'something odd', code: 1 },
    ]) {
      const unlink = vi.fn();
      await recoverStaleSocket({ run: failing(e), tmux: TMUX, socket: SOCK, unlink }).catch(
        () => undefined,
      );
      expect(unlink).not.toHaveBeenCalled();
    }
  });
  it('AC-T12.5 a live server with zero sessions (empty output) is still live', async () => {
    const unlink = vi.fn();
    const r = await recoverStaleSocket({
      run: async () => ({ stdout: '' }),
      tmux: TMUX,
      socket: SOCK,
      unlink,
    });
    expect(r).toBe('live');
    expect(unlink).not.toHaveBeenCalled();
  });
});

describe('AC-T13 closing a card', () => {
  it('AC-T13.1 kills the session only after confirm returns true', async () => {
    const run = vi.fn(async () => ({ stdout: '' }));
    const confirm = vi.fn(() => true);
    expect(
      await closeCard({ run, tmux: TMUX, socket: SOCK, session: 'nx-0123abcd', confirm }),
    ).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    const [file, args] = run.mock.calls[0] as unknown as [string, string[]];
    expect(file).toBe(TMUX);
    expect(args).toEqual(expect.arrayContaining(['kill-session', '-t', 'nx-0123abcd']));
  });
  it('AC-T13.2 confirm false (sync or async) => nothing killed', async () => {
    for (const confirm of [() => false, async () => false]) {
      const run = vi.fn(async () => ({ stdout: '' }));
      expect(
        await closeCard({ run, tmux: TMUX, socket: SOCK, session: 'nx-0123abcd', confirm }),
      ).toBe(false);
      expect(run).not.toHaveBeenCalled();
    }
  });
  it('AC-T13.3 refuses a session name that is not nx-<8hex>', async () => {
    const run = vi.fn(async () => ({ stdout: '' }));
    const r = await closeCard({
      run,
      tmux: TMUX,
      socket: SOCK,
      session: '; kill-server',
      confirm: () => true,
    }).catch(() => false);
    expect(r).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});
