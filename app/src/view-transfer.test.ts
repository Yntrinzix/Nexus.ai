/**
 * RED: AC7 at the model level. Assumed: RowView.owned: boolean (set by derive from
 * BoardSettings.ownedIds) and RowModel.canTransfer.
 */
import { describe, expect, it } from 'vitest';
import { type BoardSettings, derive, type RowView } from './core/board';
import type { SessionRecord } from './core/record';
import { rowModel } from './view';

const NOW = 1_795_000_000_000;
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
  tty: '/dev/ttys004',
  termSessionId: '',
  started: NOW - 3_600_000,
  updated: NOW,
  ...over,
});
const settings = (over: Partial<BoardSettings> = {}): BoardSettings => ({
  staleMs: 30 * 60_000,
  dismissed: {},
  goneIds: new Set(),
  ...over,
});

describe('derive marks owned rows', () => {
  it('AC7: a row is owned exactly when its id is in ownedIds', () => {
    const { rows } = derive(
      [rec('a'), rec('b')],
      NOW,
      settings({ ownedIds: new Set(['a']) } as never),
    );
    const byId = Object.fromEntries(
      rows.map((r) => [r.id, (r as RowView & { owned?: boolean }).owned]),
    );
    expect(byId).toEqual({ a: true, b: false });
  });
});

describe('rowModel.canTransfer', () => {
  const row = (over: Record<string, unknown> = {}): RowView =>
    ({
      id: 'abc12345-0000',
      agent: 'cortex',
      repo: 'r',
      label: 'x',
      waitingFor: '',
      state: 'idle',
      gone: false,
      age: '1m',
      tty: '/dev/ttys001',
      updated: 1,
      cwd: '/r',
      branch: '',
      ticket: '',
      source: 'hook',
      guess: false,
      resume: 'cortex --resume abc',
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
    }) as RowView;
  const can = (over: Record<string, unknown> = {}) =>
    (rowModel(row(over), new Set()) as { canTransfer?: boolean }).canTransfer;

  it('AC7: a live Terminal.app session with a Nexus record can transfer', () => {
    expect(can()).toBe(true);
  });
  it.each(['idle', 'needs-you', 'thinking'])(
    'AC7/AC8: stays offered when %s (busy asks later)',
    (state) => {
      expect(can({ state })).toBe(true);
    },
  );
  it('AC7: an owned card has no Transfer', () => expect(can({ owned: true })).toBe(false));
  it('AC7: a card whose tab is gone has no Transfer', () =>
    expect(can({ gone: true })).toBe(false));
  it('AC7: a card with no tty has no Transfer', () => expect(can({ tty: '' })).toBe(false));
  it('AC7: a process-only row (no Nexus record) has no Transfer', () => {
    expect(can({ source: 'process', id: 'proc-cortex-9' })).toBe(false);
  });
  it('AC7: an unknown agent has no Transfer', () => expect(can({ agent: 'claude' })).toBe(false));
});
