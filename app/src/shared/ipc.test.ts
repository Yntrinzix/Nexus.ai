import { describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../core/record';
import {
  AUTOMATION_SETTINGS_URL,
  badgeText,
  createIpcHandlers,
  type IpcDeps,
  isSessionId,
  isSettingKey,
  isTrustedSender,
  notificationContent,
  trayTitle,
} from './ipc';

const rec = (id: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  agent: 'cortex',
  sessionId: id,
  cwd: '/r',
  repo: 'nexus',
  branch: 'main',
  ticket: '',
  title: 'Secret plan title',
  state: 'needs-you',
  waitingFor: 'Approve rm -rf /prod?',
  needsYouSince: 1000,
  tty: '/dev/ttys004',
  termSessionId: '',
  started: 1,
  updated: 2,
  ...over,
});

describe('isSessionId', () => {
  // Risk: path traversal / injection via a sessionId reaching the filesystem or osascript
  it.each([
    '../x',
    '..',
    '.hidden',
    'a/b',
    'a\\b',
    '',
    'a b',
    'a;rm',
    'é',
    'x'.repeat(129),
    42,
    null,
    undefined,
    {},
    ['a'],
  ])('AC32 rejects %j', (v) => {
    expect(isSessionId(v)).toBe(false);
  });

  it.each(['abc', 'A-b_c.9', 'x'.repeat(128), '3f1c2e9a-1234-4bcd-9e0f-0123456789ab'])(
    'AC32 accepts %j',
    (v) => {
      expect(isSessionId(v)).toBe(true);
    },
  );
});

describe('isSettingKey', () => {
  // Risk: renderer writes arbitrary keys (bounds, dismissed, prototype) into settings
  it.each([
    'tabLabels',
    'bounds',
    'dismissed',
    '__proto__',
    'constructor',
    'toString',
    'KEEPONTOP',
    '',
    1,
    null,
  ])('AC32 rejects %j', (v) => {
    expect(isSettingKey(v)).toBe(false);
  });

  it.each(['keepOnTop', 'notifyDetails'])('AC32 accepts %j', (v) => {
    expect(isSettingKey(v)).toBe(true);
  });
});

describe('badgeText / trayTitle', () => {
  // Risk: Dock shows a "0" badge, training users to ignore it
  it('AC12 badge empty at 0, number otherwise', () => {
    expect(badgeText(0)).toBe('');
    expect(badgeText(1)).toBe('1');
    expect(badgeText(3)).toBe('3');
    expect(badgeText(120)).toBe('120');
  });

  it('AC13 tray ◯ at 0, 🔴N otherwise', () => {
    expect(trayTitle(0)).toBe('◯');
    expect(trayTitle(1)).toBe('🔴1');
    expect(trayTitle(3)).toBe('🔴3');
  });
});

describe('notificationContent', () => {
  // Risk: prompt text / titles shown on the lock screen by default
  it('AC41 default body is generic, never includes waitingFor or title', () => {
    const n = notificationContent(rec('a'), false);
    expect(n).toEqual({ title: 'nexus needs you', body: 'Open Nexus' });
    expect(JSON.stringify(n)).not.toContain('Approve');
    expect(JSON.stringify(n)).not.toContain('Secret');
  });

  it('AC41 notifyDetails true → body is waitingFor; title never carries record.title', () => {
    const n = notificationContent(rec('a'), true);
    expect(n).toEqual({ title: 'nexus needs you', body: 'Approve rm -rf /prod?' });
    expect(n.title).not.toContain('Secret');
  });

  it('AC41 notifyDetails true with empty waitingFor → generic body', () => {
    expect(notificationContent(rec('a', { waitingFor: '' }), true).body).toBe('Open Nexus');
  });

  // Risk: blank " needs you" title when repo is unknown
  it('AC41 empty repo falls back to a sessionId prefix', () => {
    expect(notificationContent(rec('abcdef0123456', { repo: '' }), false).title).toBe(
      'abcdef01 needs you',
    );
  });
});

describe('isTrustedSender', () => {
  const INDEX = 'file:///app/index.html';
  const mainFrame = { url: INDEX };
  const wc = { mainFrame };
  const win = { webContents: wc };

  // Risk: a subframe, other window or navigated page calls privileged IPC
  it('QA-T0-004 our main frame on index.html is trusted', () => {
    expect(isTrustedSender({ sender: wc, senderFrame: mainFrame }, win, INDEX)).toBe(true);
  });

  it('QA-T0-004 wrong sender → false', () => {
    const other = { mainFrame };
    expect(isTrustedSender({ sender: other, senderFrame: mainFrame }, win, INDEX)).toBe(false);
  });

  it('QA-T0-004 subframe → false', () => {
    expect(isTrustedSender({ sender: wc, senderFrame: { url: INDEX } }, win, INDEX)).toBe(false);
  });

  it('QA-T0-006 wrong URL → false', () => {
    const frame = { url: 'https://evil.example/index.html' };
    const w = { webContents: { mainFrame: frame } };
    expect(isTrustedSender({ sender: w.webContents, senderFrame: frame }, w, INDEX)).toBe(false);
  });

  it('QA-T0-004 null senderFrame or null window → false', () => {
    expect(isTrustedSender({ sender: wc, senderFrame: null }, win, INDEX)).toBe(false);
    expect(isTrustedSender({ sender: wc, senderFrame: mainFrame }, null, INDEX)).toBe(false);
  });
});

