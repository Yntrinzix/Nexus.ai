import { describe, expect, it } from 'vitest';
import {
  briefState,
  isProvider,
  latestBriefDate,
  localDate,
  MISSING_TEXT,
  parseBrief,
  providerOf,
  withProvider,
} from './brief';

const MD = [
  '# Morning brief',
  '',
  '## Nexus',
  '- MCS27-18 review waiting',
  '',
  'Sources: git ✓ · jira ⚠ slow · calendar ✗ timeout',
  '',
  '_Summarised by cortex_ · copilot failed: auth',
].join('\n');

const FACTS = JSON.stringify({
  generated_at: '2026-12-01T07:30:00+13:00',
  sources: [
    { name: 'git', ok: true, reason: '', items: [], ms: 3 },
    { name: 'jira', ok: true, reason: 'slow', items: [], ms: 900 },
    { name: 'calendar', ok: false, reason: 'timeout', items: [], ms: 5000 },
  ],
});

// Local-time constructors so the tests hold in any TZ. 2026-12-01 is a Tuesday.
const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute);

describe('localDate / latestBriefDate', () => {
  it('formats the local calendar date', () => {
    expect(localDate(at(1, 0, 5))).toBe('2026-12-01');
  });

  it("AC15: picks today's brief over earlier ones", () => {
    expect(latestBriefDate(['2026-11-30.md', '2026-12-01.md', 'config.json'], '2026-12-01')).toBe(
      '2026-12-01',
    );
  });

  it('AC15: falls back to the latest earlier brief, ignoring future and junk names', () => {
    const names = ['2026-11-27.md', '2026-11-30.md', '2026-12-02.md', 'x.md', '.2026-11-29.md'];
    expect(latestBriefDate(names, '2026-12-01')).toBe('2026-11-30');
  });

  it('AC19: no briefs at all → null', () => {
    expect(latestBriefDate([], '2026-12-01')).toBeNull();
    expect(latestBriefDate(['2026-12-01.facts.json'], '2026-12-01')).toBeNull();
  });
});

describe('parseBrief', () => {
  it('AC15: generated time from facts, provider from the footer, body without footer', () => {
    const view = parseBrief({ date: '2026-12-01', md: MD, facts: FACTS, mtime: 1 });
    expect(view.generatedAt).toBe(Date.parse('2026-12-01T07:30:00+13:00'));
    expect(view.provider).toBe('cortex');
    expect(view.body).toBe('# Morning brief\n\n## Nexus\n- MCS27-18 review waiting');
  });

  it('AC16: sources come from facts with ok/warn/fail status', () => {
    const view = parseBrief({ date: '2026-12-01', md: MD, facts: FACTS, mtime: 1 });
    expect(view.sources).toEqual([
      { name: 'git', status: 'ok', reason: '' },
      { name: 'jira', status: 'warn', reason: 'slow' },
      { name: 'calendar', status: 'fail', reason: 'timeout' },
    ]);
  });

  it('AC16: without facts, sources come from the Sources line', () => {
    const view = parseBrief({ date: '2026-12-01', md: MD, facts: null, mtime: 42 });
    expect(view.generatedAt).toBe(42);
    expect(view.sources).toEqual([
      { name: 'git', status: 'ok', reason: '' },
      { name: 'jira', status: 'warn', reason: 'slow' },
      { name: 'calendar', status: 'fail', reason: 'timeout' },
    ]);
  });

  it('AC15: the none provider reads as Facts only', () => {
    const md = 'Sources: git ✓\n\n_Facts only (no AI summary)_\n';
    expect(parseBrief({ date: 'd', md, facts: null, mtime: 0 }).provider).toBe('Facts only');
  });

  it('AC19: malformed facts JSON falls back to mtime and the Sources line', () => {
    for (const facts of ['{not json', '[]', '{"generated_at": 5, "sources": "x"}', 'null']) {
      const view = parseBrief({ date: 'd', md: MD, facts, mtime: 7 });
      expect(view.generatedAt).toBe(7);
      expect(view.sources.map((s) => s.status)).toEqual(['ok', 'warn', 'fail']);
    }
  });

  it('AC19: facts entries without a name are skipped', () => {
    const facts = JSON.stringify({ sources: [{ ok: false }, 3, { name: 'git', ok: true }] });
    expect(parseBrief({ date: 'd', md: '', facts, mtime: 0 }).sources).toEqual([
      { name: 'git', status: 'ok', reason: '' },
    ]);
  });

  it('AC19: an empty brief renders as empty, never throws', () => {
    expect(parseBrief({ date: 'd', md: '', facts: '', mtime: 0 })).toEqual({
      date: 'd',
      generatedAt: 0,
      provider: '',
      sources: [],
      body: '',
    });
  });

  it('AC19: an all-✗ brief keeps every failing source', () => {
    const md = 'Sources: git ✗ no repo · jira ✗ auth\n\n_Facts only (no AI summary)_';
    const view = parseBrief({ date: 'd', md, facts: null, mtime: 0 });
    expect(view.sources).toEqual([
      { name: 'git', status: 'fail', reason: 'no repo' },
      { name: 'jira', status: 'fail', reason: 'auth' },
    ]);
    expect(view.body).toBe('');
  });

  it('AC19: a ✗ with no reason reads as failed; Sources: none is no sources', () => {
    expect(parseBrief({ date: 'd', md: 'Sources: git ✗', facts: null, mtime: 0 }).sources).toEqual([
      { name: 'git', status: 'fail', reason: 'failed' },
    ]);
    expect(parseBrief({ date: 'd', md: 'Sources: none', facts: null, mtime: 0 }).sources).toEqual(
      [],
    );
  });
});

