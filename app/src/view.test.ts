import { describe, expect, it } from 'vitest';
import type { RowView } from './core/board';
import type { BoardPush } from './shared/ipc';
import {
  bannerFor,
  countBuckets,
  focusOutcome,
  GONE_TEXT,
  isBucket,
  isSortKey,
  keepOrder,
  matchesFilter,
  matchesQuery,
  rowModel,
  STATE_ICON,
  sortModels,
  windowTitle,
} from './view';

const row = (over: Partial<RowView> = {}): RowView => ({
  id: 'abc12345-0000',
  agent: 'claude',
  repo: 'nexus',
  label: 'Fix bug',
  waitingFor: '',
  state: 'idle',
  gone: false,
  age: '3m ago',
  tty: '/dev/ttys001',
  updated: 1,
  cwd: '/r/nexus',
  branch: '',
  ticket: '',
  source: 'hook',
  guess: false,
  resume: '',
  inState: '',
  knowledgeAgo: '',
  resumedAgo: '',
  docsAgo: '',
  facts: null,
  verifiedAgo: '',
  parent: null,
  ancestors: [],
  continuedIn: '',
  branches: [],
  contextLong: false,
  customTitle: false,
  owned: false,
  active: false,
  ...over,
});

const push = (over: Partial<Pick<BoardPush, 'permission' | 'settings'>> = {}) => ({
  permission: 'unknown' as BoardPush['permission'],
  settings: { keepOnTop: false, notifyDetails: false, firstRun: false },
  ...over,
});

describe('rowModel', () => {
  // Risk: wrong icon misleads the user about which session needs them (AC6)
  it('AC6: maps every effective state to its icon', () => {
    for (const state of Object.keys(STATE_ICON) as RowView['state'][]) {
      expect(rowModel(row({ state }), new Set()).icon).toBe(STATE_ICON[state]);
    }
  });

  // Risk: a vanished session looks alive while hovered (AC39)
  it('AC39: gone rows carry the gone flag and "process gone" in the age', () => {
    const model = rowModel(row({ gone: true }), new Set());
    expect(model.gone).toBe(true);
    expect(model.age).toBe(`3m ago · ${GONE_TEXT}`);
  });

  // Risk: "Tab not found" shown on the wrong row (AC24)
  it('AC24: notFound only for ids in the set', () => {
    expect(rowModel(row(), new Set(['abc12345-0000'])).notFound).toBe(true);
    expect(rowModel(row(), new Set(['other'])).notFound).toBe(false);
  });
});

describe('bannerFor', () => {
  // Risk: first-run hint hides the denied banner, so the user never learns why clicks do nothing (AC25)
  it('AC25: denied wins over first-run', () => {
    const firstRun = { keepOnTop: false, notifyDetails: false, firstRun: true };
    expect(bannerFor(push({ permission: 'denied', settings: firstRun }), false)).toBe('denied');
    expect(bannerFor(push({ settings: firstRun }), true)).toBe('denied');
    expect(bannerFor(push({ settings: firstRun }), false)).toBe('first-run');
    expect(bannerFor(push(), false)).toBeNull();
  });
});

describe('focusOutcome', () => {
  // Risk: busy/superseded replies flash a false "Tab not found" or denied banner (AC25)
  it('AC24/AC25: only not-found and denied surface', () => {
    expect(focusOutcome('not-found')).toBe('not-found');
    expect(focusOutcome('denied')).toBe('denied');
    for (const reply of ['ok', 'busy', 'superseded', 'error', 'invalid'] as const) {
      expect(focusOutcome(reply)).toBe('none');
    }
  });
});

