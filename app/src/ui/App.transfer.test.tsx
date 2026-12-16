// @vitest-environment jsdom

/**
 * RED: Transfer button in the renderer (AC7, AC8, AC11, AC12).
 * Assumed: RowView.owned, window api `transferSession(id): Promise<TransferReply>`, button "Transfer"
 * (accessible name starts with "Transfer"). Confirmation dialogs are native, in main (not tested here).
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RowView } from '../core/board';
import type { NexusApi } from '../preload';
import type { BoardPush, SettingsView } from '../shared/ipc';
import { App } from './App';

const settings: SettingsView = { keepOnTop: false, notifyDetails: false, firstRun: false };
const row = (id: string, over: Record<string, unknown> = {}): RowView =>
  ({
    id,
    agent: 'cortex',
    repo: 'nexus',
    label: `title-${id}`,
    waitingFor: '',
    state: 'idle',
    gone: false,
    age: '1m ago',
    tty: '/dev/ttys001',
    updated: 1,
    cwd: '/r/nexus',
    branch: '',
    ticket: '',
    source: 'hook',
    guess: false,
    resume: `cortex --resume ${id}`,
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
const board = (rows: RowView[]): BoardPush => ({
  rows,
  needsYouCount: 0,
  permission: 'unknown',
  settings,
});

const setup = async (transferReply: string = 'transferred') => {
  let listener: (push: BoardPush) => void = () => {};
  const api = {
    onSessions: vi.fn((cb: (push: BoardPush) => void) => {
      listener = cb;
      return () => {};
    }),
    focusSession: vi.fn(async () => 'ok'),
    closeSession: vi.fn(async () => 'hidden'),
    getSettings: vi.fn(async () => settings),
    setSetting: vi.fn(async () => true),
    openAutomationSettings: vi.fn(async () => {}),
    copyResume: vi.fn(async () => ''),
    continueSession: vi.fn(async () => 'opened'),
    openParent: vi.fn(async () => 'focused'),
    openSession: vi.fn(async () => 'focused'),
    renameSession: vi.fn(async () => true),
    branchSession: vi.fn(async () => 'opened'),
    startFresh: vi.fn(async () => 'opened'),
    newSession: vi.fn(async () => 'opened'),
    transferSession: vi.fn(async (_id: string) => transferReply),
    listDocs: vi.fn(async () => []),
    openDoc: vi.fn(async () => 'opened'),
    onBrief: vi.fn(() => () => {}),
    getBrief: vi.fn(async () => ({ brief: null, state: 'stale', provider: null })),
    runBrief: vi.fn(async () => 'started'),
    setBriefProvider: vi.fn(async () => 'saved'),
    deferBriefItem: vi.fn(async () => 'saved'),
    undeferBriefItem: vi.fn(async () => 'saved'),
    openBriefUrl: vi.fn(async () => 'opened'),
    activateOverlord: vi.fn(async () => 'opened'),
    saveSession: vi.fn(async () => 'saved'),
    listSaved: vi.fn(async () => []),
    listWorktrees: vi.fn(async () => []),
    removeWorktrees: vi.fn(async () => 'cancelled'),
    openSaved: vi.fn(async () => 'opened'),
    removeSaved: vi.fn(async () => true),
  };
  await act(async () => {
    render(<App api={api as unknown as NexusApi} />);
  });
  fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }));
  return { api, send: (push: BoardPush) => act(() => listener(push)) };
};

const card = (id: string) => document.querySelector<HTMLElement>(`.session-card[data-id="${id}"]`);
const transferButton = (id: string) =>
  within(card(id) as HTMLElement).queryByRole('button', { name: /^Transfer/ });
const settle = () => act(async () => {});

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
afterEach(() => cleanup());

describe('Transfer button', () => {
  it('AC7: shown only on non-owned cards with a live tab and a Nexus record', async () => {
    const { send } = await setup();
    await send(
      board([
        row('live'),
        row('owned', { owned: true }),
        row('gone', { gone: true }),
        row('notty', { tty: '' }),
        row('proc-cortex-9', { source: 'process' }),
      ]),
    );
    expect(transferButton('live')).not.toBeNull();
    for (const id of ['owned', 'gone', 'notty', 'proc-cortex-9'])
      expect(transferButton(id)).toBeNull();
  });

  it.each(['idle', 'needs-you', 'thinking'])(
    'AC8: a %s card can be transferred; the click goes to main, which asks when busy',
    async (state) => {
      const { api, send } = await setup();
      await send(board([row('a', { state })]));
      const button = transferButton('a') as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      fireEvent.click(button);
      await settle();
      expect(api.transferSession).toHaveBeenCalledTimes(1);
      expect(api.transferSession).toHaveBeenCalledWith('a');
      // the card click (focus the old tab) must not also fire
      expect(api.focusSession).not.toHaveBeenCalled();
    },
  );

  it('AC12: a card Nexus resumed is owned: no Transfer, and it is labelled resumed', async () => {
    const { send } = await setup();
    await send(board([row('a', { owned: true, resumedAgo: '4m' })]));
    expect(transferButton('a')).toBeNull();
    expect(card('a')?.querySelector('.resumed')?.textContent).toBe('resumed 4m ago');
  });

  it('AC11: a failed resume shows the failure toast and offers Start fresh on the card', async () => {
    const { api, send } = await setup('failed');
    await send(board([row('a')]));
    fireEvent.click(transferButton('a') as HTMLElement);
    await settle();
    expect(screen.getByRole('status').textContent).toMatch(/resume/i);
    const fresh = card('a')?.querySelector('.start-fresh') as HTMLElement;
    expect(fresh).not.toBeNull();
    fireEvent.click(fresh);
    await settle();
    expect(api.startFresh).toHaveBeenCalledWith('a');
  });

  it.each([
    ['unknown-liveness', /tell|moment|running/i],
    ['unavailable', /tmux|embedded|terminal/i],
    ['other-content', /other|besides|tab/i],
    ['cancelled', null],
  ])(
    'AC9/AC10/AC14: reply %s explains itself and shows no failure card or Start fresh',
    async (reply, toast) => {
      const { send } = await setup(reply);
      await send(board([row('a')]));
      fireEvent.click(transferButton('a') as HTMLElement);
      await settle();
      expect(card('a')?.querySelector('.start-fresh')).toBeNull();
      if (toast) expect(screen.getByRole('status').textContent).toMatch(toast);
    },
  );
});

describe('Transfer toasts that say what happened (QA-008)', () => {
  it.each(['still-running', 'error', 'not-found'])(
    'AC9/AC11 QA-008: reply %s is worded for Transfer, not for closing a tab',
    async (reply) => {
      const { send } = await setup(reply);
      await send(board([row('a')]));
      fireEvent.click(transferButton('a') as HTMLElement);
      await settle();
      const text = screen.getByRole('status').textContent ?? '';
      expect(text).toMatch(/move|transfer/i);
    },
  );

  it('AC11 QA-002: a post-close "failed" marks the card not-found with Start fresh', async () => {
    const { send } = await setup('failed');
    await send(board([row('a')]));
    fireEvent.click(transferButton('a') as HTMLElement);
    await settle();
    expect(card('a')?.querySelector('.start-fresh')).not.toBeNull();
  });
});

describe('Launch buttons stay disabled while a launch is in flight (QA-006)', () => {
  const pendingApi = async (method: 'branchSession' | 'continueSession' | 'newSession') => {
    const ctx = await setup();
    let release: (v: string) => void = () => {};
    (
      ctx.api[method] as unknown as { mockImplementation: (f: () => Promise<string>) => void }
    ).mockImplementation(
      () =>
        new Promise<string>((r) => {
          release = r;
        }),
    );
    return { ...ctx, release: (v = 'opened') => release(v) };
  };

  it('AC1 QA-006: Branch is disabled until the launch answers; a second click starts nothing', async () => {
    const { api, send, release } = await pendingApi('branchSession');
    await send(board([row('a')]));
    const button = () =>
      within(card('a') as HTMLElement).getByRole('button', {
        name: /^Branch/,
      }) as HTMLButtonElement;
    fireEvent.click(button());
    await settle();
    expect(button().disabled).toBe(true);
    fireEvent.click(button());
    await settle();
    expect(api.branchSession).toHaveBeenCalledTimes(1);
    release();
    await settle();
    expect(button().disabled).toBe(false);
  });

  it('AC2 QA-006: Continue is disabled while its launch is in flight', async () => {
    const { api, send, release } = await pendingApi('continueSession');
    await send(board([row('a', { contextLong: true })]));
    const button = () =>
      within(card('a') as HTMLElement).getByRole('button', {
        name: /^Continue/,
      }) as HTMLButtonElement;
    fireEvent.click(button());
    await settle();
    expect(button().disabled).toBe(true);
    fireEvent.click(button());
    await settle();
    expect(api.continueSession).toHaveBeenCalledTimes(1);
    release();
    await settle();
  });

  it('AC6 QA-006: +Cortex is disabled while its start is in flight; +Copilot is not', async () => {
    const { api, release } = await pendingApi('newSession');
    const cortex = () => screen.getByRole('button', { name: /Cortex/ }) as HTMLButtonElement;
    fireEvent.click(cortex());
    await settle();
    expect(cortex().disabled).toBe(true);
    fireEvent.click(cortex());
    await settle();
    expect(api.newSession).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('button', { name: /Copilot/ }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    release();
    await settle();
  });
});
