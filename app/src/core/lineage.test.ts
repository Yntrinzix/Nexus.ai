import { describe, expect, it } from 'vitest';
import {
  branchesOf,
  chainOf,
  childOf,
  type Ledger,
  labelOf,
  parseLedger,
  prune,
  remember,
  sameLedger,
} from './lineage';
import type { SessionRecord } from './record';

const record = (sessionId: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  agent: 'cortex',
  sessionId,
  cwd: '/r',
  repo: 'r',
  branch: '',
  ticket: '',
  title: `title-${sessionId}`,
  state: 'idle',
  waitingFor: '',
  tty: '',
  termSessionId: '',
  started: 0,
  updated: 0,
  ...over,
});

const entry = (parentId?: string, seen = 1) => ({
  agent: 'cortex',
  title: '',
  cwd: '/r',
  ...(parentId ? { parentId } : {}),
  seen,
});

describe('lineage', () => {
  it('remembers sessions and their parent; a known parent is never rewritten', () => {
    let ledger: Ledger = {};
    ledger = remember(ledger, record('a'), 1);
    ledger = remember(ledger, record('b', { previousSessionId: 'a' }), 2);
    ledger = remember(ledger, record('b', { previousSessionId: 'zzz', title: '' }), 3);
    expect(ledger.b).toEqual({
      agent: 'cortex',
      title: 'title-b',
      cwd: '/r',
      parentId: 'a',
      kind: 'continue',
      seen: 3,
      since: 2,
    });
    expect(remember(ledger, record('proc-cortex-9'), 4)).toBe(ledger);
  });

  it('walks the whole chain, nearest first, and survives cycles', () => {
    const ledger: Ledger = { c: entry('b'), b: entry('a'), a: entry() };
    expect(chainOf(ledger, 'c')).toEqual(['b', 'a']);
    expect(chainOf({ x: entry('y'), y: entry('x') }, 'x')).toEqual(['y']);
    expect(chainOf(ledger, 'unknown')).toEqual([]);
  });

  it('finds the newest child, and labels by title or short id', () => {
    const ledger: Ledger = {
      a: { ...entry(), title: 'Auth mock' },
      b: entry('a', 2),
      c: entry('a', 5),
    };
    expect(childOf(ledger, 'a')).toBe('c');
    expect(childOf(ledger, 'c')).toBeUndefined();
    expect(labelOf(ledger, 'a')).toBe('Auth mock');
    expect(labelOf(ledger, '125ef8fc-afd7')).toBe('125ef8fc');
  });

  it('prunes to the newest entries but keeps their ancestors', () => {
    const ledger: Ledger = {
      old: entry(undefined, 1),
      mid: entry('old', 2),
      new: entry('mid', 9),
      x: entry(undefined, 3),
    };
    const kept = prune(ledger, 1);
    expect(Object.keys(kept).sort()).toEqual(['mid', 'new', 'old']);
    expect(prune(ledger, 10)).toBe(ledger);
  });

  it('parses defensively, dropping bad entries and self-parents', () => {
    const parsed = parseLedger(
      JSON.stringify({
        ok: { agent: 'copilot', title: 't', cwd: '/r', parentId: 'p', seen: 4 },
        '../bad': { agent: 'x' },
        self: { parentId: 'self', seen: 'nope' },
        junk: 5,
      }),
    );
    expect(parsed).toEqual({
      ok: { agent: 'copilot', title: 't', cwd: '/r', parentId: 'p', kind: 'continue', seen: 4 },
      self: { agent: '', title: '', cwd: '', seen: 0 },
    });
    expect(parseLedger('{')).toEqual({});
    expect(parseLedger('[]')).toEqual({});
  });

  it('tells branches from continuations, keeps the first kind, and lists branches oldest first', () => {
    let ledger: Ledger = {};
    ledger = remember(ledger, record('b1', { previousSessionId: 'a', linkKind: 'branch' }), 1);
    ledger = remember(ledger, record('c', { previousSessionId: 'a' }), 2);
    ledger = remember(ledger, record('b2', { previousSessionId: 'a', linkKind: 'branch' }), 3);
    ledger = remember(ledger, record('b1', { previousSessionId: 'a' }), 4);
    expect(ledger.b1?.kind).toBe('branch');
    expect(branchesOf(ledger, 'a')).toEqual(['b1', 'b2']);
    expect(childOf(ledger, 'a')).toBe('c');
    expect(parseLedger(JSON.stringify({ x: { parentId: 'a', kind: 'branch' } })).x?.kind).toBe(
      'branch',
    );
  });

  it('compares ledgers ignoring last-seen times', () => {
    expect(sameLedger({ a: entry(undefined, 1) }, { a: entry(undefined, 9) })).toBe(true);
    expect(sameLedger({ a: entry() }, { a: entry('p') })).toBe(false);
  });
});
