import { describe, expect, it, vi } from 'vitest';
import { branchPrompt, continuePrompt, worktreeSlug } from './commands';
import { type ForkDeps, handleForkRequest } from './fork-requests';
import type { OwnedLaunchRequest } from './owned-launch';

const PARENT = 'c1a0f77c-3d41-420e-8dfa-ee39197d8efc';
const AT = '2026-12-16T01:02:03.004Z';
const DIR = '/Users/me/.nexus/requests';
const FILE = `${DIR}/req-00000001.json`;

const body = (extra: Record<string, unknown> = {}) => ({
  v: 1,
  id: 'req-00000001',
  kind: 'branch',
  agent: 'copilot',
  parent: PARENT,
  number: 2,
  worktree: true,
  cwd: '/work/repo',
  ...extra,
});

const make = (raw: unknown, over: Partial<ForkDeps> = {}) => {
  const started: OwnedLaunchRequest[] = [];
  const results: Array<[string, unknown]> = [];
  const deps: ForkDeps = {
    uid: 501,
    now: () => 1_000_000,
    at: () => AT,
    dir: DIR,
    lstat: () => ({ isFile: true, isSymlink: false, uid: 501, mode: 0o600, mtimeMs: 999_000 }),
    read: () => (typeof raw === 'string' ? raw : JSON.stringify(raw)),
    claim: () => true,
    remove: vi.fn(),
    writeResult: (id, result) => results.push([id, result]),
    record: () => ({ sessionId: PARENT, agent: 'copilot', cwd: '/work/repo', title: 'Fix bug' }),
    isDir: () => true,
    startOwnedWith: async (req) => {
      started.push(req);
      return 'opened';
    },
    handled: new Set<string>(),
    log: vi.fn(),
    ...over,
  };
  return { deps, started, results };
};

