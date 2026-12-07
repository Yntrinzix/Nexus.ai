import { describe, expect, it, vi } from 'vitest';
import {
  type CleanupDeps,
  isNexusWorktreePath,
  offerCleanup,
  parseVerdict,
  SETTLE_MS,
} from './worktree-cleanup';

const ROOT = '/u/Projects/Worktrees';
const WT = `${ROOT}/nexus/nexus/auth-branch-1`;
const safe = JSON.stringify({ safe: true, path: WT, branch: 'nexus/auth-branch-1', reasons: [] });
const unsafe = JSON.stringify({
  safe: false,
  path: WT,
  branch: 'nexus/x',
  reasons: ['1 uncommitted'],
});
const removed = JSON.stringify({
  safe: true,
  path: WT,
  branch: 'nexus/x',
  reasons: [],
  removed: true,
});

const setup = (over: Partial<CleanupDeps> = {}) => {
  const deps: CleanupDeps = {
    root: ROOT,
    run: vi.fn(async (action: 'check' | 'remove') => (action === 'check' ? safe : removed)),
    liveCwds: () => [],
    ask: vi.fn(async () => 'delete' as const),
    failed: vi.fn(async () => {}),
    sleep: vi.fn(async () => {}),
    ...over,
  };
  return deps;
};

describe('isNexusWorktreePath', () => {
  it.each([
    [WT, true],
    [`${WT}/app/src`, true],
    [`${ROOT}/nexus/feat-x`, false], // hand-made worktree, not under nexus/
    [`${ROOT}/nexus/nexus`, false],
    [`${ROOT}/../Projects/nexus/nexus/x`, false],
    ['/u/Projects/nexus', false],
    ['', false],
  ])('%s → %s', (cwd, want) => {
    expect(isNexusWorktreePath(cwd, ROOT)).toBe(want);
  });
});

describe('parseVerdict', () => {
  it('reads the helper output', () => {
    expect(parseVerdict(safe)).toMatchObject({ safe: true, path: WT, reasons: [] });
  });
  it.each(['', 'not json', '{}', '{"safe":"yes","reasons":[]}', 'null'])('rejects %j', (out) => {
    expect(parseVerdict(out)).toBeUndefined();
  });
});

describe('offerCleanup', () => {
  // Risk: Archangel's own checkout (or any non-branch folder) gets an offer at all.
  it('ignores folders that are not Nexus worktrees without running anything', async () => {
    const deps = setup();
    expect(await offerCleanup('/u/Projects/nexus', deps)).toBe('not-a-worktree');
    expect(deps.run).not.toHaveBeenCalled();
    expect(deps.ask).not.toHaveBeenCalled();
  });

  it('waits for the closed tab to exit before checking', async () => {
    const deps = setup();
    await offerCleanup(WT, deps);
    expect(deps.sleep).toHaveBeenCalledWith(SETTLE_MS);
  });

  it('asks, then removes the folder the check named', async () => {
    const deps = setup();
    expect(await offerCleanup(`${WT}/app`, deps)).toBe('removed');
    expect(deps.ask).toHaveBeenCalledWith(expect.objectContaining({ path: WT }));
    expect(deps.run).toHaveBeenLastCalledWith('remove', WT);
  });

  // Risk: nagging on every close of a branch that still has work in it.
  it('stays silent when unsafe', async () => {
    const deps = setup({ run: vi.fn(async () => unsafe) });
    expect(await offerCleanup(WT, deps)).toBe('unsafe');
    expect(deps.ask).not.toHaveBeenCalled();
  });

  it.each([['garbage'], ['']])('treats helper output %j as unsafe', async (out) => {
    const deps = setup({ run: vi.fn(async () => out) });
    expect(await offerCleanup(WT, deps)).toBe('unsafe');
    expect(deps.ask).not.toHaveBeenCalled();
  });

  it('treats a helper that fails to start as unsafe', async () => {
    const deps = setup({ run: vi.fn(async () => Promise.reject(new Error('ENOENT'))) });
    expect(await offerCleanup(WT, deps)).toBe('unsafe');
  });

  // Risk: a second session (e.g. a sibling tab) still works inside the folder.
  it('does not offer while another live session is inside', async () => {
    const deps = setup({ liveCwds: () => ['/elsewhere', `${WT}/app`] });
    expect(await offerCleanup(WT, deps)).toBe('in-use');
    expect(deps.ask).not.toHaveBeenCalled();
  });

  it('a sibling worktree with a longer name does not count as inside', async () => {
    const deps = setup({ liveCwds: () => [`${WT}-2`] });
    expect(await offerCleanup(WT, deps)).toBe('removed');
  });

  it('Keep removes nothing', async () => {
    const deps = setup({ ask: vi.fn(async () => 'keep' as const) });
    expect(await offerCleanup(WT, deps)).toBe('kept');
    expect(deps.run).not.toHaveBeenCalledWith('remove', expect.anything());
  });

  // Risk: the state changed between ask and delete; remove refused and Archangel must hear why.
  it('reports a refused remove', async () => {
    const run = vi.fn(async (action: 'check' | 'remove') => (action === 'check' ? safe : unsafe));
    const deps = setup({ run });
    expect(await offerCleanup(WT, deps)).toBe('failed');
    expect(deps.failed).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ['1 uncommitted'] }),
    );
  });
});
