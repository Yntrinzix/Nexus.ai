import { describe, expect, it } from 'vitest';
import type { RowView } from './core/board';
import type { BoardPush } from './shared/ipc';
import { bannerFor, focusOutcome, GONE_TEXT, rowModel, STATE_ICON } from './view';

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
