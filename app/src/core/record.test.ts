import { describe, expect, it } from 'vitest';
import { parseRecord } from './record';

const ID = 'bebca2ab-14bb-4e03-b7c8-ce391f5f5df0';
const NOW = 1_795_000_000_000;

// Shape matches what hooks/status.py writes (ms timestamps, needsYouSince only while needs-you).
const hookRecord = (over: Record<string, unknown> = {}) => ({
  agent: 'cortex',
  sessionId: ID,
  cwd: '/tmp/nexus-fixture',
  repo: 'nexus',
  branch: 'main',
  ticket: '',
  title: '',
  tty: '/dev/ttys004',
  termSessionId: 'w0t0p0:ABC',
  pid: 4242,
  started: NOW - 60_000,
  state: 'needs-you',
  waitingFor: 'Which colour do you prefer?',
  needsYouSince: NOW,
  updated: NOW,
  ...over,
});
const parse = (rec: unknown, name = `${ID}.json`) => parseRecord(name, JSON.stringify(rec));

describe('parseRecord', () => {
  // Risk: real hook output is rejected, so the board stays empty for every session.
  it('AC5: accepts a record as written by status.py', () => {
    const r = parse(hookRecord());
    expect(r).toMatchObject({
      sessionId: ID,
      state: 'needs-you',
      needsYouSince: NOW,
      tty: '/dev/ttys004',
      pid: 4242,
      updated: NOW,
    });
  });

  // Risk: a half-written or corrupt file crashes the watcher or renders a junk row.
  it.each([
    ['empty', ''],
    ['truncated', '{"sessionId":"abc","sta'],
    ['array', '[]'],
    ['null', 'null'],
    ['number', '42'],
  ])('AC3: invalid JSON (%s) → null', (_, text) => {
    expect(parseRecord(`${ID}.json`, text)).toBeNull();
  });

  // Risk: a record missing its identity or state produces an unaddressable row.
  it.each([
    ['missing sessionId', { sessionId: undefined }],
    ['empty sessionId', { sessionId: '' }],
    ['numeric sessionId', { sessionId: 7 }],
    ['missing state', { state: undefined }],
    ['non-string state', { state: 3 }],
  ])('AC3: %s → null', (_, over) => {
    expect(parse(hookRecord(over))).toBeNull();
  });

  // Risk: a file named for one session spoofs another (focus/dismiss hit the wrong tab).
  it('AC3: sessionId/filename mismatch → null', () => {
    expect(parse(hookRecord(), 'other.json')).toBeNull();
    expect(parse(hookRecord(), `${ID}.json.tmp`)).toBeNull();
    expect(parse(hookRecord(), ID)).toBeNull();
  });

  // Risk: hook's own temp file (".<id>.tmp") gets parsed as a second session.
  it('AC3: hook tmp/dotfile names are not accepted as the record', () => {
    expect(parse(hookRecord(), `.${ID}.tmp`)).toBeNull();
    expect(parse(hookRecord(), `.${ID}.json`)).toBeNull();
  });

  // Risk: a newer hook version with a new state breaks parsing on older apps.
  it('AC5: unknown state → idle; unknown extra fields ignored', () => {
    const r = parse(hookRecord({ state: 'weird', futureField: { x: 1 } }));
    expect(r?.state).toBe('idle');
    expect(r).not.toHaveProperty('futureField');
  });

  // Risk: a crafted tty string is passed to AppleScript → command injection.
  it.each([
    '/dev/ttys1" & x',
    '/dev/ttys',
    '/dev/ttys12345',
    '/dev/tty',
    '/dev/ttys004\n',
    ' /dev/ttys004',
    '/dev/ttysa1',
    '../dev/ttys001',
  ])('AC5: tty %j is blanked', (tty) => {
    expect(parse(hookRecord({ tty }))?.tty).toBe('');
  });

  it.each(['/dev/ttys0', '/dev/ttys9999'])('AC5: tty %j is kept', (tty) => {
    expect(parse(hookRecord({ tty }))?.tty).toBe(tty);
  });

  // Risk: garbage typed fields leak into rendering/sorting (NaN ages, "[object Object]" labels).
  it('AC5: wrongly typed optional fields degrade to safe defaults', () => {
    const r = parse(
      hookRecord({ title: { a: 1 }, tty: 5, pid: 'x', needsYouSince: 'soon', updated: null }),
    );
    expect(r).not.toBeNull();
    expect(r?.title).toBe('');
    expect(r?.tty).toBe('');
    expect(r?.pid).toBeUndefined();
    expect(r?.needsYouSince).toBeUndefined();
    expect(Number.isFinite(r?.updated)).toBe(true);
  });
});

describe('parseRecord stateSince', () => {
  const base = { sessionId: 's', state: 'thinking', updated: 2 };
  it('keeps a numeric stateSince', () => {
    expect(parseRecord('s.json', JSON.stringify({ ...base, stateSince: 1 }))?.stateSince).toBe(1);
  });
  it.each(['"1"', 'null', '[]'])('drops a non-numeric stateSince %s', (value) => {
    const text = JSON.stringify(base).replace('}', `,"stateSince":${value}}`);
    expect(parseRecord('s.json', text)).not.toHaveProperty('stateSince');
  });
});

describe('role (Round 3)', () => {
  it('AC70: keeps role "overlord" from the hook', () => {
    expect(parse(hookRecord({ role: 'overlord', title: 'Overlord' }))?.role).toBe('overlord');
  });

  it.each(['Overlord', 'admin', '', 1, null, ['overlord'], { role: 'overlord' }])(
    'AC70: ignores a malformed role %j',
    (role) => {
      expect(parse(hookRecord({ role }))).not.toHaveProperty('role');
    },
  );
});

describe('headless (AC2)', () => {
  it('AC2: keeps headless: true from the hook', () => {
    expect(parse(hookRecord({ headless: true }))?.headless).toBe(true);
  });

  it.each(['true', 1, null, false, []])('AC2: ignores a malformed headless %j', (headless) => {
    expect(parse(hookRecord({ headless }))).not.toHaveProperty('headless');
  });
});
