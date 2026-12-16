/**
 * RED: pure resolver for the structured owned-launch request (AC2, AC3, AC5).
 * Assumed API in ./owned-launch:
 *   resolveOwnedLaunch(req, fs: SpawnFs, opts: { home: string; overlordPrompt?: string })
 *     -> { ok: true; command: 'cortex'|'copilot'; cwd: string; launch: string; env: Record<string,string> }
 *      | { ok: false; reason: string }
 *   LAUNCH_ENV_NAMES: readonly string[]   (the only env names a launch may set)
 */
import { describe, expect, it } from 'vitest';
import { LAUNCH_ENV_NAMES, resolveOwnedLaunch } from './owned-launch';
import type { SpawnFs } from './spawn-policy';

const fsOf = (dirs: string[]): SpawnFs => ({
  realpathSync: (p) => {
    if (!dirs.includes(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return p;
  },
  statSync: () => ({ isDirectory: () => true }),
});
const FS = fsOf(['/proj', '/Users/a']);
const OPTS = { home: '/Users/a', overlordPrompt: "review 'the' board" };
const ID = '125ef8fc-afd7-487f-8a01-d9c8e09ab86c';

// biome-ignore lint/suspicious/noExplicitAny: request shape is the contract under test
const resolve = (req: any, fs: SpawnFs = FS) => resolveOwnedLaunch(req, fs, OPTS);
const cont = (over: Record<string, unknown> = {}, env: Record<string, string> = {}) => ({
  kind: 'continue',
  agent: 'cortex',
  cwd: '/proj',
  prompt: 'Continuing from Cortex session',
  env: { NEXUS_PREVIOUS_SESSION: ID, NEXUS_SESSION_TITLE: 'Auth (cont.)', ...env },
  ...over,
});

describe('resolveOwnedLaunch: continue and branch', () => {
  it('AC2: carries the parent link and title in env and launches the agent with the prompt as one quoted argument', () => {
    const r = resolve(cont({ prompt: 'it\'s a "prompt" $(x)' }));
    expect(r).toMatchObject({ ok: true, command: 'cortex', cwd: '/proj' });
    if (!r.ok) return;
    expect(r.env).toEqual({ NEXUS_PREVIOUS_SESSION: ID, NEXUS_SESSION_TITLE: 'Auth (cont.)' });
    expect(r.launch).toBe(`cortex 'it'\\''s a "prompt" $(x)'`);
  });

  it('AC2: copilot starts with -i <prompt>', () => {
    const r = resolve(cont({ agent: 'copilot', prompt: 'p' }));
    expect(r.ok && r.launch).toBe("copilot -i 'p'");
  });

  it('AC1: a branch may also carry NEXUS_LINK_KIND=branch', () => {
    const r = resolve(cont({ kind: 'branch' }, { NEXUS_LINK_KIND: 'branch' }));
    expect(r.ok && r.env.NEXUS_LINK_KIND).toBe('branch');
  });

  it('AC5: never carries a permission-skipping flag', () => {
    for (const agent of ['cortex', 'copilot']) {
      const r = resolve(cont({ agent }));
      expect(r.ok && r.launch).not.toMatch(/--yolo|--bypass|allow-all/);
    }
  });

  it.each(['zsh', 'bash', 'Cortex', 'cortex; ls', '', null, 5])(
    'AC5: refuses agent %j',
    (agent) => {
      expect(resolve(cont({ agent })).ok).toBe(false);
    },
  );

  it.each(['/missing', 'relative', '', null, 7])('AC5: refuses a folder that is %j', (cwd) => {
    expect(resolve(cont({ cwd })).ok).toBe(false);
  });

  it.each(['../x', '.hidden', 'a b', 'a;rm -rf /', "a'b", '$(x)', '', 'x'.repeat(129), 'é'])(
    'AC5: refuses NEXUS_PREVIOUS_SESSION %j',
    (id) => {
      expect(resolve(cont({}, { NEXUS_PREVIOUS_SESSION: id })).ok).toBe(false);
    },
  );

  it.each([
    'LD_PRELOAD',
    'PATH',
    'DYLD_INSERT_LIBRARIES',
    'NEXUS_OWNED',
    'NEXUS_SESSION',
    'GH_TOKEN',
    'ZDOTDIR',
  ])('AC5: refuses env name %s that is not on the launch allowlist', (name) => {
    expect(resolve(cont({}, { [name]: 'x' })).ok).toBe(false);
  });

  it('AC5: refuses NEXUS_LINK_KIND other than branch', () => {
    expect(resolve(cont({ kind: 'branch' }, { NEXUS_LINK_KIND: 'evil' })).ok).toBe(false);
  });

  it('AC5: a title with control characters (NUL, newline) never reaches tmux -e verbatim', () => {
    for (const title of ['a\0b', 'a\nb', 'a\u001b[31mb']) {
      const r = resolve(cont({}, { NEXUS_SESSION_TITLE: title }));
      expect(
        r.ok === false || ![...(r.env.NEXUS_SESSION_TITLE ?? '')].some((c) => c.charCodeAt(0) < 32),
      ).toBe(true);
    }
  });

  it('AC5: the allowlist is exactly the four launch names', () => {
    expect([...LAUNCH_ENV_NAMES].sort()).toEqual([
      'NEXUS_LINK_KIND',
      'NEXUS_PREVIOUS_SESSION',
      'NEXUS_ROLE',
      'NEXUS_SESSION_TITLE',
    ]);
  });

  it('AC5: unknown request kinds and extra free-form fields are refused', () => {
    expect(resolve(cont({ kind: 'shell' })).ok).toBe(false);
    expect(resolve(cont({ command: 'rm -rf ~' })).ok).toBe(false);
    expect(resolve(cont({ launch: 'rm -rf ~' })).ok).toBe(false);
  });
});

describe('resolveOwnedLaunch: overlord', () => {
  it('AC3: runs the overlord launcher in the home folder with the one-time role code in env', () => {
    const r = resolve({ kind: 'overlord', code: 'c0ffee1234' });
    expect(r).toMatchObject({ ok: true, cwd: '/Users/a' });
    if (!r.ok) return;
    expect(r.env).toEqual({ NEXUS_ROLE: 'overlord:c0ffee1234' });
    expect(r.launch).toBe("~/.ai/harness/bin/overlord -- 'review '\\''the'\\'' board'");
  });

  it.each(['', 'short', 'XYZ'.repeat(5), 'c0ffee1234; ls', 'c0ffee123$', null, 5])(
    'AC5: refuses launch code %j',
    (code) => {
      expect(resolve({ kind: 'overlord', code }).ok).toBe(false);
    },
  );

  it('AC5: refuses when the home folder is not accessible', () => {
    expect(resolve({ kind: 'overlord', code: 'c0ffee1234' }, fsOf([])).ok).toBe(false);
  });
});
