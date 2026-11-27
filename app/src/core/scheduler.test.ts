import { describe, expect, it } from 'vitest';
import { type NotifyInput, NotifyScheduler } from './scheduler';

const T0 = 1_795_000_000_000;
const S = 1000;
const ny = (id: string, since: number, over: Partial<NotifyInput> = {}): NotifyInput => ({
  id,
  state: 'needs-you',
  needsYouSince: since,
  ...over,
});
const thinking = (id: string): NotifyInput => ({ id, state: 'thinking' });
const live = { initial: false };

const started = (inputs: NotifyInput[] = [thinking('a')]) => {
  const s = new NotifyScheduler();
  s.observe(inputs, T0, { initial: true });
  return s;
};

describe('NotifyScheduler', () => {
  // Risk: launching the app spams a notification for every already-waiting session.
  it('AC20: initial scan seeds without notifying, and re-reads with same needsYouSince stay quiet', () => {
    const s = started([ny('a', T0 - 60 * S), ny('b', T0 - 5 * S)]);
    expect(s.due(T0 + 10 * S)).toEqual([]);
    s.observe([ny('a', T0 - 60 * S), ny('b', T0 - 5 * S)], T0 + 11 * S, live);
    expect(s.due(T0 + 20 * S)).toEqual([]);
  });

  // Risk: the user is never told an agent is blocked on them.
  it('AC19: entry held 3 s → exactly one notification, not before', () => {
    const s = started();
    s.observe([ny('a', T0 + S)], T0 + S, live);
    expect(s.due(T0 + S + 2999)).toEqual([]);
    expect(s.due(T0 + 4 * S)).toEqual(['a']);
    expect(s.due(T0 + 60 * S)).toEqual([]);
  });

  it('AC19: a new record first seen as needs-you after startup notifies', () => {
    const s = started([]);
    s.observe([ny('n', T0 + S)], T0 + S, live);
    expect(s.due(T0 + 4 * S)).toEqual(['n']);
  });

  // Risk: auto-approved permission prompts flash a notification for nothing.
  it('AC19: leave at 2 s → nothing fires and nothing to close', () => {
    const s = started();
    s.observe([ny('a', T0)], T0, live);
    s.observe([thinking('a')], T0 + 2 * S, live);
    expect(s.due(T0 + 10 * S)).toEqual([]);
    expect(s.closeIds()).toEqual([]);
  });

  // Risk: five prompts in one turn produce five notifications.
  it('AC19: several transitions inside the window → one notification', () => {
    const s = started();
    for (let i = 0; i < 5; i++) {
      s.observe([ny('a', T0 + i * 400)], T0 + i * 400, live);
      s.observe([thinking('a')], T0 + i * 400 + 200, live);
    }
    s.observe([ny('a', T0 + 2100)], T0 + 2100, live);
    expect(s.due(T0 + 2100 + 3 * S)).toEqual(['a']);
    expect(s.due(T0 + 30 * S)).toEqual([]);
  });

  // Risk: a stale notification stays in Notification Center after the user answered.
  it('AC22: leave after firing → id in closeIds once', () => {
    const s = started();
    s.observe([ny('a', T0)], T0, live);
    expect(s.due(T0 + 3 * S)).toEqual(['a']);
    s.observe([thinking('a')], T0 + 5 * S, live);
    expect(s.closeIds()).toEqual(['a']);
    expect(s.closeIds()).toEqual([]);
  });

  // Risk: a second question in the same needs-you stretch goes unannounced.
  it('AC19/AC22: needsYouSince change → closes old, schedules one new', () => {
    const s = started();
    s.observe([ny('a', T0)], T0, live);
    s.due(T0 + 3 * S);
    s.observe([ny('a', T0 + 10 * S)], T0 + 10 * S, live);
    expect(s.closeIds()).toEqual(['a']);
    expect(s.due(T0 + 13 * S)).toEqual(['a']);
  });

  // Risk: waking the laptop bursts notifications for everything that changed while asleep.
  it('AC20: resume scan treated as initial → 0 notifications', () => {
    const s = started();
    s.observe([ny('a', T0 + 3600 * S), ny('b', T0 + 3601 * S)], T0 + 3700 * S, { initial: true });
    expect(s.due(T0 + 3800 * S)).toEqual([]);
  });

  // Risk: a dead session keeps a pending or delivered notification alive.
  it('AC10/NEW-1: gone counts as leave (pending cancelled, delivered closed)', () => {
    const s = started([thinking('a'), thinking('b')]);
    s.observe([ny('a', T0), ny('b', T0)], T0, live);
    s.due(T0 + 3 * S);
    s.observe([ny('a', T0, { gone: true }), ny('b', T0)], T0 + 4 * S, live);
    expect(s.closeIds()).toEqual(['a']);

    const p = started();
    p.observe([ny('a', T0)], T0, live);
    p.observe([ny('a', T0, { gone: true })], T0 + S, live);
    expect(p.due(T0 + 10 * S)).toEqual([]);
  });

  it('AC22: record deleted after firing → closed', () => {
    const s = started();
    s.observe([ny('a', T0)], T0, live);
    s.due(T0 + 3 * S);
    s.observe([], T0 + 5 * S, live);
    expect(s.closeIds()).toEqual(['a']);
  });

  // Risk: a notification scheduled just before sleep fires as a burst after wake.
  it('AC20/QA-T2-003: pending entry before sleep is cancelled by post-wake initial scan', () => {
    const s = started();
    s.observe([ny('a', T0 + S)], T0 + S, live);
    s.observe([ny('a', T0 + S)], T0 + 3600 * S, { initial: true });
    expect(s.due(T0 + 3700 * S)).toEqual([]);
  });

  // Risk: an outdated delivered notification lingers, or wake re-announces it.
  it('AC20/QA-T2-003: delivered, needsYouSince changed during sleep → closed, nothing new', () => {
    const s = started();
    s.observe([ny('a', T0)], T0, live);
    expect(s.due(T0 + 3 * S)).toEqual(['a']);
    s.observe([ny('a', T0 + 1000 * S)], T0 + 3600 * S, { initial: true });
    expect(s.closeIds()).toEqual(['a']);
    expect(s.due(T0 + 3700 * S)).toEqual([]);
  });

  // Risk: a flaky liveness probe (gone→alive) re-notifies the same question.
  it('QA-T2-006: gone→alive with same needsYouSince → no new notification', () => {
    const s = started();
    s.observe([ny('a', T0)], T0, live);
    s.due(T0 + 3 * S);
    s.observe([ny('a', T0, { gone: true })], T0 + 4 * S, live);
    s.observe([ny('a', T0)], T0 + 5 * S, live);
    expect(s.due(T0 + 20 * S)).toEqual([]);
  });

  it('QA-T2-006: gone→alive with a new needsYouSince → notifies', () => {
    const s = started();
    s.observe([ny('a', T0)], T0, live);
    s.due(T0 + 3 * S);
    s.observe([ny('a', T0, { gone: true })], T0 + 4 * S, live);
    s.observe([ny('a', T0 + 5 * S)], T0 + 5 * S, live);
    expect(s.due(T0 + 8 * S)).toEqual(['a']);
  });
});