describe('card model', () => {
  it.each([
    [{ state: 'needs-you' }, 'waiting', 'waiting'],
    [{ state: 'done' }, 'done', 'your-turn'],
    [{ state: 'error' }, 'error', 'your-turn'],
    [{ state: 'thinking' }, 'thinking', 'thinking'],
    [{ state: 'idle' }, 'idle', 'open'],
    [{ state: 'idle', source: 'process' }, 'unknown', 'open'],
    [{ state: 'stale' }, 'closed', 'closed'],
    [{ state: 'needs-you', gone: true }, 'closed', 'closed'],
  ] as const)('%j → tone %s, bucket %s', (over, tone, bucket) => {
    const model = rowModel(row(over), new Set());
    expect(model.tone).toBe(tone);
    expect(model.bucket).toBe(bucket);
  });

  it('process-only cards never show an in-state timer', () => {
    expect(rowModel(row({ inState: '5m' }), new Set()).inState).toBe('5m');
    expect(rowModel(row({ inState: '5m', source: 'process' }), new Set()).inState).toBe('');
  });

  it('AC3: where tags a live card Nexus or CLI, and a closed or ttyless one nothing', () => {
    expect(rowModel(row({ owned: true }), new Set()).where).toBe('nexus');
    expect(rowModel(row(), new Set()).where).toBe('cli');
    expect(rowModel(row({ tty: '' }), new Set()).where).toBeNull();
    expect(rowModel(row({ gone: true }), new Set()).where).toBeNull();
  });

  it('only live cards with a tty can open a terminal', () => {
    expect(rowModel(row(), new Set()).canFocus).toBe(true);
    expect(rowModel(row({ tty: '' }), new Set()).canFocus).toBe(false);
    expect(rowModel(row({ gone: true }), new Set()).canFocus).toBe(false);
  });

  it('names known agents and falls back for others', () => {
    expect(rowModel(row({ agent: 'cortex' }), new Set()).agent).toBe('Cortex');
    expect(rowModel(row({ agent: 'claude' }), new Set()).agent).toBe('claude');
    expect(rowModel(row({ agent: '' }), new Set()).agent).toBe('Agent');
  });

  it('counts and filters follow buckets; no filter means everything', () => {
    const models = [
      rowModel(row({ state: 'thinking' }), new Set()),
      rowModel(row({ state: 'stale' }), new Set()),
    ];
    expect(countBuckets(models)).toMatchObject({ thinking: 1, closed: 1, waiting: 0 });
    expect(models.filter((m) => matchesFilter(m, new Set()))).toHaveLength(2);
    expect(models.filter((m) => matchesFilter(m, new Set(['closed'])))).toHaveLength(1);
  });

  it('search needs every word, ignores case and extra spaces, and checks the state label', () => {
    const model = rowModel(
      row({ label: 'Fix Login', ticket: 'MCS27-18', state: 'needs-you' }),
      new Set(),
    );
    expect(matchesQuery(model, '')).toBe(true);
    expect(matchesQuery(model, '  login   mcs27 ')).toBe(true);
    expect(matchesQuery(model, 'waiting')).toBe(true);
    expect(matchesQuery(model, 'login absent')).toBe(false);
  });

  it('sorts titles naturally and case-insensitively, untitled last, newest breaking ties', () => {
    const models = [
      rowModel(row({ id: 'a', label: 'item 10', updated: 1 }), new Set()),
      rowModel(row({ id: 'b', label: 'Item 2', updated: 1 }), new Set()),
      rowModel(row({ id: 'c', label: '', updated: 9 }), new Set()),
      rowModel(row({ id: 'd', label: 'item 2', updated: 5 }), new Set()),
    ];
    expect(sortModels(models, 'title-asc').map((m) => m.id)).toEqual(['d', 'b', 'a', 'c']);
    expect(sortModels(models, 'title-desc').map((m) => m.id)).toEqual(['a', 'd', 'b', 'c']);
    expect(sortModels(models, 'status').map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keepOrder holds known ids in place and appends new ones', () => {
    const models = ['c', 'a', 'x', 'b'].map((id) => rowModel(row({ id }), new Set()));
    expect(keepOrder(['a', 'b', 'c'], models).map((m) => m.id)).toEqual(['a', 'b', 'c', 'x']);
  });

  it('validates stored sort keys and buckets', () => {
    expect(isSortKey('newest')).toBe(true);
    expect(isSortKey('random')).toBe(false);
    expect(isBucket('open')).toBe(true);
    expect(isBucket('working')).toBe(false);
  });

  it('window title carries the needs-you count', () => {
    expect(windowTitle(0)).toBe('Nexus');
    expect(windowTitle(3)).toBe('(3) Nexus');
  });
});
