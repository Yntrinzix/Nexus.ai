import { describe, expect, it } from 'vitest';
import { buildEnv, SHELL_ARGV } from './env';

const PARENT: Record<string, string> = {
  HOME: '/Users/a',
  USER: 'a',
  SHELL: '/bin/zsh',
  TERM: 'xterm-256color',
  LANG: 'en_NZ.UTF-8',
  PATH: '/usr/bin',
  AWS_ACCESS_KEY_ID: 'x',
  AWS_PROFILE: 'prod',
  AZURE_CLIENT_SECRET: 'x',
  GH_TOKEN: 'ghp_x',
  SSH_AUTH_SOCK: '/tmp/agent',
  TERM_SESSION_ID: 'w0t0p0',
  TERM_PROGRAM: 'Apple_Terminal',
  NEXUS_OWNED: '0',
  NEXUS_SESSION: 'nx-deadbeef',
  NEXUS_DEBUG: '1',
  API_KEY: 'k',
  DB_PASSWORD: 'p',
};
const SESSION = 'nx-0123abcd';

describe('AC-T3 env allowlist', () => {
  it('AC-T3.1 keeps only HOME USER SHELL TERM LANG plus fresh NEXUS vars', () => {
    const { env } = buildEnv(PARENT, [], SESSION);
    expect(Object.keys(env).sort()).toEqual(
      ['HOME', 'LANG', 'NEXUS_OWNED', 'NEXUS_SESSION', 'SHELL', 'TERM', 'USER'].sort(),
    );
    expect(env.HOME).toBe('/Users/a');
  });
  it('AC-T3.2 drops credentials and terminal identity leaks', () => {
    const { env } = buildEnv(PARENT, [], SESSION);
    for (const k of [
      'AWS_ACCESS_KEY_ID',
      'AWS_PROFILE',
      'AZURE_CLIENT_SECRET',
      'GH_TOKEN',
      'SSH_AUTH_SOCK',
      'TERM_SESSION_ID',
      'TERM_PROGRAM',
      'NEXUS_DEBUG',
      'PATH',
    ])
      expect(env).not.toHaveProperty(k);
  });
  it('AC-T3.3 sets NEXUS_OWNED=1 and NEXUS_SESSION fresh, ignoring the parent', () => {
    const { env } = buildEnv(PARENT, [], SESSION);
    expect(env.NEXUS_OWNED).toBe('1');
    expect(env.NEXUS_SESSION).toBe(SESSION);
  });
  it('AC-T3.4 user-approved names pass through; SSH_AUTH_SOCK only when approved', () => {
    const { env, rejected } = buildEnv(PARENT, [{ name: 'SSH_AUTH_SOCK' }], SESSION);
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/agent');
    expect(rejected).toEqual([]);
  });
  it('AC-T3.5 approved names missing from the parent are omitted, not empty', () => {
    const { env } = buildEnv(PARENT, [{ name: 'EDITOR' }], SESSION);
    expect(env).not.toHaveProperty('EDITOR');
  });
  it('AC-T3.6 credential-like approved names need the explicit flag', () => {
    for (const name of [
      'GH_TOKEN',
      'AWS_PROFILE',
      'AZURE_CLIENT_SECRET',
      'API_KEY',
      'DB_PASSWORD',
    ]) {
      const denied = buildEnv(PARENT, [{ name }], SESSION);
      expect(denied.env).not.toHaveProperty(name);
      expect(denied.rejected).toContain(name);
      const ok = buildEnv(PARENT, [{ name, credential: true }], SESSION);
      expect(ok.env[name]).toBe(PARENT[name]);
    }
  });
  it('AC-T3.7 invalid names are rejected', () => {
    const names = ['bad-name', 'lower', '1X', 'A B', '', 'A=B'];
    const parent = { ...PARENT, 'bad-name': 'x', lower: 'x', '1X': 'x', 'A B': 'x' };
    const { env, rejected } = buildEnv(
      parent,
      names.map((name) => ({ name })),
      SESSION,
    );
    // `in` instead of toHaveProperty: vitest 5.1.2 throws on an empty path
    for (const n of names) expect(n in env).toBe(false);
    expect(rejected).toEqual(expect.arrayContaining(names));
  });
  it('AC-T3.8 approved names cannot override NEXUS_OWNED / NEXUS_SESSION', () => {
    const { env } = buildEnv(PARENT, [{ name: 'NEXUS_OWNED' }, { name: 'NEXUS_SESSION' }], SESSION);
    expect(env.NEXUS_OWNED).toBe('1');
    expect(env.NEXUS_SESSION).toBe(SESSION);
  });
  it('AC-T3.9 the session shell is zsh -l -i', () => {
    expect([...SHELL_ARGV]).toEqual(['zsh', '-l', '-i']);
  });
});