describe('createIpcHandlers', () => {
  const setup = (records: SessionRecord[] = [rec('a'), rec('notty', { tty: '' })]) => {
    const deps = {
      record: vi.fn((id: string) => records.find((r) => r.sessionId === id)),
      focus: vi.fn(async () => 'ok' as const),
      dismiss: vi.fn(),
      settings: vi.fn(() => ({ keepOnTop: false, notifyDetails: true, firstRun: false })),
      setSetting: vi.fn(),
    } satisfies IpcDeps;
    return { deps, h: createIpcHandlers(deps) };
  };

  // Risk: hostile ids reach the terminal adapter
  it.each(['../x', 42, null, undefined, {}, 'unknown'])(
    'AC32 focusSession(%j) → invalid, no focus',
    async (id) => {
      const { deps, h } = setup();
      expect(await h.focusSession(id)).toBe('invalid');
      expect(deps.focus).not.toHaveBeenCalled();
    },
  );

  it('AC32 hostile ids never reach record lookup', async () => {
    const { deps, h } = setup();
    await h.focusSession('../x');
    h.dismissSession('__proto__/..');
    expect(deps.record).not.toHaveBeenCalled();
  });

  it('AC22 known id focuses its tty', async () => {
    const { deps, h } = setup();
    expect(await h.focusSession('a')).toBe('ok');
    expect(deps.focus).toHaveBeenCalledWith('/dev/ttys004');
  });

  // Risk: focus('') targets an arbitrary Terminal tab
  it('AC22 record without tty → not-found without calling focus', async () => {
    const { deps, h } = setup();
    expect(await h.focusSession('notty')).toBe('not-found');
    expect(deps.focus).not.toHaveBeenCalled();
  });

  // Risk: a gone session's reused tty focuses the wrong Terminal tab.
  it('X2-002 AC24: isGone(id) true → not-found, focus NOT called', async () => {
    const { deps } = setup();
    const isGone = vi.fn((id: string) => id === 'a');
    const h = createIpcHandlers({ ...deps, isGone });
    expect(await h.focusSession('a')).toBe('not-found');
    expect(isGone).toHaveBeenCalledWith('a');
    expect(deps.focus).not.toHaveBeenCalled();
  });

  it('X2-002 AC24: isGone false → focus called', async () => {
    const { deps } = setup();
    const h = createIpcHandlers({ ...deps, isGone: () => false });
    expect(await h.focusSession('a')).toBe('ok');
    expect(deps.focus).toHaveBeenCalledWith('/dev/ttys004');
  });

  // Risk: callers without isGone stop being able to focus at all.
  it('X2-002 AC24: isGone omitted → focus called (backwards compatible)', async () => {
    const { deps, h } = setup();
    expect(await h.focusSession('a')).toBe('ok');
    expect(deps.focus).toHaveBeenCalledTimes(1);
  });

  it.each(['../x', 42, 'unknown', null])('AC32 dismissSession(%j) → false, no dismiss', (id) => {
    const { deps, h } = setup();
    expect(h.dismissSession(id)).toBe(false);
    expect(deps.dismiss).not.toHaveBeenCalled();
  });

  // Risk: dismissal keyed wrongly so the row reappears or never returns on new needs-you
  it('AC40 dismissSession stores (state, needsYouSince) key; missing since → null', () => {
    const noSince = rec('b', { state: 'done' });
    delete noSince.needsYouSince;
    const { deps, h } = setup([rec('a'), noSince]);
    expect(h.dismissSession('a')).toBe(true);
    expect(h.dismissSession('b')).toBe(true);
    expect(deps.dismiss).toHaveBeenNthCalledWith(1, 'a', {
      state: 'needs-you',
      needsYouSince: 1000,
    });
    expect(deps.dismiss).toHaveBeenNthCalledWith(2, 'b', { state: 'done', needsYouSince: null });
  });

  it.each([
    ['tabLabels', true],
    ['keepOnTop', 'yes'],
    ['keepOnTop', 1],
    ['notifyDetails', null],
    ['__proto__', true],
    ['constructor', false],
    [undefined, true],
  ])('AC32 setSetting(%j, %j) rejected with no side effect', (k, v) => {
    const { deps, h } = setup();
    expect(h.setSetting(k, v)).toBe(false);
    expect(deps.setSetting).not.toHaveBeenCalled();
  });

  it('AC17/AC32 valid setSetting calls pass through', () => {
    const { deps, h } = setup();
    expect(h.setSetting('keepOnTop', true)).toBe(true);
    expect(h.setSetting('notifyDetails', false)).toBe(true);
    expect(deps.setSetting.mock.calls).toEqual([
      ['keepOnTop', true],
      ['notifyDetails', false],
    ]);
  });

  it('AC32 getSettings returns deps view', () => {
    expect(setup().h.getSettings()).toEqual({
      keepOnTop: false,
      notifyDetails: true,
      firstRun: false,
    });
  });
});

describe('AUTOMATION_SETTINGS_URL', () => {
  // Risk: openExternal target drifts to a web URL (AC34 no network)
  it('AC34 is the fixed x-apple.systempreferences Automation URL', () => {
    expect(AUTOMATION_SETTINGS_URL).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
    );
  });
});
