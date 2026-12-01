import { describe, expect, it } from 'vitest';
import {
  applyDeferrals,
  type BriefItem,
  type BriefSections,
  briefState,
  isDeferId,
  isDeferMode,
  isDeferred,
  isOpenableUrl,
  isProvider,
  isSig,
  latestBriefDate,
  localDate,
  MISSING_TEXT,
  parseBrief,
  parseSections,
  providerOf,
  withDeferral,
  withoutDeferral,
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
      sections: null,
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

const item = (over: Partial<BriefItem> = {}): BriefItem => ({
  id: 'pr:nexus#12',
  sig: 'abc123def456',
  client: 'Nexus',
  ticket: 'MCS27-18',
  text: 'nexus PR #12 · waiting on your review',
  url: 'https://github.com/acme/nexus/pull/12',
  age: 2,
  section: 'needs',
  ...over,
});

const sectionsOf = (over: Partial<BriefSections> = {}): BriefSections => ({
  needs: [item()],
  worth: [],
  inflight: [
    item({ id: 'ticket:MCS27-3', sig: '212d64de42e7', text: 'MCS27-3 · in-review', url: '' }),
  ],
  more: 0,
  deferred: [],
  ...over,
});

const TODAY = new Date(2026, 11, 1, 9, 0);

describe('parseSections', () => {
  it('AC62: reads needs, inflight, more and deferred from brief.json', () => {
    const raw = JSON.stringify({
      ...sectionsOf({ more: 3, deferred: [item({ id: 'repo:old' })] }),
      date: '2026-12-01',
      generated_at: '2026-12-01T07:00:00',
      provider: 'none',
    });
    expect(parseSections(raw)).toEqual(
      sectionsOf({ more: 3, deferred: [item({ id: 'repo:old' })] }),
    );
  });

  it.each([null, '', '{not json', '[]', '"text"', 'null'])(
    'AC62: malformed brief.json %j → null, never throws',
    (raw) => {
      expect(parseSections(raw)).toBeNull();
    },
  );

  it('AC62: drops items without a string id/text and fills missing fields', () => {
    const raw = JSON.stringify({
      needs: [{ id: 1, text: 'x' }, { id: 'pr:a#1' }, 'junk', null, { id: 'pr:a#2', text: 'ok' }],
      inflight: 'nope',
      more: 'many',
    });
    expect(parseSections(raw)).toEqual({
      needs: [
        {
          id: 'pr:a#2',
          sig: '',
          client: '',
          ticket: '',
          text: 'ok',
          url: '',
          age: 0,
          section: 'needs',
        },
      ],
      inflight: [],
      worth: [],
      more: 0,
      deferred: [],
    });
  });
});

describe('isDeferred (mirrors view.is_deferred)', () => {
  it('AC61: forever hides', () => {
    expect(isDeferred(item(), { mode: 'forever' }, TODAY)).toBe(true);
  });

  it('AC61: week hides while until is after today, and shows again once expired', () => {
    expect(isDeferred(item(), { mode: 'week', until: '2026-12-02' }, TODAY)).toBe(true);
    expect(isDeferred(item(), { mode: 'week', until: '2026-12-01' }, TODAY)).toBe(false);
    expect(isDeferred(item(), { mode: 'week', until: '2026-11-20' }, TODAY)).toBe(false);
  });

  it('AC61: change hides while the sig is unchanged, shows when it differs', () => {
    expect(isDeferred(item(), { mode: 'change', sig: 'abc123def456' }, TODAY)).toBe(true);
    expect(isDeferred(item(), { mode: 'change', sig: 'ffffff000000' }, TODAY)).toBe(false);
    expect(isDeferred(item(), { mode: 'change' }, TODAY)).toBe(false);
  });

  it.each([
    null,
    'forever',
    [],
    {},
    { mode: 'snooze' },
    { mode: 'week' },
    { mode: 'week', until: 'soon' },
    { mode: 'week', until: '2026-13-40' },
    { mode: 'week', until: 20261208 },
  ])('AC61: malformed entry %j hides nothing', (entry) => {
    expect(isDeferred(item(), entry, TODAY)).toBe(false);
  });
});

describe('applyDeferrals', () => {
  it('AC63: moves hidden items from needs/inflight into deferred', () => {
    const deferred = JSON.stringify({
      'pr:nexus#12': { mode: 'forever' },
      'ticket:MCS27-3': { mode: 'change', sig: '212d64de42e7' },
    });
    const view = applyDeferrals(sectionsOf(), deferred, TODAY);
    expect(view.needs).toEqual([]);
    expect(view.inflight).toEqual([]);
    expect(view.deferred.map((i) => i.id)).toEqual(['pr:nexus#12', 'ticket:MCS27-3']);
  });

  it('AC63: an undeferred item goes back to the section it came from, in age order', () => {
    const oldNeed = item({ id: 'repo:old', text: 'old repo', age: 9, section: 'needs' });
    const pr = item({ id: 'pr:nexus#4', text: 'awaiting review', age: 1, section: 'inflight' });
    const view = applyDeferrals(sectionsOf({ deferred: [oldNeed, pr] }), '{}', TODAY);
    expect(view.needs.map((i) => i.id)).toEqual(['repo:old', 'pr:nexus#12']);
    expect(view.inflight.map((i) => i.id)).toContain('pr:nexus#4');
    expect(view.deferred).toEqual([]);
  });

  it('AC62: parseSections keeps the section, defaulting to needs', () => {
    const raw = JSON.stringify({
      needs: [],
      inflight: [],
      deferred: [
        { id: 'pr:a#1', text: 'x', section: 'inflight' },
        { id: 'pr:a#2', text: 'y', section: 'bogus' },
      ],
    });
    expect(parseSections(raw)?.deferred.map((i) => i.section)).toEqual(['inflight', 'needs']);
  });

  it('AC61: an expired week or changed sig keeps the item visible', () => {
    const deferred = JSON.stringify({
      'pr:nexus#12': { mode: 'week', until: '2026-11-30' },
      'ticket:MCS27-3': { mode: 'change', sig: '000000aaaaaa' },
    });
    expect(applyDeferrals(sectionsOf(), deferred, TODAY)).toEqual(sectionsOf());
  });

  it.each([null, '{bad', '[]', '"x"', '42'])(
    'AC61: a missing or malformed deferred.json %j hides nothing',
    (raw) => {
      const run = sectionsOf({ deferred: [item({ id: 'repo:old' })] });
      const view = applyDeferrals(run, raw, TODAY);
      expect(view.needs.map((i) => i.id)).toEqual(['pr:nexus#12', 'repo:old']);
      expect(view.deferred).toEqual([]);
    },
  );
});

describe('withDeferral / withoutDeferral', () => {
  it('AC63: week writes until = today + 7 local, keeping other entries', () => {
    const raw = JSON.stringify({ 'repo:x': { mode: 'forever' } });
    expect(JSON.parse(withDeferral(raw, 'pr:nexus#12', 'week', 'abc123', TODAY) ?? '')).toEqual({
      'repo:x': { mode: 'forever' },
      'pr:nexus#12': { mode: 'week', until: '2026-12-08' },
    });
  });

  it('AC63: week crosses a month end', () => {
    const next = withDeferral(null, 'pr:a#1', 'week', '', new Date(2026, 11, 28, 23, 30));
    expect(JSON.parse(next ?? '')).toEqual({ 'pr:a#1': { mode: 'week', until: '2027-01-04' } });
  });

  it('AC63: change stores the sig, forever stores only the mode', () => {
    expect(JSON.parse(withDeferral(null, 'pr:a#1', 'change', 'abc123', TODAY) ?? '')).toEqual({
      'pr:a#1': { mode: 'change', sig: 'abc123' },
    });
    expect(JSON.parse(withDeferral('{}', 'pr:a#1', 'forever', 'abc123', TODAY) ?? '')).toEqual({
      'pr:a#1': { mode: 'forever' },
    });
  });

  it.each(['{bad', '[]', '"x"', 'null'])(
    'AC61: a malformed deferred.json %j is never overwritten',
    (raw) => {
      expect(withDeferral(raw, 'pr:a#1', 'forever', '', TODAY)).toBeNull();
      expect(withoutDeferral(raw, 'pr:a#1')).toBeNull();
    },
  );

  it('AC63: withoutDeferral removes only that id; an unknown id is a no-op', () => {
    const raw = JSON.stringify({ 'pr:a#1': { mode: 'forever' }, 'repo:x': { mode: 'forever' } });
    expect(JSON.parse(withoutDeferral(raw, 'pr:a#1') ?? '')).toEqual({
      'repo:x': { mode: 'forever' },
    });
    expect(JSON.parse(withoutDeferral(raw, 'pr:zzz#9') ?? '')).toEqual(JSON.parse(raw));
    expect(JSON.parse(withoutDeferral(null, 'pr:a#1') ?? '')).toEqual({});
  });
});

describe('defer validation', () => {
  it.each([
    'pr:nexus#12',
    'ticket:MCS27-3',
    'repo:zespri-mcs-ui',
    'repo:nexus:verify',
    'repo:zespri-mcs-ui/feat-x',
    'repo:My Repo',
    'repo:café',
    'repo:foo+bar',
    'repo:x(1)',
  ])('AC63: %s is a valid id', (id) => {
    expect(isDeferId(id)).toBe(true);
  });

  it.each([
    '',
    'pr:',
    'job:x',
    'pr:a\nb',
    'pr:a\u0000b',
    'repo:tab\there',
    `pr:${'a'.repeat(201)}`,
    1,
    null,
    '__proto__',
  ])('AC63: %j is not a valid id', (id) => {
    expect(isDeferId(id)).toBe(false);
  });

  it('AC63: modes and sigs', () => {
    expect(['change', 'week', 'forever'].every(isDeferMode)).toBe(true);
    expect([undefined, 'snooze', 'WEEK'].some(isDeferMode)).toBe(false);
    expect(isSig('a70f0f40a18d')).toBe(true);
    expect(['', 'abc', 'XYZ123', 'a'.repeat(41), 12].some(isSig)).toBe(false);
  });

  it.each([
    'https://github.com/acme/nexus/pull/12',
    'https://zespri.atlassian.net/browse/MCS27-118',
  ])('AC64: %s may be opened', (url) => {
    expect(isOpenableUrl(url)).toBe(true);
  });

  it.each([
    'javascript:alert(1)',
    'http://github.com/acme/nexus',
    'https://github.com.evil.com/acme',
    'https://github.com',
    'file:///etc/passwd',
    'https://evil.com/https://github.com/x',
    'https://zespri.atlassian.net/browse/MCS27-118?x=1',
    'https://github.com/acme nexus',
    '',
    null,
  ])('AC64: %j may not be opened', (url) => {
    expect(isOpenableUrl(url)).toBe(false);
  });
});

describe('Worth a look (Round 3)', () => {
  const worth = item({
    id: 'worth:done-unpushed:MCS27-9',
    sig: 'feedbeef01',
    text: 'MCS27-9 is Done but nexus has unpushed commits',
    url: '',
    section: 'worth',
  });

  it('AC67: parseSections reads worth and keeps a deferred worth item in worth', () => {
    const raw = JSON.stringify({
      needs: [],
      inflight: [],
      worth: [worth],
      deferred: [{ ...worth, id: 'worth:blocked-long:MCS27-1' }],
    });
    const sections = parseSections(raw);
    expect(sections?.worth).toEqual([worth]);
    expect(sections?.deferred[0]?.section).toBe('worth');
  });

  it.each([undefined, 'nope', 3, { id: 'x' }, null])(
    'AC67: missing or malformed worth (%j) → []',
    (value) => {
      expect(parseSections(JSON.stringify({ needs: [], worth: value }))?.worth).toEqual([]);
    },
  );

  it('AC67: worth items defer and undefer like the others', () => {
    const hidden = applyDeferrals(
      sectionsOf({ worth: [worth] }),
      JSON.stringify({ [worth.id]: { mode: 'forever' } }),
      TODAY,
    );
    expect(hidden.worth).toEqual([]);
    expect(hidden.deferred.map((i) => i.id)).toEqual([worth.id]);
    const restored = applyDeferrals(sectionsOf({ deferred: [worth] }), '{}', TODAY);
    expect(restored.worth.map((i) => i.id)).toEqual([worth.id]);
    expect(restored.needs.map((i) => i.id)).toEqual(['pr:nexus#12']);
  });

  it('AC67: isDeferId accepts worth: ids', () => {
    expect(isDeferId('worth:approved-unmerged:nexus#12')).toBe(true);
    expect(isDeferId('worth:')).toBe(false);
    expect(isDeferId('worthless:x')).toBe(false);
  });
});
