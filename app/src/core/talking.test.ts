import { describe, expect, it } from 'vitest';
import { flowClass, TALK_WINDOW_MS, talkingOf } from './talking';

const NOW = 1_000_000;
const thread = (over: Record<string, unknown> = {}) => ({
  id: 't-aaaaaa',
  members: ['x', 'y'],
  state: 'open',
  log: [{ seq: 1, from: 'x', at: NOW - 1000, text: 'private body' }],
  ...over,
});

describe('talkingOf', () => {
  it('AC17: an open thread with a recent message is talking, from the last sender', () => {
    expect(talkingOf([thread()], NOW)).toEqual([{ from: 'x', to: 'y', at: NOW - 1000 }]);
  });

  it('AC17: the direction follows the latest message', () => {
    const log = [
      { seq: 1, from: 'x', at: NOW - 5000 },
      { seq: 2, from: 'y', at: NOW - 1000 },
    ];
    expect(talkingOf([thread({ log })], NOW)[0]).toMatchObject({ from: 'y', to: 'x' });
  });

  it('AC18: quiet, closed or malformed threads are not talking', () => {
    const old = [{ seq: 1, from: 'x', at: NOW - TALK_WINDOW_MS - 1 }];
    expect(talkingOf([thread({ log: old })], NOW)).toEqual([]);
    expect(talkingOf([thread({ state: 'closed' })], NOW)).toEqual([]);
    expect(talkingOf([thread({ members: ['x'] })], NOW)).toEqual([]);
    expect(talkingOf([thread({ log: [{ from: 'z', at: NOW }] })], NOW)).toEqual([]);
    expect(talkingOf([null, 5, {}], NOW)).toEqual([]);
  });

  it('AC18: never carries a message body', () => {
    expect(JSON.stringify(talkingOf([thread()], NOW))).not.toContain('private body');
  });
});

describe('flowClass', () => {
  it('AC19: flows forward when the sender is the edge source, else reversed', () => {
    expect(flowClass('x', 'x')).toBe('talk-fwd');
    expect(flowClass('y', 'x')).toBe('talk-rev');
  });
});
