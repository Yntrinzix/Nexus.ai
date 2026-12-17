import { describe, expect, it } from 'vitest';
import {
  type BoardSettings,
  derive,
  dismissKey,
  effectiveState,
  expireDismissals,
  freezeOrder,
  isDead,
  isDismissed,
  isPidReused,
  needsYouCount,
  parseLstart,
  relativeAge,
  sortRows,
} from './board';
import type { SessionRecord } from './record';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_795_000_000_000;
const STALE = 30 * MIN;

const rec = (id: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  agent: 'cortex',
  sessionId: id,
  cwd: '/r',
  repo: 'r',
  branch: '',
  ticket: '',
  title: '',
  state: 'idle',
  waitingFor: '',
  tty: '',
  termSessionId: '',
  started: NOW - HOUR,
  updated: NOW,
  ...over,
});
const needs = (id: string, since: number, over: Partial<SessionRecord> = {}) =>
  rec(id, { state: 'needs-you', needsYouSince: since, updated: since, ...over });
const settings = (over: Partial<BoardSettings> = {}): BoardSettings => ({
  staleMs: STALE,
  dismissed: {},
  goneIds: new Set(),
  ...over,
});
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe('staleness (AC9)', () => {
  // Risk: a session waiting on the user silently drops off the badge after a long lunch.
  it('AC9: needs-you updated 5 h ago stays needs-you and counted', () => {
    const r = needs('a', NOW - 5 * HOUR);
    expect(effectiveState(r, NOW, STALE)).toBe('needs-you');
    expect(needsYouCount([r], NOW, settings())).toBe(1);
  });

  // Risk: a hung agent looks busy forever.
  it('AC9: thinking at 31 min is stale; at 29 min is not', () => {
    expect(
      effectiveState(rec('a', { state: 'thinking', updated: NOW - 31 * MIN }), NOW, STALE),
    ).toBe('stale');
    expect(
      effectiveState(rec('a', { state: 'thinking', updated: NOW - 29 * MIN }), NOW, STALE),
    ).toBe('thinking');
  });

  // Risk: off-by-one at the boundary makes stale detection inconsistent with NEXUS_STALE_MIN.
  it('AC9/QA-T2-004: thinking at exactly staleMs is stale; staleMs-1 ms is not', () => {
    const at = (age: number) =>
      effectiveState(rec('a', { state: 'thinking', updated: NOW - age }), NOW, STALE);
    expect(at(STALE)).toBe('stale');
    expect(at(STALE - 1)).toBe('thinking');
  });

  // Risk: a live terminal shows as closed because its hook went quiet (MCS27-122, 2026-12-04).
  it('AC20: quiet thinking with its process still running never goes stale', () => {
    const quiet = { state: 'thinking' as const, updated: NOW - 3 * HOUR };
    expect(effectiveState(rec('a', { ...quiet, running: true }), NOW, STALE)).toBe('thinking');
    expect(effectiveState(rec('a', quiet), NOW, STALE)).toBe('stale');
  });

  // Risk: finished/errored work disappears into "stale" and the user never acts on it.
  it.each(['done', 'error', 'idle'] as const)('AC9: %s 2 days old never goes stale', (state) => {
    expect(effectiveState(rec('a', { state, updated: NOW - 48 * HOUR }), NOW, STALE)).toBe(state);
  });
});

describe('sortRows (AC7)', () => {
  // Risk: the most urgent waiting session is buried under newer ones.
  it('AC7: groups in order needs-you, error, done, thinking, idle, stale', () => {
    const rows = sortRows(
      [
        rec('idle1', { state: 'idle' }),
        rec('stale1', { state: 'thinking', updated: NOW - 2 * HOUR }),
        rec('think1', { state: 'thinking' }),
        rec('done1', { state: 'done' }),
        rec('err1', { state: 'error' }),
        needs('ny1', NOW - MIN),
      ],
      NOW,
      settings(),
    );
    expect(ids(rows)).toEqual(['ny1', 'err1', 'done1', 'think1', 'idle1', 'stale1']);
  });

  it('AC7: needs-you sorts oldest wait first, regardless of updated', () => {
    const rows = sortRows(
      [
        needs('new', NOW - MIN, { updated: NOW - MIN }),
        needs('old', NOW - 10 * MIN, { updated: NOW }), // updated later, but waiting longer
      ],
      NOW,
      settings(),
    );
    expect(ids(rows)).toEqual(['old', 'new']);
  });

  it('AC7: non-needs-you groups sort by updated descending', () => {
    const rows = sortRows(
      [rec('older', { state: 'done', updated: NOW - 5 * MIN }), rec('newer', { state: 'done' })],
      NOW,
      settings(),
    );
    expect(ids(rows)).toEqual(['newer', 'older']);
  });

  // Risk: equal keys produce a jittery order between polls.
  it('AC7: ties break by updated desc then sessionId', () => {
    const rows = sortRows(
      [
        needs('b', NOW - MIN, { updated: NOW - MIN }),
        needs('c', NOW - MIN, { updated: NOW }),
        needs('a', NOW - MIN, { updated: NOW - MIN }),
        rec('z', { state: 'idle' }),
        rec('y', { state: 'idle' }),
      ],
      NOW,
      settings(),
    );
    expect(ids(rows)).toEqual(['c', 'a', 'b', 'y', 'z']);
  });

  // Risk: a dead process still shows as "needs you" at the top.
  it('AC10/NEW-1: gone records sort into the stale group and are flagged', () => {
    const rows = sortRows(
      [needs('dead', NOW - HOUR), rec('i')],
      NOW,
      settings({ goneIds: new Set(['dead']) }),
    );
    expect(ids(rows)).toEqual(['i', 'dead']);
    expect(rows[1]).toMatchObject({ state: 'stale', gone: true });
  });
});

