import { describe, expect, it } from 'vitest';
import {
  contextIsLong,
  countPorcelain,
  parseAlerts,
  parseCopilotCompactions,
  parseCortexContext,
  parseCount,
  parseProgress,
  parseVerify,
  type SessionFacts,
  unsavedWarning,
  verifyState,
} from './facts';

const NOW = new Date(2026, 10, 30, 12, 0).getTime();

const progress = (front: string) => `---\n${front}\n---\n\nnotes`;

describe('verifyState', () => {
  const base: SessionFacts = {
    uncommitted: 0,
    unpushed: 0,
    verifiedAt: null,
    inRepo: true,
    ticket: null,
    context: null,
  };
  it.each([
    ['AC13: changed files, no pass', { uncommitted: 2 }, 'changed'],
    ['AC13: unpushed commits, no pass', { unpushed: 1 }, 'changed'],
    ['AC13: clean, no pass', {}, 'clean'],
    ['AC13: passed beats changes', { uncommitted: 2, verifiedAt: 1 }, 'verified'],
    ['AC13: no check command', { uncommitted: 2, hasVerifyCheck: false }, 'no-check'],
    [
      'AC13: unknown check counts as present',
      { uncommitted: 1, hasVerifyCheck: undefined },
      'changed',
    ],
    ['AC13: git counts unavailable', { uncommitted: null, unpushed: null }, 'clean'],
  ] as const)('%s', (_, over, expected) => {
    expect(verifyState({ ...base, ...over } as SessionFacts)).toBe(expected);
  });
  it('AC13: nothing outside a repo or without facts', () => {
    expect(verifyState({ ...base, inRepo: false })).toBeNull();
    expect(verifyState(undefined)).toBeNull();
  });
});

describe('git output', () => {
  it('counts porcelain entries, ignoring blank lines', () => {
    expect(countPorcelain(' M a.ts\n?? b.ts\n\n')).toBe(2);
    expect(countPorcelain('')).toBe(0);
  });

  it('reads rev-list counts and rejects anything else', () => {
    expect(parseCount('3\n')).toBe(3);
    expect(parseCount('')).toBeNull();
    expect(parseCount('fatal: x')).toBeNull();
  });
});

describe('parseVerify', () => {
  it('reads the local time of a pass', () => {
    expect(parseVerify('verified: 2026-11-30 13:54 nexus 66ca959 exit 0 (npm test)\n')).toBe(
      new Date(2026, 10, 30, 13, 54).getTime(),
    );
  });

  it.each(['not verified for the current state of nexus', '', 'verified: soon'])(
    'treats %j as not verified',
    (output) => expect(parseVerify(output)).toBeNull(),
  );
});

describe('parseProgress', () => {
  it('reads id, state, next and updated from the frontmatter', () => {
    const text = progress(
      'id: MCS27-18\ntitle: x\nstate: in-review\nnext: deploy to PPE\nupdated: 2026-11-28',
    );
    expect(parseProgress(text, 'MCS27-18', NOW)).toEqual({
      id: 'MCS27-18',
      state: 'in-review',
      next: 'deploy to PPE',
      blockedOn: '',
      updated: '2026-11-28',
      stale: false,
    });
  });

  it('AC1: reads blocked_on, empty when absent or blank', () => {
    const blocked = progress(
      'state: blocked\nblocked_on: API contract from Dustin\nupdated: 2026-11-28',
    );
    expect(parseProgress(blocked, 'X-1', NOW)?.blockedOn).toBe('API contract from Dustin');
    expect(parseProgress(progress('state: blocked\nblocked_on: '), 'X-1', NOW)?.blockedOn).toBe('');
    expect(parseProgress(progress('state: todo'), 'X-1', NOW)?.blockedOn).toBe('');
  });

  it('flags stale after 14 days, and a missing or bad date as stale', () => {
    expect(parseProgress(progress('state: todo\nupdated: 2026-11-10'), 'X-1', NOW)?.stale).toBe(
      true,
    );
    expect(parseProgress(progress('state: todo\nupdated: 2026-11-17'), 'X-1', NOW)?.stale).toBe(
      false,
    );
    expect(parseProgress(progress('state: todo'), 'X-1', NOW)).toMatchObject({
      stale: true,
      id: 'X-1',
    });
    expect(parseProgress(progress('updated: last week'), 'X-1', NOW)?.stale).toBe(true);
  });

  it('returns null without frontmatter', () => {
    expect(parseProgress('# notes only', 'X-1', NOW)).toBeNull();
  });
});

