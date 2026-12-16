import { describe, expect, it, vi } from 'vitest';
import { EARLY_EXIT_MS, resolveResume, watchEarlyExit } from './resume';
import type { SpawnFs } from './spawn-policy';

const fsOf = (dirs: string[]): SpawnFs => ({
  realpathSync: (p) => {
    if (!dirs.includes(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return p;
  },
  statSync: () => ({ isDirectory: () => true }),
});

describe('resolveResume', () => {
  it('AC2: builds the agent --resume launch in the record folder, with no permission-skipping flag', () => {
    const fs = fsOf(['/proj']);
    expect(resolveResume('copilot', 'abc-1', '/proj', fs)).toEqual({
      ok: true,
      command: 'copilot',
      cwd: '/proj',
      launch: `copilot --resume='abc-1'`,
    });
    expect(resolveResume('cortex', 'abc-1', '/proj', fs)).toEqual({
      ok: true,
      command: 'cortex',
      cwd: '/proj',
      launch: `cortex --resume 'abc-1'`,
    });
  });

  it.each([
    '../x',
    '.hidden',
    'a b',
    'a;rm -rf /',
    "a'b",
    '$(x)',
    '',
    'x'.repeat(129),
    'é',
    42,
    null,
  ])('AC8: refuses session id %j', (id) => {
    expect(resolveResume('cortex', id, '/proj', fsOf(['/proj'])).ok).toBe(false);
  });

  it.each(['/missing', 'relative/dir', '', null, 7])('AC8: refuses folder %j', (folder) => {
    expect(resolveResume('cortex', 'abc', folder, fsOf(['/proj'])).ok).toBe(false);
  });

  it('resumes in the fallback folder when the recorded folder no longer exists', () => {
    const fs = fsOf(['/home/me']);
    expect(resolveResume('copilot', 'abc-1', '/gone/worktree', fs, '/home/me')).toEqual({
      ok: true,
      command: 'copilot',
      cwd: '/home/me',
      launch: `copilot --resume='abc-1'`,
    });
  });

  it.each(['relative/dir', '', null, 7])(
    'still refuses folder %j even with a fallback',
    (folder) => {
      expect(resolveResume('cortex', 'abc', folder, fsOf(['/home/me']), '/home/me').ok).toBe(false);
    },
  );

  it.each(['zsh', 'bash', '', 'Cortex', 'cortex; ls', null])('AC9: refuses agent %j', (agent) => {
    expect(resolveResume(agent, 'abc', '/proj', fsOf(['/proj'])).ok).toBe(false);
  });
});

describe('watchEarlyExit', () => {
  it('AC7: a session that is gone after the window is reported as exited', async () => {
    const sleep = vi.fn(async () => undefined);
    expect(await watchEarlyExit({ sleep, alive: async () => false })).toBe('exited');
    expect(sleep).toHaveBeenCalledWith(EARLY_EXIT_MS);
  });

  it('AC7: a session still running after the window is fine', async () => {
    expect(await watchEarlyExit({ sleep: async () => undefined, alive: async () => true })).toBe(
      'running',
    );
  });

  it('AC7: if liveness cannot be read, it does not claim a failure', async () => {
    const alive = async () => {
      throw new Error('tmux timed out');
    };
    expect(await watchEarlyExit({ sleep: async () => undefined, alive })).toBe('running');
  });
});