describe('relativeAge: time in state', () => {
  it('thinking shows how long since the turn began, not the last tool call', () => {
    const r = rec('a', { state: 'thinking', stateSince: NOW - 12 * MIN, updated: NOW - MIN });
    expect(relativeAge(r, NOW)).toBe('thinking 12m');
  });

  it('AC1: only the row whose id is in activeIds is active', () => {
    const settings = {
      staleMs: 30 * MIN,
      dismissed: {},
      goneIds: new Set<string>(),
      ownedIds: new Set(['a', 'b']),
      activeIds: new Set(['b']),
    };
    const rows = derive(
      [rec('a', { updated: NOW }), rec('b', { updated: NOW })],
      NOW,
      settings,
    ).rows;
    expect(Object.fromEntries(rows.map((r) => [r.id, r.active]))).toEqual({ a: false, b: true });
    const none = derive([rec('a', { updated: NOW })], NOW, {
      staleMs: 30 * MIN,
      dismissed: {},
      goneIds: new Set<string>(),
    });
    expect(none.rows[0]?.active).toBe(false);
  });

  it('rows carry the in-state duration only while live waiting or thinking', () => {
    const settings = { staleMs: 30 * MIN, dismissed: {}, goneIds: new Set<string>() };
    const rows = derive(
      [
        rec('t', { state: 'thinking', stateSince: NOW - 2 * MIN, updated: NOW }),
        needs('w', NOW - 5 * MIN, { updated: NOW }),
        rec('d', { state: 'done', updated: NOW - MIN }),
        rec('o', { state: 'thinking', updated: NOW }),
      ],
      NOW,
      settings,
    ).rows;
    const byId = Object.fromEntries(rows.map((row) => [row.id, row.inState]));
    expect(byId).toEqual({ t: '2m', w: '5m', d: '', o: '' });
    const gone = derive([needs('w', NOW - 5 * MIN)], NOW, { ...settings, goneIds: new Set(['w']) });
    expect(gone.rows[0]?.inState).toBe('');
  });

  it('rows carry doc-save ages and scanned facts', () => {
    const facts = {
      uncommitted: 1,
      unpushed: 0,
      verifiedAt: NOW - 3 * MIN,
      inRepo: true,
      ticket: null,
      context: null,
    };
    const [row] = derive([rec('a', { knowledgeSavedAt: NOW - 4 * MIN, updated: NOW })], NOW, {
      staleMs: 30 * MIN,
      dismissed: {},
      goneIds: new Set(),
      facts: new Map([['a', facts]]),
    }).rows;
    expect(row).toMatchObject({ knowledgeAgo: '4m', docsAgo: '', verifiedAgo: '3m', facts });
    const [bare] = derive([rec('b')], NOW, {
      staleMs: 30 * MIN,
      dismissed: {},
      goneIds: new Set(),
    }).rows;
    expect(bare).toMatchObject({ facts: null, verifiedAgo: '' });
  });

  it('rows show parent, chain, continued-in and whether the parent is still open', () => {
    const lineage = {
      gp: { agent: 'cortex', title: 'Grandparent', cwd: '/r', seen: 1 },
      p: { agent: 'cortex', title: 'Parent', cwd: '/r', parentId: 'gp', seen: 2 },
      c: { agent: 'cortex', title: 'Child', cwd: '/r', parentId: 'p', seen: 3 },
    };
    const settings = { staleMs: 30 * MIN, dismissed: {}, goneIds: new Set<string>(), lineage };
    const rows = derive([rec('c', { previousSessionId: 'p' }), rec('p')], NOW, settings).rows;
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId.c).toMatchObject({
      parent: { id: 'p', label: 'Parent', open: true, kind: 'continue' },
      ancestors: ['Grandparent'],
      continuedIn: '',
    });
    expect(byId.p).toMatchObject({ continuedIn: 'Child' });
    const closed = derive([rec('c')], NOW, settings).rows[0];
    expect(closed?.parent).toEqual({ id: 'p', label: 'Parent', open: false, kind: 'continue' });
  });

  it('under a minute counts seconds, never "0m"', () => {
    const r = rec('a', { state: 'thinking', stateSince: NOW - 12_000, updated: NOW });
    expect(relativeAge(r, NOW)).toBe('thinking 12s');
    expect(relativeAge(rec('b', { state: 'done', updated: NOW + 5_000 }), NOW)).toBe('0s ago');
  });

  it('thinking without stateSince (older hook) falls back to "ago"', () => {
    expect(relativeAge(rec('a', { state: 'thinking', updated: NOW - 2 * MIN }), NOW)).toBe(
      '2m ago',
    );
  });

  it('stale or gone thinking reads "ago"', () => {
    const r = rec('a', { state: 'thinking', stateSince: NOW - 90 * MIN, updated: NOW - 40 * MIN });
    expect(relativeAge(r, NOW, false, 'stale')).toBe('40m ago');
    expect(relativeAge(r, NOW, true)).toBe('40m ago');
  });

  it('derive feeds the shown state through, so stale rows read "ago"', () => {
    const r = rec('a', { state: 'thinking', stateSince: NOW - 90 * MIN, updated: NOW - 40 * MIN });
    const [row] = derive([r], NOW, { staleMs: 30 * MIN, dismissed: {}, goneIds: new Set() }).rows;
    expect(row?.age).toBe('40m ago');
  });
});