describe('unsavedWarning', () => {
  const facts = (over: Partial<SessionFacts>): SessionFacts => ({
    uncommitted: 0,
    unpushed: 0,
    verifiedAt: null,
    inRepo: true,
    ticket: null,
    context: null,
    ...over,
  });

  it('is empty when nothing is pending or facts are unknown', () => {
    expect(unsavedWarning(undefined)).toBe('');
    expect(unsavedWarning(facts({}))).toBe('');
    expect(unsavedWarning(facts({ uncommitted: null, unpushed: null, inRepo: false }))).toBe('');
  });

  it('names uncommitted files and unpushed commits with plurals, without overstating loss', () => {
    expect(unsavedWarning(facts({ uncommitted: 1 }))).toMatch(
      /^Its repo has 1 uncommitted file\. /,
    );
    expect(unsavedWarning(facts({ uncommitted: 3, unpushed: 2 }))).toContain(
      '3 uncommitted files and 2 unpushed commits',
    );
    expect(unsavedWarning(facts({ unpushed: 1 }))).toContain('keeps them');
  });
});

describe('context', () => {
  it('reads Cortex token usage as a rounded, capped percentage', () => {
    const header = (usage: unknown) => JSON.stringify({ session_break_context_usage: usage });
    expect(
      parseCortexContext(header({ input_tokens: 497_645, context_window: 1_000_000 })),
    ).toEqual({
      kind: 'tokens',
      used: 497_645,
      window: 1_000_000,
      percent: 50,
    });
    expect(parseCortexContext(header({ input_tokens: 2, context_window: 1 }))).toMatchObject({
      percent: 100,
    });
  });

  it.each([
    ['bad json', '{'],
    ['no usage', '{}'],
    [
      'zero window',
      JSON.stringify({ session_break_context_usage: { input_tokens: 1, context_window: 0 } }),
    ],
    [
      'strings',
      JSON.stringify({ session_break_context_usage: { input_tokens: '1', context_window: '2' } }),
    ],
  ])('ignores %s', (_name, input) => expect(parseCortexContext(input)).toBeNull());

  it('reads Copilot compactions only from a top-level summary_count', () => {
    expect(parseCopilotCompactions('id: x\nsummary_count: 3\n')).toEqual({
      kind: 'compactions',
      count: 3,
    });
    expect(parseCopilotCompactions('nested:\n  summary_count: 3\n')).toBeNull();
  });

  it('is long from 70% tokens, or after the first compaction', () => {
    expect(contextIsLong({ kind: 'tokens', used: 69, window: 100, percent: 69 })).toBe(false);
    expect(contextIsLong({ kind: 'tokens', used: 70, window: 100, percent: 70 })).toBe(true);
    expect(contextIsLong({ kind: 'compactions', count: 0 })).toBe(false);
    expect(contextIsLong({ kind: 'compactions', count: 1 })).toBe(true);
    expect(contextIsLong(null)).toBe(false);
  });
});

describe('parseAlerts', () => {
  // Risk: a hand-edited or half-written alerts file breaks the card or smuggles markup in.
  it('flattens sources, puts warnings first and drops anything malformed', () => {
    const text = JSON.stringify({
      notes: [{ level: 'info', text: '1 unread note from Branch A' }],
      collisions: [{ level: 'warn', text: 'editing main.ts with B' }, { text: '' }, 7, null],
      links: 'nope',
      weird: [{ level: 'loud', text: 'x\u0007y' }],
    });
    expect(parseAlerts(text)).toEqual([
      { source: 'collisions', level: 'warn', text: 'editing main.ts with B' },
      { source: 'notes', level: 'info', text: '1 unread note from Branch A' },
      { source: 'weird', level: 'info', text: 'x y' },
    ]);
  });

  it('returns nothing for broken or non-object JSON, and caps count and length', () => {
    for (const bad of ['', '{', '[]', '"x"', 'null']) expect(parseAlerts(bad)).toEqual([]);
    const many = { s: Array.from({ length: 30 }, (_, i) => ({ text: `${i}${'z'.repeat(300)}` })) };
    const parsed = parseAlerts(JSON.stringify(many));
    expect(parsed).toHaveLength(12);
    expect(parsed[0]?.text.length).toBe(140);
  });
});