describe('briefState', () => {
  const today = parseBrief({ date: '2026-12-01', md: MD, facts: FACTS, mtime: 0 });
  const monday = parseBrief({ date: '2026-11-30', md: MD, facts: FACTS, mtime: 0 });

  it("AC16: shows Brief didn't run on a weekday after 08:45 with no brief today", () => {
    expect(MISSING_TEXT).toBe("Brief didn't run");
    expect(briefState(at(1, 8, 45), monday)).toBe('missing');
    expect(briefState(at(1, 14, 0), null)).toBe('missing');
  });

  it('AC16: 08:44 on a weekday is still stale, not missing', () => {
    expect(briefState(at(1, 8, 44), monday)).toBe('stale');
  });

  it('AC16: weekends never go red', () => {
    expect(briefState(at(5, 10, 0), monday)).toBe('stale');
    expect(briefState(at(6, 10, 0), null)).toBe('stale');
  });

  it("AC15: today's brief is fresh", () => {
    expect(briefState(at(1, 9, 0), today)).toBe('fresh');
  });
});

describe('provider config', () => {
  it.each(['none', 'cortex', 'copilot'])('AC18: %s is a provider', (value) => {
    expect(isProvider(value)).toBe(true);
  });

  it.each(['openai', '', 'Cortex', 1, null, undefined, {}])('AC18: %j is not', (value) => {
    expect(isProvider(value)).toBe(false);
  });

  it('AC18: withProvider keeps every other key', () => {
    const raw = JSON.stringify({ provider: 'cortex', fallback: ['copilot'], ticket_sources: [] });
    expect(JSON.parse(withProvider(raw, 'none') ?? '')).toEqual({
      provider: 'none',
      fallback: ['copilot'],
      ticket_sources: [],
    });
  });

  it('AC18: withProvider starts fresh only when there is no config', () => {
    expect(JSON.parse(withProvider(null, 'copilot') ?? '')).toEqual({ provider: 'copilot' });
  });

  it('AC18: withProvider refuses to rewrite a malformed config, so repo_clients is never lost', () => {
    for (const raw of ['{bad', '[1]', '{"repo_clients": {"a": "B"},}']) {
      expect(withProvider(raw, 'copilot')).toBeNull();
    }
  });

  it("AC16: takes the last Sources line, not one inside the AI's text", () => {
    const md =
      '## Zespri\nSources: fake ✗ from the AI\n\nSources: git ✓\n\n_Summarised by cortex_\n';
    const view = parseBrief({ date: 'd', md, facts: null, mtime: 0 });
    expect(view.sources).toEqual([{ name: 'git', status: 'ok', reason: '' }]);
    expect(view.body).toContain('Sources: fake ✗ from the AI');
  });

  it('AC18: providerOf reads only known values', () => {
    expect(providerOf('{"provider":"copilot"}')).toBe('copilot');
    expect(providerOf('{"provider":"gpt"}')).toBeNull();
    expect(providerOf('{bad')).toBeNull();
    expect(providerOf(null)).toBeNull();
  });
});
