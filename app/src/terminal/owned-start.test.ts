/**
 * RED (QA-005): the checks around starting an owned launch, as a pure, injectable function.
 * Assumed: src/terminal/owned-start.ts
 *   startOwnedChecked(req: OwnedLaunchRequest, deps: {
 *     ready(): boolean;                          // usable tmux + window
 *     valid(req: OwnedLaunchRequest): boolean;   // resolveOwnedLaunch ok
 *     runWorktree(args: string[]): Promise<string>;
 *     isDir(path: string): boolean;              // absolute, existing directory
 *     start(req: OwnedLaunchRequest): Promise<'opened' | 'unavailable' | 'error'>;
 *   }): Promise<'opened' | 'unavailable' | 'error'>
 */
/// <reference types="vite/client" />
import { describe, expect, it, vi } from 'vitest';
import type { OwnedLaunchRequest } from './owned-launch';

type Result = 'opened' | 'unavailable' | 'error';
interface Deps {
  ready: () => boolean;
  valid: (req: OwnedLaunchRequest) => boolean;
  runWorktree: (args: string[]) => Promise<string>;
  isDir: (path: string) => boolean;
  start: (req: OwnedLaunchRequest) => Promise<Result>;
}
const mods = import.meta.glob('./owned-start.ts');
const importSeam = async (f?: () => Promise<unknown>) => {
  if (!f) throw new Error('RED: src/terminal/owned-start.ts does not exist yet');
  return f();
};
const load = async () =>
  (await importSeam(mods['./owned-start.ts'])) as {
    startOwnedChecked: (req: OwnedLaunchRequest, deps: Deps) => Promise<Result>;
  };

const branch: OwnedLaunchRequest = {
  kind: 'branch',
  agent: 'cortex',
  cwd: '/r',
  prompt: 'p',
  env: {},
  worktreeSlug: 'auth-branch-1',
};
const firstStart = (d: Deps) =>
  vi.mocked(d.start).mock.calls[0]?.[0] as unknown as Record<string, unknown>;
const deps = (over: Partial<Deps> = {}): Deps => ({
  ready: () => true,
  valid: () => true,
  runWorktree: vi.fn(async () => '/r/.worktrees/auth-branch-1\n'),
  isDir: () => true,
  start: vi.fn(async () => 'opened' as const),
  ...over,
});

describe('AC1 QA-005: a worktree is made only for a launch that will really start', () => {
  it('AC1 QA-005: tmux unavailable -> "unavailable" and no worktree is created before the Terminal fallback', async () => {
    const d = deps({ ready: () => false });
    const { startOwnedChecked } = await load();
    expect(await startOwnedChecked(branch, d)).toBe('unavailable');
    expect(d.runWorktree).not.toHaveBeenCalled();
    expect(d.start).not.toHaveBeenCalled();
  });

  it('AC1/AC5 QA-005: an invalid request is refused ("error") before any worktree exists', async () => {
    const d = deps({ valid: () => false });
    const { startOwnedChecked } = await load();
    expect(await startOwnedChecked(branch, d)).toBe('error');
    expect(d.runWorktree).not.toHaveBeenCalled();
    expect(d.start).not.toHaveBeenCalled();
  });

  it('AC1 QA-005: ready and valid -> worktree first, then the launch in that folder (no slug passed on)', async () => {
    const d = deps();
    const { startOwnedChecked } = await load();
    expect(await startOwnedChecked(branch, d)).toBe('opened');
    expect(d.runWorktree).toHaveBeenCalledWith(['/r', 'auth-branch-1']);
    const sent = firstStart(d) as Record<string, unknown>;
    expect(sent.cwd).toBe('/r/.worktrees/auth-branch-1');
    expect(sent.worktreeSlug).toBeUndefined();
  });

  it.each([
    ['empty', ''],
    ['relative', 'rel/dir\n'],
    ['a message', 'error: not a git repository'],
    ['multi-line', '/a\n/b'],
  ])('AC1 QA-005: helper output that is %s falls back to req.cwd', async (_n, out) => {
    const d = deps({ runWorktree: vi.fn(async () => out) });
    const { startOwnedChecked } = await load();
    await startOwnedChecked(branch, d);
    expect(firstStart(d).cwd).toBe('/r');
  });

  it('AC1 QA-005: an absolute path that does not exist falls back to req.cwd', async () => {
    const d = deps({ isDir: () => false });
    const { startOwnedChecked } = await load();
    await startOwnedChecked(branch, d);
    expect(firstStart(d).cwd).toBe('/r');
  });

  it('AC1 QA-005: a throwing worktree helper falls back to req.cwd instead of failing the branch', async () => {
    const d = deps({
      runWorktree: vi.fn(async () => {
        throw new Error('no git');
      }),
    });
    const { startOwnedChecked } = await load();
    expect(await startOwnedChecked(branch, d)).toBe('opened');
    expect(firstStart(d).cwd).toBe('/r');
  });

  it('AC1 QA-005: with no slug (worktrees off) the helper is never run', async () => {
    const d = deps();
    const { startOwnedChecked } = await load();
    await startOwnedChecked(
      { kind: 'branch', agent: 'cortex', cwd: '/r', prompt: 'p', env: {} },
      d,
    );
    expect(d.runWorktree).not.toHaveBeenCalled();
  });

  it('AC3 QA-005: overlord is checked for readiness too, and never makes a worktree', async () => {
    const d = deps({ ready: () => false });
    const { startOwnedChecked } = await load();
    expect(await startOwnedChecked({ kind: 'overlord', code: 'c0ffee1234' }, d)).toBe(
      'unavailable',
    );
    expect(d.runWorktree).not.toHaveBeenCalled();
  });
});
