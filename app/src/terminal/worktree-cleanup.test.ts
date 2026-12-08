import { describe, expect, it, vi } from 'vitest';
import {
  type CleanupDeps,
  isNexusWorktreePath,
  listWorktrees,
  OPEN_SESSION_REASON,
  offerCleanup,
  parseList,
  parseVerdict,
  type RemoveDeps,
  removeWorktrees,
  SETTLE_MS,
  type Verdict,
} from './worktree-cleanup';

const ROOT = '/u/Projects/Worktrees';
const WT = `${ROOT}/nexus/nexus/auth-branch-1`;
const OWN = `${ROOT}/zespri-mcs-ui/feat-thing`;
const row = (over: Partial<Verdict> = {}): Verdict => ({
  safe: true,
  path: WT,
  branch: 'nexus/auth-branch-1',
  nexus: true,
  reasons: [],
  ...over,
});
const json = (v: unknown) => JSON.stringify(v);

const setup = (over: Partial<CleanupDeps> = {}) => {
  const deps: CleanupDeps = {
    root: ROOT,
    run: vi.fn(async ([action]: string[]) =>
      action === 'check' ? json(row()) : json(row({ removed: true })),
    ),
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
    [`${ROOT}/nexus/feat-x`, false],
    [`${ROOT}/nexus/nexus`, false],
    [`${ROOT}/../Projects/nexus/nexus/x`, false],
    ['/u/Projects/nexus', false],
    ['', false],
  ])('%s → %s', (cwd, want) => {
    expect(isNexusWorktreePath(cwd, ROOT)).toBe(want);
  });
});

describe('parsing helper output', () => {
  it('reads a verdict', () => {
    expect(parseVerdict(json(row()))).toMatchObject({ safe: true, path: WT, nexus: true });
  });
  it.each(['', 'not json', '{}', '{"safe":"yes","reasons":[]}', 'null'])('rejects %j', (out) => {
    expect(parseVerdict(out)).toBeUndefined();
  });
  // Risk: a missing field defaults to "made by Nexus" and skips the stronger confirm.
  it('nexus is false unless the helper says true', () => {
    expect(parseVerdict(json({ safe: true, path: OWN, reasons: [] }))?.nexus).toBe(false);
    expect(parseVerdict(json({ ...row(), nexus: 'yes' }))?.nexus).toBe(false);
  });
  it('keeps only well-formed list rows', () => {
    expect(parseList(json([row(), { junk: 1 }, null]))).toHaveLength(1);
    expect(parseList('garbage')).toEqual([]);
    expect(parseList(json({ not: 'a list' }))).toEqual([]);
  });
});

describe('offerCleanup (after ✕ closes a tab)', () => {
  it('ignores folders that are not Nexus worktrees without running anything', async () => {
    const deps = setup();
    expect(await offerCleanup('/u/Projects/nexus', deps)).toBe('not-a-worktree');
    expect(deps.run).not.toHaveBeenCalled();
  });

  it('waits for the closed tab to exit before checking', async () => {
    const deps = setup();
    await offerCleanup(WT, deps);
    expect(deps.sleep).toHaveBeenCalledWith(SETTLE_MS);
  });

  it('asks, then removes the folder the check named', async () => {
    const deps = setup();
    expect(await offerCleanup(`${WT}/app`, deps)).toBe('removed');
    expect(deps.run).toHaveBeenNthCalledWith(1, ['check', `${WT}/app`]);
    expect(deps.run).toHaveBeenLastCalledWith(['remove', WT]);
  });

  it('stays silent when unsafe', async () => {
    const deps = setup({ run: vi.fn(async () => json(row({ safe: false, reasons: ['x'] }))) });
    expect(await offerCleanup(WT, deps)).toBe('unsafe');
    expect(deps.ask).not.toHaveBeenCalled();
  });

  // Risk: a Nexus-looking folder on someone's own branch gets the casual one-click offer.
  it('stays silent when the helper says it is not Nexus-made', async () => {
    const deps = setup({ run: vi.fn(async () => json(row({ nexus: false }))) });
    expect(await offerCleanup(WT, deps)).toBe('unsafe');
    expect(deps.ask).not.toHaveBeenCalled();
  });

  it.each([['garbage'], ['']])('treats helper output %j as unsafe', async (out) => {
    const deps = setup({ run: vi.fn(async () => out) });
    expect(await offerCleanup(WT, deps)).toBe('unsafe');
  });

  it('treats a helper that fails to start as unsafe', async () => {
    const deps = setup({ run: vi.fn(async () => Promise.reject(new Error('ENOENT'))) });
    expect(await offerCleanup(WT, deps)).toBe('unsafe');
  });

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
    expect(deps.run).toHaveBeenCalledTimes(1);
  });

  it('reports a refused remove', async () => {
    const run = vi.fn(async ([action]: string[]) =>
      action === 'check' ? json(row()) : json(row({ safe: false, reasons: ['1 uncommitted'] })),
    );
    const deps = setup({ run });
    expect(await offerCleanup(WT, deps)).toBe('failed');
    expect(deps.failed).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ['1 uncommitted'] }),
    );
  });
});

