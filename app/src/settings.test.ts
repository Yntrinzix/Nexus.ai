import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Bounds,
  defaultSettings,
  parseSettings,
  readSettings,
  type Settings,
  visibleBounds,
  writeSettings,
} from './settings';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

const DEFAULTS = {
  keepOnTop: false,
  notifyDetails: false,
  dismissed: {},
  titles: {},
  worktreeForks: true,
};

describe('parseSettings', () => {
  // Risk: a corrupt settings file crashes startup or turns Keep on Top on by accident
  it.each(['', '{', 'null', '[]', '42', '"x"', 'true'])(
    'AC17 non-object/bad JSON %j → defaults',
    (text) => {
      expect(parseSettings(text)).toEqual(DEFAULTS);
    },
  );

  // Risk: one bad field wipes every other saved preference
  it('AC17 wrong-typed fields fall back individually, valid ones survive', () => {
    const s = parseSettings(
      JSON.stringify({
        keepOnTop: 'yes',
        notifyDetails: true,
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        dismissed: 'nope',
      }),
    );
    expect(s).toEqual({
      keepOnTop: false,
      notifyDetails: true,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
      dismissed: {},
      titles: {},
      worktreeForks: true,
    });
  });

  // Risk: truthy non-booleans (1, "true") silently enable always-on-top / lock-screen details
  it.each([1, 'true', {}, []])('AC17/AC41 truthy non-boolean %j is not true', (v) => {
    const s = parseSettings(JSON.stringify({ keepOnTop: v, notifyDetails: v }));
    expect(s.keepOnTop).toBe(false);
    expect(s.notifyDetails).toBe(false);
  });

  // Risk: invalid bounds create a 0-size or NaN-positioned invisible window
  it.each([
    { x: 0, y: 0, width: 0, height: 300 },
    { x: 0, y: 0, width: 400, height: -1 },
    { x: '0', y: 0, width: 400, height: 300 },
    { x: 0, y: 0, width: 400 },
    [0, 0, 400, 300],
  ])('AC18 invalid bounds %j dropped', (bounds) => {
    expect(parseSettings(JSON.stringify({ bounds }))).not.toHaveProperty('bounds');
  });

  // Risk: a branch lands in the shared checkout because a missing or odd value turned worktrees off.
  it.each([
    [undefined, true],
    ['no', true],
    [0, true],
    [true, true],
    [false, false],
  ])('worktreeForks %j → %j (only an explicit false opts out)', (value, expected) => {
    expect(parseSettings(JSON.stringify({ worktreeForks: value })).worktreeForks).toBe(expected);
  });

  // Risk: unknown keys leak into the settings object pushed to the renderer
  it('AC17 unknown keys are ignored', () => {
    const s = parseSettings(
      JSON.stringify({ evil: 1, keepOnTop: true, __proto__: { polluted: true } }),
    );
    expect(Object.keys(s).sort()).toEqual([
      'dismissed',
      'keepOnTop',
      'notifyDetails',
      'titles',
      'worktreeForks',
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  // Risk: dismissed rows reappear (or wrong rows hide) after restart
  it('AC40 dismissed map keeps valid keys incl. needsYouSince null, drops bad ones', () => {
    const s = parseSettings(
      JSON.stringify({
        dismissed: {
          a: { state: 'needs-you', needsYouSince: 123 },
          b: { state: 'done', needsYouSince: null },
          c: { state: 'bogus', needsYouSince: 1 },
          d: { state: 'done', needsYouSince: '1' },
          e: { state: 'done' },
          '../x': { state: 'done', needsYouSince: null },
          f: 'done',
        },
      }),
    );
    expect(s.dismissed).toEqual({
      a: { state: 'needs-you', needsYouSince: 123 },
      b: { state: 'done', needsYouSince: null },
    });
  });

  // Risk: a __proto__ key in dismissed pollutes prototypes or survives as an entry
  it('AC40 hostile dismissed ids (__proto__, constructor) do not pollute', () => {
    const s = parseSettings(
      '{"dismissed":{"__proto__":{"state":"done","needsYouSince":null},"constructor":{"state":"x"}}}',
    );
    expect(Object.getPrototypeOf(s.dismissed)).toBe(Object.prototype);
    expect(Object.hasOwn(s.dismissed, 'constructor')).toBe(false);
    // '__proto__' is a valid sessionId shape (AC32); it may survive only as an own data key
    expect(Object.getOwnPropertyDescriptor(s.dismissed, '__proto__')?.value).toEqual({
      state: 'done',
      needsYouSince: null,
    });
    expect(({} as Record<string, unknown>).state).toBeUndefined();
  });

  // Risk: needsYouSince null becomes undefined/0 on round-trip so dismissal never matches again
  it('AC40 round-trip through JSON preserves needsYouSince null', () => {
    const s: Settings = {
      ...defaultSettings(),
      dismissed: { a: { state: 'idle', needsYouSince: null } },
    };
    expect(parseSettings(JSON.stringify(s))).toEqual(s);
  });
});

describe('readSettings / writeSettings', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nexus-settings-'));
    file = join(dir, 'settings.json');
    vi.mocked(fs.writeFileSync).mockClear();
    vi.mocked(fs.renameSync).mockClear();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Risk: first-run hint never shows, or shows on every launch
  it('AC17 missing file → defaults and firstRun true', () => {
    expect(readSettings(file)).toEqual({ settings: DEFAULTS, firstRun: true });
  });

  // Risk: corrupt file treated as first run re-shows onboarding, or crashes
  it('AC17 corrupt file → defaults and firstRun false', () => {
    writeFileSync(file, '{not json');
    expect(readSettings(file)).toEqual({ settings: DEFAULTS, firstRun: false });
  });

  // Risk: unreadable path (directory) throws at startup
  it('AC17 unreadable path → defaults, not first run, no throw', () => {
    mkdirSync(file);
    expect(readSettings(file)).toEqual({ settings: DEFAULTS, firstRun: false });
  });

  // Risk: crash mid-write leaves a truncated settings file; other users can read dismiss state
  it('AC17 write goes through tmp + rename, mode 0600, no leftover tmp, round-trips', () => {
    const s: Settings = {
      keepOnTop: true,
      notifyDetails: false,
      bounds: { x: 10, y: 20, width: 500, height: 400 },
      dismissed: { a: { state: 'needs-you', needsYouSince: null } },
      titles: { a: 'My name' },
      worktreeForks: false,
    };
    writeSettings(file, s);
    const call = vi.mocked(fs.writeFileSync).mock.calls[0];
    expect(call).toBeDefined();
    const tmp = call?.[0];
    if (typeof tmp !== 'string') throw new Error('writeFileSync not called with a string path');
    expect(tmp).not.toBe(file);
    expect(tmp.startsWith(join(dir, 'settings.json.'))).toBe(true);
    expect(vi.mocked(fs.renameSync)).toHaveBeenCalledWith(tmp, file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(['settings.json']);
    expect(readSettings(file)).toEqual({ settings: s, firstRun: false });
  });

  // Risk: a failed rename leaves stray tmp files accumulating in userData
  it('AC17 failed rename throws and removes the tmp file', () => {
    mkdirSync(file);
    writeFileSync(join(file, 'x'), '');
    expect(() => writeSettings(file, defaultSettings())).toThrow();
    expect(readdirSync(dir)).toEqual(['settings.json']);
  });
});

describe('visibleBounds', () => {
  const main: Bounds = { x: 0, y: 25, width: 1440, height: 875 };
  const right: Bounds = { x: 1440, y: 0, width: 1920, height: 1080 };

  // Risk: window restored on a disconnected monitor is unreachable
  it('AC18 undefined in → undefined', () => {
    expect(visibleBounds(undefined, [main])).toBeUndefined();
  });

  it('AC18 fully on-screen bounds kept', () => {
    const b = { x: 100, y: 100, width: 400, height: 300 };
    expect(visibleBounds(b, [main])).toEqual(b);
  });

  it('AC18 fully off-screen → undefined', () => {
    expect(visibleBounds({ x: 5000, y: 5000, width: 400, height: 300 }, [main])).toBeUndefined();
  });

  it('AC18 less than 50px visible → undefined; exactly 50px kept', () => {
    expect(visibleBounds({ x: 1391, y: 100, width: 400, height: 300 }, [main])).toBeUndefined();
    expect(visibleBounds({ x: 1390, y: 100, width: 400, height: 300 }, [main])).toBeDefined();
    expect(visibleBounds({ x: 100, y: -276, width: 400, height: 300 }, [main])).toBeUndefined();
  });

  it('AC18 multi-display: bounds on secondary display kept, dropped when display gone', () => {
    const b = { x: 2000, y: 100, width: 400, height: 300 };
    expect(visibleBounds(b, [main, right])).toEqual(b);
    expect(visibleBounds(b, [main])).toBeUndefined();
  });

  it('AC18 no displays → undefined', () => {
    expect(visibleBounds({ x: 0, y: 0, width: 400, height: 300 }, [])).toBeUndefined();
  });
});

describe('titles', () => {
  // Risk: a hand-edited or hostile settings file injects ids or multi-line titles.
  it('keeps clean titles for valid ids and drops the rest', () => {
    const parsed = parseSettings(
      JSON.stringify({
        titles: { a: '  Fix\nlogin  ', '../x': 'bad id', b: 42, c: '   ', d: 'x'.repeat(200) },
      }),
    );
    expect(parsed.titles).toEqual({ a: 'Fix login', d: 'x'.repeat(80) });
    expect(parseSettings('{"titles": []}').titles).toEqual({});
  });
});
