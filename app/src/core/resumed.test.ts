import { describe, expect, it } from 'vitest';
import { derive } from './board';
import type { SessionRecord } from './record';
import { applyResumed, EXPIRY_MS, expiredDead } from './resumed';

const NOW = 100 * 24 * 3600_000;

const rec = (id: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  agent: 'cortex',
  sessionId: id,
  cwd: '/w',
  repo: 'w',
  branch: 'main',
  ticket: '',
  title: 't',
  state: 'needs-you',
  waitingFor: 'Approve?',
  needsYouSince: NOW - 5000,
  stateSince: NOW - 5000,
  tty: '',
  termSessionId: '',
  started: 1,
  updated: NOW - 4000,
  ...over,
});

describe('expiredDead', () => {
  it('AC11: a dead record older than the expiry is returned; fresh or live ones are not', () => {
    const old = rec('old', { updated: NOW - EXPIRY_MS - 1 });
    const recent = rec('recent', { updated: NOW - 1000 });
    const oldButLive = rec('live', { updated: NOW - EXPIRY_MS - 1 });
    const gone = new Set(['old', 'recent']);
    expect(expiredDead([old, recent, oldButLive], gone, NOW).map((r) => r.sessionId)).toEqual([
      'old',
    ]);
  });

  it('AC11: process-only and Overlord records are never expired', () => {
    const proc = rec('proc-cortex-1', { updated: 1, source: 'process' });
    const overlord = rec('o', { updated: 1, role: 'overlord' });
    expect(expiredDead([proc, overlord], new Set(['proc-cortex-1', 'o']), NOW)).toEqual([]);
  });

  it('AC11: the expiry is 14 days', () => {
    expect(EXPIRY_MS).toBe(14 * 24 * 3600_000);
  });
});

describe('applyResumed', () => {
  it('AC13: a record not yet rewritten by the resumed session starts fresh', () => {
    const out = applyResumed(rec('a'), NOW - 1000);
    expect(out).toMatchObject({ state: 'idle', waitingFor: '', resumedAt: NOW - 1000 });
    expect(out.needsYouSince).toBeUndefined();
    expect(out.stateSince).toBeUndefined();
  });

  it('AC13: once the resumed session writes its own record, its state is kept; the label stays', () => {
    const rewritten = rec('a', { state: 'thinking', waitingFor: '', updated: NOW - 100 });
    expect(applyResumed(rewritten, NOW - 1000)).toMatchObject({
      state: 'thinking',
      resumedAt: NOW - 1000,
    });
  });

  it('AC13: a session never resumed from Nexus is untouched', () => {
    const r = rec('a');
    expect(applyResumed(r, undefined)).toBe(r);
  });

  it('AC13: the board row carries a "resumed" age', () => {
    const resumed = applyResumed(rec('a', { tty: '' }), NOW - 4 * 60_000);
    const { rows } = derive([resumed], NOW, {
      staleMs: 1e9,
      dismissed: {},
      goneIds: new Set(),
    });
    expect(rows[0]?.resumedAgo).toBe('4m');
    const plain = derive([rec('b')], NOW, { staleMs: 1e9, dismissed: {}, goneIds: new Set() });
    expect(plain.rows[0]?.resumedAgo).toBe('');
  });
});
