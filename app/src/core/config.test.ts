import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';

const MIN = 60_000;

describe('loadConfig', () => {
  it('AC15: the brief reads ~/.ai unless NEXUS_AI_HOME overrides it', () => {
    expect(loadConfig({ HOME: '/Users/me' }).aiHome).toBe('/Users/me/.ai');
    expect(loadConfig({ HOME: '/Users/me', NEXUS_AI_HOME: '/tmp/ai/ ' }).aiHome).toBe('/tmp/ai');
  });

  // Risk: app with no env watches the wrong dir or reaps by default.
  it('AC35: defaults with no env', () => {
    const c = loadConfig({ HOME: '/Users/me' });
    expect(c.home).toBe('/Users/me/.nexus');
    expect(c.sessionsDir).toBe('/Users/me/.nexus/sessions');
    expect(c.terminal).toBe('terminal-app');
    expect(c.staleMs).toBe(30 * MIN);
    expect(c.reap).toBe(true); // on by default since probe P1 passed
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
  // Risk: reaping silently disabled (dead rows pile up) or impossible to turn off (AC35 + P1)
  it('AC35/P1: NEXUS_REAP="0" → off', () => {
    expect(loadConfig({ HOME: '/h', NEXUS_REAP: '0' }).reap).toBe(false);
  });

  // Risk: user sets NEXUS_REAP=off/false/No and destructive reaping still runs (QA-T7-003)
  it.each(['0', 'false', 'off', 'no', 'OFF', 'False', 'No', ' 0 ', ' off\t'])(
    'AC35/QA-T7-003: NEXUS_REAP=%j → off (case-insensitive, trimmed)',
    (v) => {
      expect(loadConfig({ HOME: '/h', NEXUS_REAP: v }).reap).toBe(false);
    },
  );

  // Risk: an over-broad off-list disables reaping for unset/truthy values (QA-T7-003)
  it.each([undefined, '', '1', 'yes', 'true', ' 1', '01', 'TRUE', 'nope', '00'])(
    'AC35/QA-T7-003: NEXUS_REAP=%j → on (only 0/false/off/no disable)',
    (v) => {
      expect(loadConfig({ HOME: '/h', NEXUS_REAP: v }).reap).toBe(true);
    },
  );
});