describe('handleForkRequest', () => {
  it('AC1: a valid branch request starts one owned launch and reports opened', async () => {
    const { deps, started, results } = make(body());
    expect(await handleForkRequest(FILE, deps)).toBe('opened');
    expect(started).toHaveLength(1);
    expect(results).toEqual([['req-00000001', { status: 'opened' }]]);
  });

  it('AC9/AC10: the launch uses the card buttons prompt, name, env and worktree slug', async () => {
    const { deps, started } = make(body());
    await handleForkRequest(FILE, deps);
    expect(started[0]).toEqual({
      kind: 'branch',
      agent: 'copilot',
      cwd: '/work/repo',
      prompt: branchPrompt('copilot', PARENT, 'Fix bug', AT),
      env: {
        NEXUS_PREVIOUS_SESSION: PARENT,
        NEXUS_LINK_KIND: 'branch',
        NEXUS_SESSION_TITLE: 'Fix bug (branch 2)',
      },
      worktreeSlug: worktreeSlug('Fix bug (branch 2)', PARENT),
    });
  });

  it('AC8: worktree false starts in the folder with no worktree slug', async () => {
    const { deps, started } = make(body({ worktree: false, cwd: '/work/other' }));
    await handleForkRequest(FILE, deps);
    expect(started[0]).toMatchObject({ cwd: '/work/other' });
    expect(started[0]).not.toHaveProperty('worktreeSlug');
  });

  it('AC3: a handover request starts a continue launch in the parent folder', async () => {
    const { deps, started } = make(body({ kind: 'handover', number: undefined, worktree: false }));
    expect(await handleForkRequest(FILE, deps)).toBe('opened');
    expect(started[0]).toEqual({
      kind: 'continue',
      agent: 'copilot',
      cwd: '/work/repo',
      prompt: continuePrompt('copilot', PARENT, 'Fix bug'),
      env: { NEXUS_PREVIOUS_SESSION: PARENT, NEXUS_SESSION_TITLE: 'Fix bug (cont.)' },
    });
  });

  it('AC4: a parent the app does not know is unavailable so the script falls back', async () => {
    const { deps, started, results } = make(body(), { record: () => undefined });
    expect(await handleForkRequest(FILE, deps)).toBe('unavailable');
    expect(started).toHaveLength(0);
    expect(results[0]?.[1]).toEqual({ status: 'unavailable' });
  });

  it('AC4: tmux unavailable is passed through', async () => {
    const { deps, results } = make(body(), { startOwnedWith: async () => 'unavailable' });
    expect(await handleForkRequest(FILE, deps)).toBe('unavailable');
    expect(results[0]?.[1]).toEqual({ status: 'unavailable' });
  });

  it('AC11: a failed start is an error, not unavailable', async () => {
    const { deps, results } = make(body(), { startOwnedWith: async () => 'error' });
    expect(await handleForkRequest(FILE, deps)).toBe('error');
    expect(results[0]?.[1]).toEqual({ status: 'error' });
  });

  it('AC5: the agent must match the app record of the parent', async () => {
    const { deps, started } = make(body({ agent: 'cortex' }));
    expect(await handleForkRequest(FILE, deps)).toBe('refused');
    expect(started).toHaveLength(0);
  });

  it.each([
    ['unknown key', { prompt: 'rm -rf /' }],
    ['env smuggled in', { env: { NEXUS_LAUNCH: 'a'.repeat(16) } }],
    ['wrong version', { v: 2 }],
    ['bad kind', { kind: 'overlord' }],
    ['bad agent', { agent: 'bash' }],
    ['dot parent', { parent: '..' }],
    ['leading-dot parent', { parent: '.hidden' }],
    ['parent with slash', { parent: 'a/b' }],
    ['bad request id', { id: '../etc' }],
    ['zero number', { number: 0 }],
    ['float number', { number: 1.5 }],
    ['string number', { number: '2' }],
    ['huge number', { number: 10000 }],
    ['non boolean worktree', { worktree: 'yes' }],
    ['relative cwd', { cwd: 'repo' }],
    ['control char in cwd', { cwd: '/work/re\npo' }],
  ])('AC5: refuses %s and starts nothing', async (_name, extra) => {
    const { deps, started } = make(body(extra));
    expect(await handleForkRequest(FILE, deps)).toBe('refused');
    expect(started).toHaveLength(0);
  });

  it('AC5: refuses a branch without a number and a non-JSON file', async () => {
    const a = make(body({ number: undefined }));
    expect(await handleForkRequest(FILE, a.deps)).toBe('refused');
    const b = make('not json');
    expect(await handleForkRequest(FILE, b.deps)).toBe('refused');
  });

  it('AC5: the file name must match the id inside it', async () => {
    const { deps, started } = make(body({ id: 'req-00000002' }));
    expect(await handleForkRequest(FILE, deps)).toBe('refused');
    expect(started).toHaveLength(0);
  });

  it('AC5: a cwd that is not an existing folder is refused', async () => {
    const { deps, started } = make(body(), { isDir: () => false });
    expect(await handleForkRequest(FILE, deps)).toBe('refused');
    expect(started).toHaveLength(0);
  });

  it.each([
    ['a symlink', { isFile: false, isSymlink: true, uid: 501, mode: 0o600, mtimeMs: 999_000 }],
    [
      'not a regular file',
      { isFile: false, isSymlink: false, uid: 501, mode: 0o600, mtimeMs: 999_000 },
    ],
    [
      'owned by another user',
      { isFile: true, isSymlink: false, uid: 0, mode: 0o600, mtimeMs: 999_000 },
    ],
    ['group readable', { isFile: true, isSymlink: false, uid: 501, mode: 0o640, mtimeMs: 999_000 }],
    ['world writable', { isFile: true, isSymlink: false, uid: 501, mode: 0o666, mtimeMs: 999_000 }],
  ])('AC6: %s is deleted, logged and never read', async (_name, info) => {
    const read = vi.fn(() => JSON.stringify(body()));
    const { deps, started } = make(body(), { lstat: () => info, read });
    expect(await handleForkRequest(FILE, deps)).toBe('refused');
    expect(deps.remove).toHaveBeenCalledWith(FILE);
    expect(deps.log).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(started).toHaveLength(0);
  });

  it('AC6: a vanished file is ignored quietly', async () => {
    const { deps, started } = make(body(), { lstat: () => null });
    expect(await handleForkRequest(FILE, deps)).toBe('ignored');
    expect(started).toHaveLength(0);
  });

  it('AC7: a replayed id is ignored', async () => {
    const { deps, started } = make(body());
    await handleForkRequest(FILE, deps);
    expect(await handleForkRequest(FILE, deps)).toBe('ignored');
    expect(started).toHaveLength(1);
  });

  it('AC7: a request that loses the claim race is ignored', async () => {
    const { deps, started } = make(body(), { claim: () => false });
    expect(await handleForkRequest(FILE, deps)).toBe('ignored');
    expect(started).toHaveLength(0);
  });

  it('AC7: a request older than 60 seconds is discarded without starting', async () => {
    const { deps, started } = make(body(), {
      lstat: () => ({ isFile: true, isSymlink: false, uid: 501, mode: 0o600, mtimeMs: 900_000 }),
    });
    expect(await handleForkRequest(FILE, deps)).toBe('refused');
    expect(deps.remove).toHaveBeenCalledWith(FILE);
    expect(started).toHaveLength(0);
  });

  it('AC7: only .json files directly in the requests folder are handled', async () => {
    for (const path of [
      `${DIR}/req-00000001.result`,
      `${DIR}/sub/req-00000001.json`,
      `${DIR}/.app`,
    ]) {
      const { deps, started } = make(body());
      expect(await handleForkRequest(path, deps)).toBe('ignored');
      expect(started).toHaveLength(0);
    }
  });

  it('AC11: a throwing start is reported as error and the request is still answered', async () => {
    const { deps, results } = make(body(), {
      startOwnedWith: async () => {
        throw new Error('boom');
      },
    });
    expect(await handleForkRequest(FILE, deps)).toBe('error');
    expect(results[0]?.[1]).toEqual({ status: 'error' });
  });

  it('AC3: a handover honours the folder in the request (--cwd), as the Terminal path does', async () => {
    const { deps, started } = make(
      body({ kind: 'handover', number: undefined, worktree: false, cwd: '/work/other' }),
    );
    await handleForkRequest(FILE, deps);
    expect(started[0]).toMatchObject({ kind: 'continue', cwd: '/work/other' });
  });

  it.each([
    ['untrusted', { isFile: true, isSymlink: false, uid: 501, mode: 0o644, mtimeMs: 999_000 }],
    ['stale', { isFile: true, isSymlink: false, uid: 501, mode: 0o600, mtimeMs: 900_000 }],
  ])(
    'AC4: a %s request is answered refused at once so the script falls back without waiting',
    async (_n, info) => {
      const { deps, results } = make(body(), { lstat: () => info });
      await handleForkRequest(FILE, deps);
      expect(results).toEqual([['req-00000001', { status: 'refused' }]]);
    },
  );
});
