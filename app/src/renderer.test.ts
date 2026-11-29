// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RowView } from './core/board';
import type { NexusApi } from './preload';
import type { BoardPush, FocusReply, SettingsView } from './shared/ipc';

const html = readFileSync(join(__dirname, 'index.html'), 'utf8');
const bodyMarkup = (/<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? '').replace(
  /<script[\s\S]*?<\/script>/g,
  '',
);

const settings: SettingsView = { keepOnTop: false, notifyDetails: false, firstRun: false };

const row = (id: string, over: Partial<RowView> = {}): RowView => ({
  id,
  agent: 'claude',
  repo: 'nexus',
  label: `title-${id}`,
  waitingFor: '',
  state: 'idle',
  gone: false,
  age: '1m ago',
  tty: '/dev/ttys001',
  updated: 1,
  ...over,
});

const board = (rows: RowView[], over: Partial<BoardPush> = {}): BoardPush => ({
  rows,
  needsYouCount: 0,
  permission: 'unknown',
  settings,
  ...over,
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = async () => {
  let listener: (push: BoardPush) => void = () => {};
  let focusReply: FocusReply = 'ok';
  const api = {
    onSessions: vi.fn((cb: (push: BoardPush) => void) => {
      listener = cb;
      return () => {};
    }),
    focusSession: vi.fn(async (_id: string) => focusReply),
    dismissSession: vi.fn(async (_id: string) => true),
    getSettings: vi.fn(async () => settings),
    setSetting: vi.fn(async () => true),
    openAutomationSettings: vi.fn(async () => {}),
  } satisfies NexusApi;
  const { startBoard } = await import('./renderer');
  startBoard(api);
  await flush();
  return {
    api,
    send: (push: BoardPush) => listener(push),
    replyWith: (reply: FocusReply) => {
      focusReply = reply;
    },
  };
};

const list = () => document.getElementById('rows') as HTMLUListElement;
const ids = () => [...list().querySelectorAll<HTMLElement>('li.row')].map((li) => li.dataset.id);
const rowEl = (id: string) => list().querySelector<HTMLElement>(`li.row[data-id="${id}"]`);
const banner = () => document.getElementById('banner') as HTMLDivElement;

beforeEach(() => {
  document.body.innerHTML = bodyMarkup; // test fixture only; the code under test must not use innerHTML
});

describe('renderer', () => {
  // Risk: a hostile title in a session file executes script in the renderer (AC8)
  it('AC8: renders an HTML title as literal text and creates no img', async () => {
    const { send } = await setup();
    const evil = '<img src=x onerror=alert(1)>';
    send(board([row('a', { label: evil, repo: evil, waitingFor: evil })]));
    expect(rowEl('a')?.querySelector('.title')?.textContent).toBe(evil);
    expect(rowEl('a')?.querySelector('.waiting')?.textContent).toBe(evil);
    expect(document.querySelector('img')).toBeNull();
  });

  // Risk: an innerHTML sink creeps back into the renderer source (AC8)
  it('AC8: renderer/view sources contain no innerHTML', () => {
    for (const file of ['renderer.ts', 'view.ts']) {
      expect(readFileSync(join(__dirname, file), 'utf8')).not.toContain('innerHTML');
    }
  });

  // Risk: blank window with no explanation on first launch (AC4, AC6)
  it('AC6: empty snapshot shows "No agent sessions yet"', async () => {
    const { send } = await setup();
    expect(list().textContent).toContain('No agent sessions yet');
    send(board([row('a')]));
    send(board([]));
    expect(list().querySelectorAll('li.row')).toHaveLength(0);
    expect(list().textContent).toBe('No agent sessions yet');
  });

  // Risk: user can't tell sessions apart or see what they're waiting on (AC6)
  it('AC6: row shows icon, repo, title, age; waitingFor only when non-empty', async () => {
    const { send } = await setup();
    send(
      board([
        row('a', { state: 'needs-you', waitingFor: 'approve rm', age: 'waiting 2m' }),
        row('b'),
      ]),
    );
    const a = rowEl('a');
    expect(a?.querySelector('.icon')?.textContent).toBe('🔴');
    expect(a?.querySelector('.repo')?.textContent).toBe('nexus');
    expect(a?.querySelector('.title')?.textContent).toBe('title-a');
    expect(a?.querySelector('.waiting')?.textContent).toBe('approve rm');
    expect(a?.querySelector('.age')?.textContent).toBe('waiting 2m');
    expect(rowEl('b')?.querySelector('.waiting')).toBeNull();
  });

  // Risk: rows jump under the cursor and the user clicks the wrong session (AC39)
  it('AC39: hovered list keeps prior order; mouseleave re-sorts', async () => {
    const { send } = await setup();
    send(board([row('a'), row('b'), row('c')]));
    list().dispatchEvent(new Event('mouseenter'));
    send(board([row('d'), row('c'), row('b', { label: 'updated' }), row('a')]));
    expect(ids()).toEqual(['a', 'b', 'c', 'd']);
    expect(rowEl('b')?.querySelector('.title')?.textContent).toBe('updated');
    list().dispatchEvent(new Event('mouseleave'));
    expect(ids()).toEqual(['d', 'c', 'b', 'a']);
  });

  // Risk: a session that vanished while hovered is silently removed or looks alive (AC39)
  it('AC39 gone row: deleted while hovered stays greyed with "process gone"', async () => {
    const { send } = await setup();
    send(board([row('a'), row('b')]));
    list().dispatchEvent(new Event('mouseenter'));
    send(board([row('b')]));
    expect(ids()).toEqual(['a', 'b']);
    expect(rowEl('a')?.classList.contains('gone')).toBe(true);
    expect(rowEl('a')?.querySelector('.age')?.textContent).toContain('process gone');
    list().dispatchEvent(new Event('mouseleave'));
    expect(ids()).toEqual(['b']);
  });

  // Risk: order stays frozen forever if the pointer leaves via window switch/hide (QA)
  it.each([
    ['window blur', () => window.dispatchEvent(new Event('blur'))],
    [
      'visibilitychange hidden',
      () => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      },
    ],
  ])('AC39 freeze release on %s', async (_name, release) => {
    const { send } = await setup();
    send(board([row('a'), row('b')]));
    list().dispatchEvent(new Event('mouseenter'));
    send(board([row('b'), row('a')]));
    expect(ids()).toEqual(['a', 'b']);
    release();
    expect(ids()).toEqual(['b', 'a']);
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  });

  // Risk: dismiss also jumps to the terminal tab (AC40)
  it('AC40: clicking ✕ dismisses without focusing', async () => {
    const { api, send } = await setup();
    send(board([row('a'), row('b')]));
    rowEl('a')?.querySelector<HTMLButtonElement>('.dismiss')?.click();
    expect(api.dismissSession).toHaveBeenCalledWith('a');
    expect(api.focusSession).not.toHaveBeenCalled();
    expect(ids()).toEqual(['b']);
  });

  // Risk: keyboard users focus a tab when they meant to dismiss (QA)
  it('AC40 keyboard: Enter on ✕ does not focus the session', async () => {
    const { api, send } = await setup();
    send(board([row('a')]));
    const close = rowEl('a')?.querySelector<HTMLButtonElement>('.dismiss');
    close?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(api.focusSession).not.toHaveBeenCalled();
  });

  // Risk: dismissed row flashes back on the next push before main has persisted it (QA dismissedIds)
  it('AC40 dismiss-then-push: no flash, and returns once main sends it again after dropping it', async () => {
    const { send } = await setup();
    send(board([row('a'), row('b')]));
    rowEl('a')?.querySelector<HTMLButtonElement>('.dismiss')?.click();
    send(board([row('a'), row('b')])); // main hasn't applied the dismissal yet
    expect(ids()).toEqual(['b']);
    send(board([row('b')])); // main now hides it
    send(board([row('a', { state: 'needs-you' }), row('b')])); // state changed → un-dismissed
    expect(ids()).toEqual(['a', 'b']);
  });

  // Risk: dismissing while hovered leaves a grey ghost row (QA-T2-002)
  it('AC40/QA-T2-002: dismiss while hovered hides immediately, not greyed', async () => {
    const { send } = await setup();
    send(board([row('a'), row('b')]));
    list().dispatchEvent(new Event('mouseenter'));
    rowEl('a')?.querySelector<HTMLButtonElement>('.dismiss')?.click();
    send(board([row('b')]));
    expect(ids()).toEqual(['b']);
  });

  // Risk: click on a closed tab does nothing visible (AC24)
  it('AC24: not-found shows "Tab not found" on that row only', async () => {
    const { api, send, replyWith } = await setup();
    send(board([row('a'), row('b')]));
    replyWith('not-found');
    rowEl('a')?.click();
    await flush();
    expect(api.focusSession).toHaveBeenCalledWith('a');
    expect(rowEl('a')?.querySelector('.notice')?.textContent).toBe('Tab not found');
    expect(rowEl('b')?.querySelector('.notice')).toBeNull();
    expect(banner().hidden).toBe(true);
  });

  // Risk: stale "Tab not found" reappears on a new session reusing the id (QA notFoundIds pruning)
  it('AC24 notFoundIds pruning: notice cleared once the row disappears', async () => {
    const { send, replyWith } = await setup();
    send(board([row('a')]));
    replyWith('not-found');
    rowEl('a')?.click();
    await flush();
    send(board([]));
    send(board([row('a')]));
    expect(rowEl('a')?.querySelector('.notice')).toBeNull();
  });

  // Risk: user can't fix a denied Automation permission (AC25)
  it('AC25: denied shows banner whose button opens Automation settings', async () => {
    const { api, send, replyWith } = await setup();
    send(board([row('a')]));
    replyWith('denied');
    rowEl('a')?.click();
    await flush();
    expect(banner().hidden).toBe(false);
    const button = document.getElementById('banner-action') as HTMLButtonElement;
    expect(button.hidden).toBe(false);
    expect(button.textContent).toBe('Open Automation Settings');
    button.click();
    expect(api.openAutomationSettings).toHaveBeenCalledTimes(1);
  });

  // Risk: banner sticks after the user grants permission (QA focusDenied reset)
  it('AC25 focusDenied reset when permission returns to granted', async () => {
    const { send, replyWith } = await setup();
    send(board([row('a')]));
    replyWith('denied');
    rowEl('a')?.click();
    await flush();
    send(board([row('a')]));
    expect(banner().hidden).toBe(false);
    send(board([row('a')], { permission: 'granted' }));
    expect(banner().hidden).toBe(true);
  });

  // Risk: first-run hint masks the denied banner (QA banner states)
  it('AC25 banner states: denied wins over first-run', async () => {
    const { send } = await setup();
    const firstRun = { ...settings, firstRun: true };
    send(board([], { settings: firstRun }));
    expect(banner().hidden).toBe(false);
    expect(document.getElementById('banner-action')?.hidden).toBe(true);
    expect(document.getElementById('banner-text')?.textContent).toContain('Notifications');
    send(board([], { settings: firstRun, permission: 'denied' }));
    expect(document.getElementById('banner-text')?.textContent).toContain('denied');
    expect(document.getElementById('banner-action')?.hidden).toBe(false);
  });

  // Risk: busy/superseded replies show a false error (AC25)
  it('AC25: busy/superseded replies change nothing', async () => {
    const { send, replyWith } = await setup();
    send(board([row('a')]));
    for (const reply of ['busy', 'superseded', 'error'] as const) {
      replyWith(reply);
      rowEl('a')?.click();
      await flush();
    }
    expect(rowEl('a')?.querySelector('.notice')).toBeNull();
    expect(banner().hidden).toBe(true);
  });

  // Risk: every 30 s age tick steals keyboard focus and resets scroll (QA-T6-001)
  it('QA-T6-001: keyboard focus and scroll survive a re-render', async () => {
    const { send } = await setup();
    let scroll = 0;
    Object.defineProperty(list(), 'scrollTop', {
      configurable: true,
      get: () => scroll,
      set: (v: number) => {
        scroll = v;
      },
    });
    send(board([row('a'), row('b')]));
    rowEl('b')?.focus();
    list().scrollTop = 40;
    send(board([row('a'), row('b', { age: '2m ago' })]));
    expect((document.activeElement as HTMLElement).dataset.id).toBe('b');
    expect(scroll).toBe(40);

    rowEl('a')?.querySelector<HTMLButtonElement>('.dismiss')?.focus();
    send(board([row('a'), row('b')]));
    const active = document.activeElement as HTMLElement;
    expect(active.classList.contains('dismiss')).toBe(true);
    expect(active.closest<HTMLElement>('li.row')?.dataset.id).toBe('a');
  });

  // Risk: keyboard users can't open a session (accessibility of the main action)
  it('AC6 keyboard: Enter on a row focuses that session', async () => {
    const { api, send } = await setup();
    send(board([row('a')]));
    rowEl('a')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(api.focusSession).toHaveBeenCalledWith('a');
  });

  // Risk: keyboard users lose their place after ✕ — focus drops to <body> (QA-T6-004)
  it('QA-T6-004: dismissing a focused row moves focus to next, then previous, then the list', async () => {
    const { send } = await setup();
    send(board([row('a'), row('b'), row('c')]));
    const dismissVia = (id: string) => {
      const close = rowEl(id)?.querySelector<HTMLButtonElement>('.dismiss');
      close?.focus();
      close?.click();
    };
    dismissVia('a');
    expect((document.activeElement as HTMLElement).dataset.id).toBe('b');
    dismissVia('c');
    expect((document.activeElement as HTMLElement).dataset.id).toBe('b');
    dismissVia('b');
    expect(ids()).toEqual([]);
    expect(document.activeElement).toBe(list());
    expect(document.activeElement).not.toBe(document.body);
  });

  // Risk: mouse-dismissing a row yanks focus off the control the user is on (QA-T7-005)
  it('QA-T7-005: dismissing via ✕ while focus is outside the list leaves focus where it was', async () => {
    const { api, send } = await setup();
    send(board([row('a'), row('b')]));
    const keepOnTop = document.getElementById('keep-on-top') as HTMLInputElement;
    keepOnTop.focus();
    expect(document.activeElement).toBe(keepOnTop);
    rowEl('a')?.querySelector<HTMLButtonElement>('.dismiss')?.click();
    expect(api.dismissSession).toHaveBeenCalledWith('a');
    expect(ids()).toEqual(['b']);
    expect(document.activeElement).toBe(keepOnTop);
  });
});