describe('relativeAge / labels (AC6)', () => {
  // Risk: the user misjudges how long an agent has been waiting.
  it('AC6: needs-you shows "waiting Nm" from needsYouSince, not updated', () => {
    expect(relativeAge(needs('a', NOW - 7 * MIN, { updated: NOW }), NOW)).toBe('waiting 7m');
  });

  // Risk: a dead session claims it is still "waiting" on the user.
  it('AC6/QA-T2-007: gone needs-you row age is not "waiting …"', () => {
    const [row] = sortRows([needs('a', NOW - 7 * MIN)], NOW, settings({ goneIds: new Set(['a']) }));
    expect(row?.age).not.toMatch(/^waiting/);
    expect(row?.age).toBe('7m ago');
  });

  it('AC6: other states show "Nm ago" from updated', () => {
    expect(relativeAge(rec('a', { state: 'done', updated: NOW - 3 * MIN }), NOW)).toBe('3m ago');
  });

  it('AC6: label falls back title → branch → first 8 chars of id', () => {
    const s = settings();
    const [t] = sortRows([rec('abcdefghij', { title: 'T', branch: 'B' })], NOW, s);
    const [b] = sortRows([rec('abcdefghij', { branch: 'B' })], NOW, s);
    const [i] = sortRows([rec('abcdefghij')], NOW, s);
    expect([t?.label, b?.label, i?.label]).toEqual(['T', 'B', 'abcdefgh']);
  });
});

