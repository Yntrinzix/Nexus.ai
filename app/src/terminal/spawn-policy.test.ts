import { describe, expect, it } from 'vitest';
import { isAgentCommand, resolveSpawn, resolveStarter, type SpawnFs } from './spawn-policy';

const fsOf = (map: Record<string, { real: string; dir: boolean }>): SpawnFs => ({
  realpathSync: (p) => {
    const e = map[p];
    if (!e) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return e.real;
  },
  statSync: (p) => ({ isDirectory: () => map[p]?.dir ?? false }),
});

describe('AC-T2 command allowlist', () => {
  it('AC-T2.1 accepts cortex and copilot only', () => {
    expect(isAgentCommand('cortex')).toBe(true);
    expect(isAgentCommand('copilot')).toBe(true);
  });
  it.each([
    '; rm -rf /',
    '$(x)',
    'cortex; ls',
    '/usr/bin/cortex',
    './cortex',
    '',
    'Cortex',
    'COPILOT',
    ' cortex',
    'cortex\n',
    'zsh',
  ])('AC-T2.2 rejects %j', (c) => {
    expect(isAgentCommand(c)).toBe(false);
  });
  it('AC-T2.3 rejects non-strings', () => {
    for (const v of [null, undefined, 1, {}, ['cortex']]) expect(isAgentCommand(v)).toBe(false);
  });
});

describe('AC-T2 folder policy', () => {
  const fs = fsOf({
    '/Users/a/repo': { real: '/Users/a/repo', dir: true },
    '/Users/a/link': { real: '/Users/a/real-target', dir: true },
    '/Users/a/real-target': { real: '/Users/a/real-target', dir: true },
    '/Users/a/file.txt': { real: '/Users/a/file.txt', dir: false },
  });
  it('AC-T2.4 returns the realpath-resolved cwd for an absolute directory', () => {
    expect(resolveSpawn('cortex', '/Users/a/repo', fs)).toEqual({
      ok: true,
      command: 'cortex',
      cwd: '/Users/a/repo',
    });
    expect(resolveSpawn('copilot', '/Users/a/link', fs)).toMatchObject({
      ok: true,
      cwd: '/Users/a/real-target',
    });
  });
  it('AC-T2.5 rejects relative, nonexistent, file and non-string folders', () => {
    for (const f of [
      'repo',
      './repo',
      '../x',
      '',
      '/Users/a/missing',
      '/Users/a/file.txt',
      null,
      5,
    ])
      expect(resolveSpawn('cortex', f, fs).ok).toBe(false);
  });
  it('AC-T2.6 rejects a bad command even with a good folder', () => {
    expect(resolveSpawn('; rm', '/Users/a/repo', fs).ok).toBe(false);
  });
});

describe('starter sessions (global + Copilot / + Cortex buttons)', () => {
  const fs = fsOf({
    '/Users/a/.copilot': { real: '/Users/a/.copilot', dir: true },
    '/Users/a/.snowflake/cortex': { real: '/Users/a/.snowflake/cortex', dir: true },
  });
  it('starts Copilot in ~/.copilot with --yolo and Cortex in its home with --bypass', () => {
    expect(resolveStarter('copilot', '/Users/a', fs)).toEqual({
      ok: true,
      command: 'copilot',
      cwd: '/Users/a/.copilot',
      launch: 'copilot --yolo',
    });
    expect(resolveStarter('cortex', '/Users/a', fs)).toEqual({
      ok: true,
      command: 'cortex',
      cwd: '/Users/a/.snowflake/cortex',
      launch: 'cortex --bypass',
    });
  });
  it('rejects an unknown agent and a missing home folder', () => {
    expect(resolveStarter('zsh', '/Users/a', fs).ok).toBe(false);
    expect(resolveStarter('copilot', '/Users/b', fs).ok).toBe(false);
  });
});