const listed = [
  row({ path: OWN, nexus: false, branch: 'feat/thing' }),
  row({ path: `${WT}-2`, safe: false, reasons: ['has commits that aren\u2019t pushed to origin'] }),
  row(),
];

const removeSetup = (over: Partial<RemoveDeps> = {}) => {
  const deps: RemoveDeps = {
    run: vi.fn(async ([action, ...rest]: string[]) =>
      action === 'list' ? json(listed) : json(row({ path: rest.at(-1) ?? null, removed: true })),
    ),
    liveCwds: () => [],
    confirm: vi.fn(async () => true),
    ...over,
  };
  return deps;
};

describe('listWorktrees', () => {
  it('puts Nexus-made worktrees first, then sorts by path', async () => {
    const rows = await listWorktrees(removeSetup());
    expect(rows.map((v) => v.path)).toEqual([WT, `${WT}-2`, OWN]);
  });

  it('marks a worktree with an open session as unsafe', async () => {
    const rows = await listWorktrees(removeSetup({ liveCwds: () => [`${WT}/app`] }));
    expect(rows[0]).toMatchObject({ path: WT, safe: false, reasons: [OPEN_SESSION_REASON] });
  });

  it('a broken helper lists nothing', async () => {
    expect(await listWorktrees(removeSetup({ run: vi.fn(async () => 'oops') }))).toEqual([]);
  });
});

describe('removeWorktrees (Clean up)', () => {
  it.each([
    [undefined],
    ['not-a-list'],
    [[]],
    [[42]],
    [['relative/path']],
    [Array.from({ length: 51 }, (_, i) => `/x/${i}`)],
  ])('rejects %j without running anything', async (paths) => {
    const deps = removeSetup();
    expect(await removeWorktrees(paths, deps)).toBe('invalid');
    expect(deps.run).not.toHaveBeenCalled();
  });

  it('removes several Nexus worktrees after one confirm', async () => {
    const deps = removeSetup();
    const reply = await removeWorktrees([WT], deps);
    expect(deps.confirm).toHaveBeenCalledWith([expect.objectContaining({ path: WT })], false);
    expect(reply).toEqual([expect.objectContaining({ path: WT, removed: true })]);
    expect(deps.run).toHaveBeenLastCalledWith(['remove', WT]);
  });

  // Risk: the folder changed after the list was drawn; stale ticks must not delete it.
  it('re-judges now and skips rows that became unsafe', async () => {
    const deps = removeSetup();
    const reply = await removeWorktrees([WT, `${WT}-2`], deps);
    expect(deps.confirm).toHaveBeenCalledWith([expect.objectContaining({ path: WT })], false);
    expect(reply).toEqual([
      expect.objectContaining({ path: WT, removed: true }),
      expect.objectContaining({ path: `${WT}-2`, removed: false }),
    ]);
    expect(deps.run).not.toHaveBeenCalledWith(['remove', `${WT}-2`]);
  });

  it('a path that is no longer listed is reported, not removed', async () => {
    const deps = removeSetup();
    expect(await removeWorktrees(['/gone/x'], deps)).toEqual([
      expect.objectContaining({ path: '/gone/x', removed: false, reasons: ['not found'] }),
    ]);
    expect(deps.confirm).not.toHaveBeenCalled();
  });

  // Risk: a hand-made worktree slips through in a batch, behind the light confirm.
  it('a worktree Nexus did not make goes alone, with the stronger confirm and --foreign', async () => {
    const deps = removeSetup();
    expect(await removeWorktrees([OWN, WT], deps)).toBe('invalid');
    expect(deps.confirm).not.toHaveBeenCalled();
    await removeWorktrees([OWN], deps);
    expect(deps.confirm).toHaveBeenCalledWith([expect.objectContaining({ path: OWN })], true);
    expect(deps.run).toHaveBeenLastCalledWith(['remove', '--foreign', OWN]);
  });

  it('cancel removes nothing', async () => {
    const deps = removeSetup({ confirm: vi.fn(async () => false) });
    expect(await removeWorktrees([WT], deps)).toBe('cancelled');
    expect(deps.run).toHaveBeenCalledTimes(1);
  });

  it('a session opened inside since the list blocks removal', async () => {
    const deps = removeSetup({ liveCwds: () => [WT] });
    expect(await removeWorktrees([WT], deps)).toEqual([
      expect.objectContaining({ removed: false, reasons: [OPEN_SESSION_REASON] }),
    ]);
  });
});
