import { describe, expect, it } from 'vitest';
import {
  decideWake,
  isSafeNudge,
  MAX_NUDGES,
  pendingWake,
  RETRY_MS,
  SETTLE_MS,
  type ThreadFacts,
  USER_IDLE_MS,
  WAKE_PREFIX,
  wakeText,
} from './wake';

const NOW = 1_000_000;
const base = {
  session: { state: 'done', waitingFor: '', updated: NOW - SETTLE_MS - 1 },
  pendingSeq: 3,
  userIdleMs: USER_IDLE_MS + 1,
  now: NOW,
};

describe('AC13 decideWake', () => {
  it('sends to an idle or finished agent with a message waiting', () => {
    expect(decideWake(base)).toBe('send');
    expect(decideWake({ ...base, session: { ...base.session, state: 'idle' } })).toBe('send');
  });

  it('skips when nothing waits', () => {
    expect(decideWake({ ...base, pendingSeq: null })).toBe('skip');
  });

  it('waits while the agent is mid-turn, asking, loading, or Archangel typed recently', () => {
    for (const state of ['thinking', 'needs-you', 'error'])
      expect(decideWake({ ...base, session: { ...base.session, state } })).toBe('wait');
    expect(decideWake({ ...base, session: { ...base.session, waitingFor: 'Bash' } })).toBe('wait');
    expect(decideWake({ ...base, session: { ...base.session, updated: NOW - 1000 } })).toBe('wait');
    expect(decideWake({ ...base, userIdleMs: USER_IDLE_MS - 1 })).toBe('wait');
  });

  it('retries a message that was not picked up, at most MAX_NUDGES times, then gives up', () => {
    const last = (count: number, ago: number) => ({ at: NOW - ago, count, seq: 3 });
    expect(decideWake({ ...base, last: last(1, RETRY_MS - 1) })).toBe('wait');
    expect(decideWake({ ...base, last: last(1, RETRY_MS + 1) })).toBe('send');
    expect(decideWake({ ...base, last: last(MAX_NUDGES, RETRY_MS + 1) })).toBe('gave-up');
    expect(decideWake({ ...base, last: { at: NOW - 1, count: MAX_NUDGES, seq: 2 } })).toBe('send'); // a newer message
  });
});

describe('AC14 pendingWake', () => {
  const open: ThreadFacts = { members: ['a', 'b'], state: 'open', wake: true };
  const threads = new Map([['t-aaaaaa', open]]);
  const note = (from: string, seq: number, thread = 't-aaaaaa') => ({ from, thread, seq });

  it('takes the newest message from the other member of an open thread', () => {
    expect(pendingWake('b', [note('a', 1), note('a', 2)], threads)).toEqual({
      seq: 2,
      thread: 't-aaaaaa',
    });
  });

  it('ignores outsiders, own messages, unknown threads, closed threads and wake=false', () => {
    expect(pendingWake('b', [note('x', 1)], threads)).toBeNull();
    expect(pendingWake('b', [note('b', 1)], threads)).toBeNull();
    expect(pendingWake('b', [note('a', 1, 't-bbbbbb')], threads)).toBeNull();
    expect(
      pendingWake('b', [note('a', 1)], new Map([['t-aaaaaa', { ...open, state: 'closed' }]])),
    ).toBeNull();
    expect(
      pendingWake('b', [note('a', 1)], new Map([['t-aaaaaa', { ...open, wake: false }]])),
    ).toBeNull();
    expect(pendingWake('c', [note('a', 1)], threads)).toBeNull();
  });
});

describe('AC15 the nudge', () => {
  it('is fixed printable text that the hook recognises as a wake', () => {
    const text = wakeText('t-0a1b2c');
    expect(isSafeNudge(text)).toBe(true);
    expect(WAKE_PREFIX.test(text)).toBe(true);
    expect(() => wakeText('t-0a1b2c; rm')).toThrow();
  });

  it('refuses control characters and long text', () => {
    expect(isSafeNudge('hi\nthere')).toBe(false);
    expect(isSafeNudge('\u001b[31m')).toBe(false);
    expect(isSafeNudge('x'.repeat(301))).toBe(false);
  });
});
