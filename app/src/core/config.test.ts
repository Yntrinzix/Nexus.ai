import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';

const MIN = 60_000;

describe('loadConfig', () => {
  // Risk: app with no env watches the wrong dir or reaps by default.
  it('AC35: defaults with no env', () => {
    const c = loadConfig({ HOME: '/Users/me' });
    expect(c.home).toBe('/Users/me/.nexus');
    expect(c.sessionsDir).toBe('/Users/me/.nexus/sessions');
    expect(c.terminal).toBe('terminal-app');
    expect(c.staleMs).toBe(30 * MIN);
    expect(c.reap).toBe(false);
    expect(c.warnings).toEqual([]);
  });

  // Risk: a user override is silently ignored, so hooks and app disagree on the dir.
  it('AC35: all four env vars honoured', () => {
    const c = loadConfig({
      HOME: '/Users/me',
      NEXUS_HOME: '/custom/nx',
      NEXUS_TERMINAL: 'terminal-app',
      NEXUS_STALE_MIN: '5',
      NEXUS_REAP: '1',
    });
    expect(c.sessionsDir).toBe('/custom/nx/sessions');
    expect(c.terminal).toBe('terminal-app');
    expect(c.staleMs).toBe(5 * MIN);
    expect(c.reap).toBe(true);
  });

  // Risk: a bad stale value makes everything stale instantly (0/negative) or never (NaN).
  it.each(['abc', '0', '-5', '', '  ', 'NaN', 'Infinity'])(
    'AC35: NEXUS_STALE_MIN=%j falls back to 30 min',
    (v) => {
      expect(loadConfig({ HOME: '/h', NEXUS_STALE_MIN: v }).staleMs).toBe(30 * MIN);
    },
  );

  // Risk: an unsupported terminal crashes focus instead of degrading with a visible warning.
  it('AC35: unknown terminal → terminal-app + warning', () => {
    const c = loadConfig({ HOME: '/h', NEXUS_TERMINAL: 'iterm' });
    expect(c.terminal).toBe('terminal-app');
    expect(c.warnings).toHaveLength(1);
    expect(c.warnings[0]).toContain('iterm');
  });

  // Risk: a loose truthy check enables destructive reaping the user never opted into.
  it.each(['yes', 'true', '0', '', ' 1', '01', 'TRUE'])('AC35: NEXUS_REAP=%j → off', (v) => {
    expect(loadConfig({ HOME: '/h', NEXUS_REAP: v }).reap).toBe(false);
  });
});
