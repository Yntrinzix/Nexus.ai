import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  attachArgv,
  baseArgs,
  checkSocketDir,
  closeCard,
  latestSession,
  optionCommands,
  recoverStaleSocket,
  resolveTmux,
  type TmuxRunner,
} from './tmux';

const exec = promisify(execFile);
const tmuxPath = resolveTmuxSafe();

/** Real lookup without depending on the unimplemented module (so skip works while red). */
function resolveTmuxSafe(): string | null {
  for (const p of ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux']) if (existsSync(p)) return p;
  for (const d of (process.env.PATH ?? '').split(':'))
    if (d && existsSync(join(d, 'tmux'))) return join(d, 'tmux');
  return null;
}

const run: TmuxRunner = async (file, args) => {
  const { stdout } = await exec(file, args);
  return { stdout };
};

describe.skipIf(!tmuxPath)('AC-T14 real tmux integration', () => {
  let dir: string;
  let socket: string;
  const tmux = tmuxPath as string;
  const session = 'nx-0a0b0c0d';
  const sh = (args: string[]) => run(tmux, [...baseArgs(socket), ...args]);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'nx-tmux-'));
    mkdirSync(join(dir, 's'), { mode: 0o700 });
    socket = join(dir, 's', 'default.sock');
  });
  afterAll(async () => {
    try {
      await sh(['kill-server']);
    } catch {
      /* no server */
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('AC-T14.1 resolves the real binary', () => {
    expect(resolveTmux({ exists: existsSync, pathEnv: process.env.PATH ?? '' })).toEqual({
      state: 'ready',
      path: tmux,
    });
  });

  it('AC-T14.2 socket dir perms: 0700 + owned passes, loosened fails', () => {
    const d = join(dir, 's');
    const fs = { lstatSync: (p: string) => statSyncL(p) };
    const uid = process.getuid?.() ?? 0;
    expect(checkSocketDir(d, fs, uid)).toEqual({ ok: true });
    execFileSync('chmod', ['755', d]);
    expect(checkSocketDir(d, fs, uid).ok).toBe(false);
    execFileSync('chmod', ['700', d]);
  });

  it('AC-T14.3 create, detach: the session survives the attach client dying', async () => {
    await sh(['new-session', '-d', '-s', session, '-c', dir, 'sleep 300']);
    for (const argv of optionCommands(socket, session)) await run(tmux, argv);
    const attach = execFile(tmux, attachArgv(socket, session));
    attach.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    const { stdout } = await sh(['list-sessions', '-F', '#{session_name}']);
    expect(stdout).toContain(session);
  });

  it('AC-T14.4 reattach finds the surviving session as most recent', async () => {
    expect(await latestSession({ run, tmux, socket })).toBe(session);
  });

  it('AC-T14.5 live socket is never removed', async () => {
    const r = await recoverStaleSocket({ run, tmux, socket, unlink: unlinkSync });
    expect(r).toBe('live');
    expect(existsSync(socket)).toBe(true);
  });

  it('AC-T14.6 confirmed card close kills the session; unconfirmed does not', async () => {
    expect(await closeCard({ run, tmux, socket, session, confirm: () => false })).toBe(false);
    expect((await sh(['list-sessions', '-F', '#{session_name}'])).stdout).toContain(session);
    expect(await closeCard({ run, tmux, socket, session, confirm: () => true })).toBe(true);
    await sh(['kill-server']).catch(() => undefined);
  });

  it('AC-T14.7 stale socket (dead server) is recovered and removed', async () => {
    const stale = join(dir, 's', 'stale.sock');
    // A bound-then-abandoned unix socket file: nothing is listening.
    await new Promise<void>((resolve) => {
      const srv = createServer().listen(stale, () => {
        // close() unlinks on some platforms; recreate a plain file path as fallback
        srv.close(() => resolve());
      });
    });
    if (!existsSync(stale)) writeFileSync(stale, '');
    const r = await recoverStaleSocket({ run, tmux, socket: stale, unlink: unlinkSync });
    expect(r).toBe('removed');
    expect(existsSync(stale)).toBe(false);
  });
});

function statSyncL(p: string) {
  const s = lstatSync(p);
  return {
    mode: s.mode,
    uid: s.uid,
    isSymbolicLink: () => s.isSymbolicLink(),
    isDirectory: () => s.isDirectory(),
  };
}