describe('needsYouCount / dismiss (AC12, AC10, AC40)', () => {
  // Risk: the badge lies — counts dead or dismissed sessions, or misses real ones.
  it('AC12/QA-T2-005: excludes gone, dismissed-unchanged and stale-thinking; counts the rest', () => {
    const records = [
      needs('live', NOW - MIN),
      needs('gone', NOW - MIN),
      needs('dism', NOW - MIN),
      rec('think', { state: 'thinking', updated: NOW - HOUR }),
    ];
    const s = settings({
      goneIds: new Set(['gone']),
      dismissed: { dism: { state: 'needs-you', needsYouSince: NOW - MIN } },
    });
    expect(needsYouCount(records, NOW, s)).toBe(1);
    expect(derive(records, NOW, s).needsYouCount).toBe(1);
  });

  // Risk: every heartbeat/updated bump un-hides a row the user just dismissed.
  it('AC40/QA-T2-005: updated bump alone keeps a dismissed row hidden', () => {
    const r = needs('a', NOW - 5 * MIN);
    const s = settings({ dismissed: { a: dismissKey(r) } });
    const bumped = derive([{ ...r, updated: NOW }], NOW, s);
    expect(bumped.rows).toHaveLength(0);
    expect(bumped.needsYouCount).toBe(0);
  });

  // Risk: a dismissed session that changes state stays hidden and the user never sees it.
  it('AC40/QA-T2-005: dismissed row resurfaces when state changes', () => {
    const r = rec('a', { state: 'done' });
    const s = settings({ dismissed: { a: dismissKey(r) } });
    expect(derive([r], NOW, s).rows).toHaveLength(0);
    expect(ids(derive([{ ...r, state: 'error' }], NOW, s).rows)).toEqual(['a']);
  });

  // Risk: a second question in the same needs-you stretch stays hidden.
  it('AC40/QA-T2-005: dismissed row resurfaces when needsYouSince changes', () => {
    const s = settings({ dismissed: { a: dismissKey(needs('a', NOW - 5 * MIN)) } });
    const after = derive([needs('a', NOW - MIN)], NOW, s);
    expect(ids(after.rows)).toEqual(['a']);
    expect(after.needsYouCount).toBe(1);
  });

  // Risk: dismissals silently stop matching after a restart (persisted via JSON).
  it('AC40/QA-T2-005: dismissed map survives JSON round-trip, incl. needsYouSince null', () => {
    const n = needs('n', NOW - 5 * MIN);
    const d = rec('d', { state: 'done' }); // needsYouSince undefined → null
    const dismissed = JSON.parse(
      JSON.stringify({ n: dismissKey(n), d: dismissKey(d) }),
    ) as BoardSettings['dismissed'];
    expect(dismissed.d?.needsYouSince).toBeNull();
    expect(derive([n, d], NOW, settings({ dismissed })).rows).toHaveLength(0);
  });

  it('AC12: zero when nothing needs you', () => {
    expect(derive([rec('a', { state: 'done' })], NOW, settings()).needsYouCount).toBe(0);
  });
});

describe('freezeOrder (AC39)', () => {
  // Risk: rows move under the cursor and a click focuses the wrong tab.
  it('AC39: keeps prior order, updates content, appends new, greys missing', () => {
    const s = settings();
    const before = sortRows(
      [needs('a', NOW - 2 * MIN), rec('b', { state: 'done' }), rec('c')],
      NOW,
      s,
    );
    // b now needs you (would sort first); c deleted; d new.
    const next = sortRows([needs('a', NOW - 2 * MIN), needs('b', NOW - 9 * MIN), rec('d')], NOW, s);
    const frozen = freezeOrder(before, next);
    expect(ids(frozen)).toEqual(['a', 'b', 'c', 'd']);
    expect(frozen[1]?.state).toBe('needs-you');
    expect(frozen[2]?.gone).toBe(true);
    expect(frozen[3]?.gone).toBe(false);
  });
});

describe('freezeOrder dismiss (AC39, AC40)', () => {
  // Risk: a row dismissed while hovering lingers as a grey ghost instead of disappearing.
  it('AC39/AC40/QA-T2-002: dismissed id dropped while frozen; vanished id kept as gone', () => {
    const s = settings();
    const before = sortRows([rec('a'), rec('b'), rec('c')], NOW, s);
    const next = sortRows([rec('a')], NOW, s); // b dismissed, c's file deleted
    const frozen = freezeOrder(before, next, new Set(['b']));
    expect(ids(frozen)).toEqual(['a', 'c']);
    expect(frozen[1]?.gone).toBe(true);
  });
});

