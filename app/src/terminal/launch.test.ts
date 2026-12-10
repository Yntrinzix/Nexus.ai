import { describe, expect, it, vi } from 'vitest';
import { ensureSocketDir, planLaunch, type SocketDirFs } from './launch';
import type { DirStat, TmuxRunner } from './tmux';

const DIR = '/Users/a/Library/Application Support/Nexus/tmux';
const SOCK = `${DIR}/default.sock`;
const okStat: DirStat = {
  mode: 0o040700,
  uid: 501,
  isSymbolicLink: () => false,
  isDirectory: () => true,
};
const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

describe('ensureSocketDir', () => {
  it('creates a missing dir with mode 0700 then checks it', () => {
    let made = false;
    const fs: SocketDirFs = {
      lstatSync: () => {
        if (!made) throw enoent();
        return okStat;
      },
      mkdirSync: vi.fn(() => {
        made = true;
      }),
    };
    expect(ensureSocketDir(DIR, fs, 501)).toEqual({ ok: true });
    expect(fs.mkdirSync).toHaveBeenCalledWith(DIR, { recursive: true, mode: 0o700 });
  });
  it('refuses an existing loose dir without touching it', () => {
    const fs: SocketDirFs = {
      lstatSync: () => ({ ...okStat, mode: 0o040755 }),
      mkdirSync: vi.fn(),
    };
    expect(ensureSocketDir(DIR, fs, 501).ok).toBe(false);
    expect(fs.mkdirSync).not.toHaveBeenCalled();
  });
  it('refuses when lstat fails for a reason other than ENOENT', () => {
    const fs: SocketDirFs = {
      lstatSync: () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
      mkdirSync: vi.fn(),
    };
    expect(ensureSocketDir(DIR, fs, 501).ok).toBe(false);
    expect(fs.mkdirSync).not.toHaveBeenCalled();
  });
});

describe('planLaunch', () => {
  const base = { tmux: '/t', socket: SOCK, unlink: vi.fn() };
  it('does not touch tmux when there is no socket', async () => {
    const run = vi.fn();
    expect(await planLaunch({ ...base, run, socketExists: false })).toEqual({ kind: 'none' });
    expect(run).not.toHaveBeenCalled();
  });
  it('attaches to the latest of several surviving sessions', async () => {
    const run: TmuxRunner = async () => ({
      stdout: 'nx-aaaaaaaa 10\nnx-bbbbbbbb 30\nnx-cccccccc 20\n',
    });
    expect(await planLaunch({ ...base, run, socketExists: true })).toEqual({
      kind: 'attach',
      session: 'nx-bbbbbbbb',
    });
  });
  it('removes a dead socket and starts empty', async () => {
    const unlink = vi.fn();
    const run: TmuxRunner = async () => {
      throw Object.assign(new Error('x'), { stderr: `no server running on ${SOCK}`, code: 1 });
    };
    expect(await planLaunch({ ...base, unlink, run, socketExists: true })).toEqual({
      kind: 'none',
    });
    expect(unlink).toHaveBeenCalledWith(SOCK);
  });
  it('reports an unrelated failure and deletes nothing', async () => {
    const unlink = vi.fn();
    const run: TmuxRunner = async () => {
      throw Object.assign(new Error('x'), { stderr: 'permission denied', code: 'EACCES' });
    };
    expect((await planLaunch({ ...base, unlink, run, socketExists: true })).kind).toBe('error');
    expect(unlink).not.toHaveBeenCalled();
  });
  it('a live server with no sessions of ours attaches nothing', async () => {
    const run: TmuxRunner = async () => ({ stdout: 'mine 5\n' });
    expect(await planLaunch({ ...base, run, socketExists: true })).toEqual({ kind: 'none' });
  });
});
