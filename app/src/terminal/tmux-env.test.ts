/**
 * RED: newSessionArgv gains `env` (AC2) and every owned session keeps its identity (AC6).
 * Assumed: newSessionArgv({ ..., env?: Record<string,string> }) adds `-e NAME=value` pairs before the shell.
 */
import { describe, expect, it } from 'vitest';
import { buildEnv } from './env';
import { newSessionArgv } from './tmux';

const SOCK = '/Users/a/Library/Application Support/Nexus/tmux/default.sock';
const o = {
  socket: SOCK,
  session: 'nx-0123abcd',
  cwd: '/proj',
  command: 'cortex' as const,
  launch: "cortex 'p'",
};
const pairs = (argv: string[]) =>
  argv.flatMap((a, i) => (argv[i - 1] === '-e' && argv[i] !== undefined ? [a] : []));

describe('newSessionArgv env', () => {
  it('AC2: passes NEXUS_PREVIOUS_SESSION and NEXUS_SESSION_TITLE as -e pairs, verbatim, before the shell', () => {
    const argv = newSessionArgv({
      ...o,
      env: { NEXUS_PREVIOUS_SESSION: 'abc-1', NEXUS_SESSION_TITLE: `It's (cont.)` },
    });
    expect(pairs(argv)).toEqual(
      expect.arrayContaining(['NEXUS_PREVIOUS_SESSION=abc-1', `NEXUS_SESSION_TITLE=It's (cont.)`]),
    );
    const shell = argv.indexOf('zsh');
    for (const p of pairs(argv)) expect(argv.indexOf(p)).toBeLessThan(shell);
  });

  it('AC6: a session started with env is still an owned session: NEXUS_OWNED=1 and its own name', () => {
    const argv = newSessionArgv({ ...o, env: { NEXUS_PREVIOUS_SESSION: 'abc-1' } });
    expect(pairs(argv)).toEqual(
      expect.arrayContaining(['NEXUS_OWNED=1', 'NEXUS_SESSION=nx-0123abcd']),
    );
    expect(argv).toEqual(expect.arrayContaining(['-s', 'nx-0123abcd']));
  });

  it('AC6: caller env can never override NEXUS_OWNED or NEXUS_SESSION', () => {
    const argv = newSessionArgv({
      ...o,
      env: { NEXUS_OWNED: '0', NEXUS_SESSION: 'nx-ffffffff' },
    });
    const all = pairs(argv);
    expect(all).not.toContain('NEXUS_OWNED=0');
    expect(all).not.toContain('NEXUS_SESSION=nx-ffffffff');
    expect(all).toContain('NEXUS_OWNED=1');
    expect(all).toContain('NEXUS_SESSION=nx-0123abcd');
  });

  it('AC2: with no env the argv is unchanged (existing + Copilot / + Cortex path)', () => {
    expect(pairs(newSessionArgv(o))).toEqual(['NEXUS_OWNED=1', 'NEXUS_SESSION=nx-0123abcd']);
  });
});

describe('env allowlist carries the launch variables only when approved by name', () => {
  const parent = {
    HOME: '/Users/a',
    NEXUS_PREVIOUS_SESSION: 'abc-1',
    NEXUS_SESSION_TITLE: 'Auth (cont.)',
    NEXUS_LINK_KIND: 'branch',
    NEXUS_ROLE: 'overlord:c0ffee1234',
  };
  it('AC2: NEXUS_PREVIOUS_SESSION and NEXUS_SESSION_TITLE pass through approved names', () => {
    const { env, rejected } = buildEnv(
      parent,
      [{ name: 'NEXUS_PREVIOUS_SESSION' }, { name: 'NEXUS_SESSION_TITLE' }],
      'nx-0123abcd',
    );
    expect(env.NEXUS_PREVIOUS_SESSION).toBe('abc-1');
    expect(env.NEXUS_SESSION_TITLE).toBe('Auth (cont.)');
    expect(rejected).toEqual([]);
  });

  it('AC2: unapproved, the same variables inherited from the parent are dropped', () => {
    const { env } = buildEnv(parent, [], 'nx-0123abcd');
    for (const name of [
      'NEXUS_PREVIOUS_SESSION',
      'NEXUS_SESSION_TITLE',
      'NEXUS_LINK_KIND',
      'NEXUS_ROLE',
    ])
      expect(name in env).toBe(false);
  });

  it('AC3: NEXUS_ROLE and NEXUS_LINK_KIND are accepted by name too (not credential-like, not reserved)', () => {
    const { env, rejected } = buildEnv(
      parent,
      [{ name: 'NEXUS_ROLE' }, { name: 'NEXUS_LINK_KIND' }],
      'nx-0123abcd',
    );
    expect(env.NEXUS_ROLE).toBe('overlord:c0ffee1234');
    expect(env.NEXUS_LINK_KIND).toBe('branch');
    expect(rejected).toEqual([]);
  });
});