describe('liveness (AC10, NEW-5)', () => {
  // Risk: reaping a live session that merely closed its pid wrapper, or vice versa.
  it.each([
    [true, true, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
  ])('AC10: isDead(pidAlive=%s, ttyAttached=%s) = %s', (p, t, dead) => {
    expect(isDead(p, t)).toBe(dead);
  });

  it('NEW-5: parseLstart parses LC_ALL=C ps output as local time', () => {
    expect(parseLstart('Fri Nov 27 09:15:02 2026')).toBe(
      new Date(2026, 10, 27, 9, 15, 2).getTime(),
    );
    expect(parseLstart('Mon Mar  2 08:00:00 2026')).toBe(new Date(2026, 2, 2, 8, 0, 0).getTime());
    expect(parseLstart('  Fri Nov 27 09:15:02 2026\n')).not.toBeNull();
  });

  it.each([
    '',
    'garbage',
    '27 Nov 2026 09:15',
    'Fri Foo 27 09:15:02 2026',
    'Mon Feb 31 00:00:00 2026',
  ])('NEW-5: parseLstart(%j) → null', (s) => {
    expect(parseLstart(s)).toBeNull();
  });

  // Risk: a recycled pid keeps a dead session "alive"; or second-resolution lstart flags a live one dead.
  it('NEW-5: pid reuse needs lstart > started + 1 s; garbage → treated alive', () => {
    const started = new Date(2026, 10, 27, 9, 15, 2).getTime() + 900; // ms precision vs 1 s lstart
    expect(isPidReused('Fri Nov 27 09:15:02 2026', started)).toBe(false);
    expect(isPidReused('Fri Nov 27 09:15:03 2026', started)).toBe(false); // within slack
    expect(isPidReused('Fri Nov 27 09:15:05 2026', started)).toBe(true);
    expect(isPidReused('not a date', started)).toBe(false);
  });
});

describe('X2-001 / AC40: dismissals expire on state change', () => {
  // Risk: a dismissed 'done' row silently hides the result of a later turn.
  it('X2-001 AC40: done → dismissed → thinking → done again is VISIBLE', () => {
    const first = rec('a', { state: 'done', updated: NOW - 2 * MIN });
    let dismissed = expireDismissals({ a: dismissKey(first) }, [first]);
    expect(isDismissed(first, dismissed)).toBe(true);
    expect(ids(derive([first], NOW, settings({ dismissed })).rows)).toEqual([]);

    const thinking = rec('a', { state: 'thinking', updated: NOW - MIN });
    dismissed = expireDismissals(dismissed, [thinking]);
    expect(dismissed).toEqual({});

    const again = rec('a', { state: 'done', updated: NOW });
    dismissed = expireDismissals(dismissed, [again]);
    expect(isDismissed(again, dismissed)).toBe(false);
    expect(ids(derive([again], NOW, settings({ dismissed })).rows)).toEqual(['a']);
  });

  // Risk: dismissal is lost while the row is still in the dismissed state, so it pops back.
  it('X2-001 AC40: unchanged key keeps the entry', () => {
    const r = rec('a', { state: 'done' });
    const key = dismissKey(r);
    expect(expireDismissals({ a: key }, [rec('a', { state: 'done', updated: NOW + 1 })])).toEqual({
      a: key,
    });
  });

  // Risk: settings grow unbounded with dismissals for sessions that no longer exist.
  it('X2-001 AC40: vanished session drops the entry', () => {
    const key = dismissKey(rec('gone', { state: 'done' }));
    expect(expireDismissals({ gone: key }, [rec('other')])).toEqual({});
  });

  // Risk: mutating persisted settings in place makes the save/no-op comparison lie.
  it('X2-001 AC40: returns a new object, input untouched', () => {
    const input = Object.freeze({ a: dismissKey(rec('a', { state: 'done' })) });
    const out = expireDismissals(input, [rec('a', { state: 'thinking' })]);
    expect(out).not.toBe(input);
    expect(input).toEqual({ a: { state: 'done', needsYouSince: null } });
  });
});

describe('headless runs (AC2)', () => {
  it('AC2: a one-shot headless agent run gets no row and does not count as needing you', () => {
    const snap = derive(
      [rec('a'), needs('h', NOW, { headless: true }), rec('h2', { headless: true })],
      NOW,
      settings(),
    );
    expect(ids(snap.rows)).toEqual(['a']);
    expect(snap.needsYouCount).toBe(0);
  });
});

describe('Overlord (AC70)', () => {
  const overlord = (id: string, over: Partial<SessionRecord> = {}) =>
    rec(id, { role: 'overlord', title: 'Overlord', tty: '/dev/ttys009', ...over });

  it('AC70: the Overlord session is kept out of the rows and given on its own', () => {
    const snap = derive([rec('a'), overlord('o', { state: 'thinking' })], NOW, settings());
    expect(ids(snap.rows)).toEqual(['a']);
    expect(snap.overlord).toMatchObject({ id: 'o', label: 'Overlord', state: 'thinking' });
  });

  it('AC70: no Overlord session → null', () => {
    expect(derive([rec('a')], NOW, settings()).overlord).toBeNull();
  });

  it('AC70: two Overlord records → the most recently updated live one', () => {
    const snap = derive(
      [
        overlord('old', { updated: NOW - MIN }),
        overlord('new', { updated: NOW }),
        overlord('dead', { updated: NOW + MIN }),
      ],
      NOW,
      settings({ goneIds: new Set(['dead']) }),
    );
    expect(snap.overlord?.id).toBe('new');
    // QA-002: a second live Overlord stays visible as a normal row rather than vanishing
    expect(ids(snap.rows)).toEqual(['old']);
  });
});
