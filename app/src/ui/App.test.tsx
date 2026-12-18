// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RowView } from '../core/board';
import type { BriefPush } from '../core/brief';
import type { DocLinkGroup } from '../core/docs';
import { applySavedEdit, type SavedEdit, type SavedSession } from '../core/saved';
import type { NexusApi } from '../preload';
import type {
  BoardPush,
  BranchReply,
  CloseReply,
  ContinueReply,
  DeferReply,
  FocusReply,
  LinkReply,
  OpenDocReply,
  OpenSavedReply,
  OpenUrlReply,
  OverlordReply,
  ParentReply,
  RemoveWorktreesReply,
  RunBriefReply,
  SaveReply,
  SetProviderReply,
  SettingsView,
  TransferReply,
  WorktreeVerdict,
} from '../shared/ipc';
import { App } from './App';

const settings: SettingsView = { keepOnTop: false, notifyDetails: false, firstRun: false };

const row = (id: string, over: Partial<RowView> = {}): RowView => ({
  id,
  agent: 'copilot',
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
  resume: '',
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
});

const board = (rows: RowView[], over: Partial<BoardPush> = {}): BoardPush => ({
  rows,
  needsYouCount: 0,
  permission: 'unknown',
  settings,
  ...over,
});

// Nexus opens on Map; most tests drive the Sessions view, so setup moves there unless told not to.
const setup = async (startOn: string | null = 'Sessions') => {
  let listener: (push: BoardPush) => void = () => {};
  let briefListener: (push: BriefPush) => void = () => {};
  let focusReply: FocusReply = 'ok';
  let closeReply: CloseReply = 'hidden';
  let overlordReply: OverlordReply = 'opened';
  let saved: SavedSession[] = [];
  const worktrees: WorktreeVerdict[] = [];
  const removeReply: RemoveWorktreesReply = 'cancelled';
  const api = {
    onSessions: vi.fn((cb: (push: BoardPush) => void) => {
      listener = cb;
      return () => {};
    }),
    focusSession: vi.fn(async (_id: string) => focusReply),
    closeSession: vi.fn(async (_id: string): Promise<CloseReply> => closeReply),
    getSettings: vi.fn(async () => settings),
    setSetting: vi.fn(async () => true),
    openAutomationSettings: vi.fn(async () => {}),
    copyResume: vi.fn(async (id: string) => `copilot --resume=${id}`),
    continueSession: vi.fn(async (_id: string): Promise<ContinueReply> => 'opened'),
    openParent: vi.fn(async (_id: string): Promise<ParentReply> => 'focused'),
    openSession: vi.fn(async (_id: string): Promise<ParentReply> => 'focused'),
    renameSession: vi.fn(async (_id: string, _title: string) => true),
    branchSession: vi.fn(async (_id: string): Promise<BranchReply> => 'opened'),
    startFresh: vi.fn(async (_id: string): Promise<BranchReply> => 'opened'),
    newSession: vi.fn(async (_agent: string): Promise<BranchReply> => 'opened'),
    transferSession: vi.fn(async (_id: string): Promise<TransferReply> => 'transferred'),
    listDocs: vi.fn(
      async (_id: string): Promise<DocLinkGroup[]> => [
        {
          title: 'Written by this session',
          links: [
            {
              path: '/h/.ai/Knowledge/nexus.md',
              name: 'nexus.md',
              folder: '~/.ai/Knowledge',
              note: 'wrote 4m ago',
            },
          ],
        },
      ],
    ),
    openDoc: vi.fn(async (_id: string, _path: string): Promise<OpenDocReply> => 'opened'),
    onBrief: vi.fn((cb: (push: BriefPush) => void) => {
      briefListener = cb;
      return () => {};
    }),
    getBrief: vi.fn(
      async (): Promise<BriefPush> => ({ brief: null, state: 'stale', provider: null }),
    ),
    runBrief: vi.fn(async (): Promise<RunBriefReply> => 'started'),
    setBriefProvider: vi.fn(async (_value: string): Promise<SetProviderReply> => 'saved'),
    deferBriefItem: vi.fn(
      async (_id: string, _mode: string, _sig: string): Promise<DeferReply> => 'saved',
    ),
    undeferBriefItem: vi.fn(async (_id: string): Promise<DeferReply> => 'saved'),
    openBriefUrl: vi.fn(async (_url: string): Promise<OpenUrlReply> => 'opened'),
    activateOverlord: vi.fn(async (): Promise<OverlordReply> => overlordReply),
    saveSession: vi.fn(async (id: string): Promise<SaveReply> => {
      const known = saved.some((entry) => entry.id === id);
      saved = [
        {
          id,
          title: `title-${id}`,
          agent: 'copilot',
          cwd: '/r/nexus',
          repo: 'nexus',
          command: `cd '/r/nexus' && copilot --resume='${id}'`,
          savedAt: '2026-12-04T00:00:00.000Z',
        },
        ...saved.filter((entry) => entry.id !== id),
      ];
      return known ? 'updated' : 'saved';
    }),
    listSaved: vi.fn(async () => saved),
    listWorktrees: vi.fn(async (): Promise<WorktreeVerdict[]> => worktrees),
    removeWorktrees: vi.fn(async (_paths: string[]): Promise<RemoveWorktreesReply> => removeReply),
    openSaved: vi.fn(async (_id: string): Promise<OpenSavedReply> => 'opened'),
    setLink: vi.fn(async (_a: string, _b: string): Promise<LinkReply> => 'ok'),
    unlinkSession: vi.fn(async (_id: string): Promise<LinkReply> => 'ok'),
    editSaved: vi.fn(async (id: string, edit: SavedEdit) => {
      const next = applySavedEdit(saved, id, edit);
      const changed = next !== null;
      if (next) saved = next;
      return changed;
    }),
    removeSaved: vi.fn(async (id: string) => {
      const before = saved.length;
      saved = saved.filter((entry) => entry.id !== id);
      return saved.length < before;
    }),
  } satisfies NexusApi;
  await act(async () => {
    render(<App api={api} />);
  });
  if (startOn) fireEvent.click(screen.getByRole('tab', { name: startOn }));
  return {
    api,
    send: (push: BoardPush) => act(() => listener(push)),
    sendBrief: (push: BriefPush) => act(() => briefListener(push)),
    replyWith: (reply: FocusReply) => {
      focusReply = reply;
    },
    closeWith: (reply: CloseReply) => {
      closeReply = reply;
    },
    overlordWith: (reply: OverlordReply) => {
      overlordReply = reply;
    },
  };
};

const grid = () => document.querySelector<HTMLElement>('.cards');
const ids = () =>
  [...document.querySelectorAll<HTMLElement>('.session-card')].map((card) => card.dataset.id);
const card = (id: string) => document.querySelector<HTMLElement>(`.session-card[data-id="${id}"]`);
/** Opens a card's Info popover and returns it; the rows it holds are off the card face. */
const info = async (id: string) => {
  fireEvent.click(within(card(id) as HTMLElement).getByRole('button', { name: 'Session info' }));
  await settle();
  const popups = document.querySelectorAll<HTMLElement>('.info-popup');
  return popups[popups.length - 1] as HTMLElement;
};
const dismissButton = (id: string) =>
  card(id)?.querySelector<HTMLButtonElement>('.dismiss') ?? null;
const banner = () => document.querySelector<HTMLElement>('.banner');
const settle = () => act(async () => {});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

// jsdom lacks ResizeObserver; Radix Tooltip measures its trigger with it once opened by focus.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

describe('renderer', () => {
  it('AC8: renders an HTML title as literal text and creates no img', async () => {
    const { send } = await setup();
    await send(board([row('a', { label: '<img src=x onerror=alert(1)>' })]));
    expect(card('a')?.querySelector('.title')?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(document.querySelector('img')).toBeNull();
  });

  it('AC8: renderer/view sources use no innerHTML or dangerouslySetInnerHTML', () => {
    for (const file of ['App.tsx', 'session-card.tsx', 'toast.tsx', 'main.tsx', '../view.ts']) {
      expect(readFileSync(join(__dirname, file), 'utf8')).not.toMatch(
        /innerHTML|dangerouslySetInnerHTML/,
      );
    }
  });

  it('AC8: index.html keeps a strict CSP with no inline script or style', () => {
    const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
    expect(html).toContain(
      "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'",
    );
    expect(html).not.toMatch(/<style|style="|<script>/);
  });

  it('help page is static: strict CSP, no scripts, no inline styles', () => {
    const html = readFileSync(join(__dirname, '..', 'help.html'), 'utf8');
    expect(html).toContain("default-src 'none'; style-src 'self'; font-src 'self'");
    expect(html).not.toMatch(/<script|<style|\sstyle="|\son[a-z]+=/);
  });

  it('AC6: empty snapshot shows "No agent sessions yet"', async () => {
    const { send } = await setup();
    await send(board([]));
    expect(document.querySelector('.empty')?.textContent).toContain('No agent sessions yet');
  });

  it('AC6: card shows agent, repo, title, age; waitingFor only when non-empty', async () => {
    const { send } = await setup();
    await send(
      board([
        row('a', { state: 'needs-you', waitingFor: 'Allow shell?', age: 'waiting 2m' }),
        row('b', { state: 'needs-you', waitingFor: '' }),
      ]),
    );
    const a = card('a') as HTMLElement;
    expect(within(a).getByText('Copilot')).toBeTruthy();
    expect((await info('a')).querySelector('.repo')?.textContent).toBe('nexus');
    expect(a.querySelector('.title')?.textContent).toBe('title-a');
    expect(a.querySelector('.age')?.textContent).toBe('waiting 2m');
    expect(a.querySelector('.waiting')?.textContent).toBe('Allow shell?');
    expect(card('b')?.querySelector('.waiting')).toBeNull();
  });

  it('thinking and waiting show their timer beside the state tag, not in the lower row', async () => {
    const { send } = await setup();
    await send(
      board([
        row('a', { state: 'thinking', inState: '18s', age: 'thinking 18s' }),
        row('b', { state: 'done', age: '3m ago' }),
      ]),
    );
    expect(card('a')?.querySelector('.in-state')?.textContent).toBe('18s');
    expect(card('a')?.querySelector('.age')).toBeNull();
    expect(card('b')?.querySelector('.in-state')).toBeNull();
    expect(card('b')?.querySelector('.age')?.textContent).toBe('3m ago');
  });

  it("shows ticket status, repo state and this session's doc saves", async () => {
    const { send } = await setup();
    await send(
      board([
        row('a', {
          ticket: 'MCS27-18',
          knowledgeAgo: '4m',
          docsAgo: '12m',
          verifiedAgo: '5m',
          facts: {
            uncommitted: 3,
            unpushed: 2,
            verifiedAt: 1,
            inRepo: true,
            ticket: {
              id: 'MCS27-18',
              state: 'in-review',
              next: 'deploy',
              blockedOn: 'PPE access',
              updated: '2026-11-01',
              stale: true,
            },
            context: null,
          },
        }),
        row('b', {
          facts: {
            uncommitted: 0,
            unpushed: 0,
            verifiedAt: null,
            inRepo: true,
            ticket: null,
            context: null,
          },
        }),
        row('c', {
          facts: {
            uncommitted: null,
            unpushed: null,
            verifiedAt: null,
            inRepo: false,
            ticket: null,
            context: null,
          },
        }),
      ]),
    );
    const a = card('a') as HTMLElement;
    // AC18: ticket, knowledge and docs live in Info, so every card body is one line high.
    for (const cls of ['.ticket', '.knowledge', '.docs-updated', '.repo-facts'])
      expect(a.querySelector(cls)).toBeNull();
    const aInfo = await info('a');
    expect(aInfo.querySelector('.ticket')?.textContent).toContain('in-review');
    expect(aInfo.querySelector('.ticket')?.textContent).toContain('next: deploy');
    expect(aInfo.querySelector('.ticket-updated')?.className).toContain('amber');
    expect(aInfo.querySelector('.verified')?.textContent).toBe('verified 5m ago');
    expect(aInfo.querySelector('.uncommitted')?.textContent).toBe('3 uncommitted');
    expect(aInfo.querySelector('.unpushed')?.textContent).toBe('2 unpushed');
    expect(aInfo.querySelector('.knowledge')?.textContent).toBe('knowledge 4m ago');
    expect(aInfo.querySelector('.docs-updated')?.textContent).toBe('docs 12m ago');
    const bInfo = await info('b');
    expect(bInfo.querySelector('.docs')).toBeNull();
    expect(bInfo.querySelector('.verified')?.textContent).toBe('not verified');
    expect(card('b')?.querySelector('.unverified-badge')).toBeNull();
    expect(bInfo.querySelector('.uncommitted')).toBeNull();
    expect((await info('c')).querySelector('.repo-facts')).toBeNull();
  });

  it('AC13: amber badge when the repo changed without a verify pass; quiet when no check exists', async () => {
    const { send } = await setup();
    const facts = (over: object) => ({
      uncommitted: 3,
      unpushed: 0,
      verifiedAt: null,
      inRepo: true,
      ticket: null,
      context: null,
      ...over,
    });
    await send(
      board([
        row('a', { facts: facts({}) }),
        row('b', { facts: facts({ hasVerifyCheck: false }) }),
        row('c', { verifiedAgo: '2m', facts: facts({ verifiedAt: 1 }) }),
      ]),
    );
    expect(card('a')?.querySelector('.unverified-badge')).not.toBeNull();
    expect((await info('a')).querySelector('.verify-changed')?.textContent).toBe(
      'changed, not verified',
    );
    expect(card('b')?.querySelector('.unverified-badge')).toBeNull();
    expect((await info('b')).querySelector('.verify-no-check')?.textContent).toBe(
      'no verify check',
    );
    expect(card('c')?.querySelector('.unverified-badge')).toBeNull();
    expect((await info('c')).querySelector('.verified')?.textContent).toBe('verified 2m ago');
  });

  it('family alerts: header badge (amber on a warning) and full chips in Info', async () => {
    const { send } = await setup();
    const base = {
      uncommitted: null,
      unpushed: null,
      verifiedAt: null,
      inRepo: false,
      ticket: null,
      context: null,
    };
    await send(
      board([
        row('a', {
          facts: {
            ...base,
            alerts: [
              { source: 'collisions', level: 'warn', text: 'editing main.ts with Branch B' },
              { source: 'links', level: 'info', text: 'Linked: Other work' },
            ],
          },
        }),
        row('b', {
          facts: {
            ...base,
            alerts: [{ source: 'notes', level: 'info', text: '1 unread note from A' }],
          },
        }),
        row('c', { facts: base }),
      ]),
    );
    const badge = (id: string) => card(id)?.querySelector<HTMLElement>('.family-badge') ?? null;
    expect(badge('a')?.className).toContain('warn');
    expect(badge('a')?.textContent).toBe('2');
    expect(badge('a')?.getAttribute('aria-label')).toContain('editing main.ts with Branch B');
    expect(badge('b')?.className).not.toContain('warn');
    expect(badge('c')).toBeNull();
    const chips = [...(await info('a')).querySelectorAll('.family-alert')].map(
      (el) => el.textContent,
    );
    expect(chips).toEqual(['editing main.ts with Branch B', 'Linked: Other work']);
  });

  it('long context offers Continue; parent and continued-in show, and the parent opens', async () => {
    const { api, send } = await setup();
    const tokens = { kind: 'tokens' as const, used: 720, window: 1000, percent: 72 };
    const facts = {
      uncommitted: null,
      unpushed: null,
      verifiedAt: null,
      inRepo: false,
      ticket: null,
    };
    await send(
      board([
        row('a', {
          contextLong: true,
          facts: { ...facts, context: tokens },
          parent: { id: 'p', label: 'Auth mock', open: false, kind: 'continue' },
          ancestors: ['Older work'],
        }),
        row('b', {
          facts: { ...facts, context: { kind: 'compactions', count: 2 } },
          continuedIn: 'Next one',
        }),
      ]),
    );
    const a = card('a') as HTMLElement;
    expect(a.querySelector('.context')).toBeNull();
    const aInfo = await info('a');
    expect(aInfo.querySelector('.context')?.textContent).toContain('context 72%');
    expect(aInfo.querySelector('.parent')?.textContent).toContain(
      'Parent session: Auth mock (+1 earlier) · closed',
    );
    expect(aInfo.querySelector('.parent')?.getAttribute('title')).toContain('Earlier: Older work');
    fireEvent.click(within(a).getByRole('button', { name: /Continue in new terminal/ }));
    fireEvent.click(aInfo.querySelector('.parent') as HTMLElement);
    await settle();
    expect(api.continueSession).toHaveBeenCalledWith('a');
    expect(api.openParent).toHaveBeenCalledWith('a');
    expect(api.focusSession).not.toHaveBeenCalled();
    const b = card('b') as HTMLElement;
    const bInfo = await info('b');
    expect(bInfo.querySelector('.context')?.textContent).toContain('compacted 2×');
    expect(bInfo.querySelector('.continued')?.textContent).toContain('Continued in: Next one');
    expect(within(b).queryByRole('button', { name: /Continue in new terminal/ })).toBeNull();
  });

  it('renames a card: pencil, type, Enter saves; Esc cancels; empty resets; never opens the terminal', async () => {
    const { api, send } = await setup();
    await send(
      board([row('a', { label: 'auto title' }), row('b', { label: 'Mine', customTitle: true })]),
    );
    const a = card('a') as HTMLElement;
    fireEvent.click(within(a).getByRole('button', { name: 'Rename auto title' }));
    const input = within(a).getByRole('textbox', { name: 'Card title' });
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: '  Zespri login fix ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(api.renameSession).toHaveBeenCalledWith('a', 'Zespri login fix');
    fireEvent.click(within(a).getByRole('button', { name: 'Rename auto title' }));
    fireEvent.change(within(a).getByRole('textbox', { name: 'Card title' }), {
      target: { value: 'nope' },
    });
    fireEvent.keyDown(within(a).getByRole('textbox', { name: 'Card title' }), { key: 'Escape' });
    expect(api.renameSession).toHaveBeenCalledTimes(1);
    expect(within(a).queryByRole('textbox')).toBeNull();
    const b = card('b') as HTMLElement;
    fireEvent.click(within(b).getByRole('button', { name: 'Rename Mine' }));
    fireEvent.change(within(b).getByRole('textbox', { name: 'Card title' }), {
      target: { value: '   ' },
    });
    fireEvent.blur(within(b).getByRole('textbox', { name: 'Card title' }));
    expect(api.renameSession).toHaveBeenLastCalledWith('b', '');
    await settle();
    expect(api.focusSession).not.toHaveBeenCalled();
  });

  it('footer actions are icon-only buttons with a tooltip saying what they do', async () => {
    const { send } = await setup();
    await send(board([row('a', { agent: 'cortex', resume: 'cortex --resume a' })]));
    const button = within(card('a') as HTMLElement).getByRole('button', { name: 'Branch' });
    expect(button.textContent).toBe('');
    fireEvent.focus(button);
    expect((await screen.findAllByText(/recalls this one's history/)).length).toBeGreaterThan(0);
  });

  it('Branch is always offered on known sessions, and branch links read as branches', async () => {
    const { api, send } = await setup();
    await send(
      board([
        row('a', { agent: 'cortex', branches: ['Auth (branch 1)', 'Auth (branch 2)'] }),
        row('b', {
          agent: 'cortex',
          parent: { id: 'a', label: 'Auth', open: true, kind: 'branch' },
        }),
        row('proc-copilot-9', { agent: 'copilot', source: 'process' }),
      ]),
    );
    const a = card('a') as HTMLElement;
    expect((await info('a')).querySelector('.branches')?.textContent).toContain(
      '2 branches: Auth (branch 1), Auth (branch 2)',
    );
    fireEvent.click(within(a).getByRole('button', { name: /^Branch$/ }));
    await settle();
    expect(api.branchSession).toHaveBeenCalledWith('a');
    expect(api.focusSession).not.toHaveBeenCalled();
    expect((await info('b')).querySelector('.parent')?.textContent).toContain(
      'Branched from: Auth',
    );
    expect(
      within(card('proc-copilot-9') as HTMLElement).queryByRole('button', { name: /^Branch$/ }),
    ).toBeNull();
  });

  it('Documents opens a popup of grouped links that open in VS Code, without jumping to the terminal', async () => {
    const { api, send } = await setup();
    await send(board([row('a')]));
    fireEvent.click(within(card('a') as HTMLElement).getByRole('button', { name: 'Documents' }));
    const link = await screen.findByRole('button', { name: /nexus\.md/ });
    expect(api.listDocs).toHaveBeenCalledWith('a');
    expect(screen.getByText('Written by this session')).toBeTruthy();
    expect(link.textContent).toContain('~/.ai/Knowledge · wrote 4m ago');
    fireEvent.click(link);
    await settle();
    expect(api.openDoc).toHaveBeenCalledWith('a', '/h/.ai/Knowledge/nexus.md');
    expect(api.focusSession).not.toHaveBeenCalled();
  });

  it('+ Copilot and + Cortex are a global bar above the tabs and open a new session for that agent', async () => {
    const { api, send } = await setup();
    await send(board([row('a')]));
    const bar = document.querySelector('.new-session') as HTMLElement;
    const tabs = document.querySelector('[role="tablist"]') as HTMLElement;
    expect(bar.compareDocumentPosition(tabs)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(bar.closest('section')).toBeNull();
    fireEvent.click(within(bar).getByRole('button', { name: 'Copilot' }));
    fireEvent.click(within(bar).getByRole('button', { name: 'Cortex' }));
    await settle();
    expect(api.newSession).toHaveBeenNthCalledWith(1, 'copilot');
    expect(api.newSession).toHaveBeenNthCalledWith(2, 'cortex');
    expect(api.focusSession).not.toHaveBeenCalled();
  });

  it.each(['map', 'sessions', 'brief', 'saved'])(
    'the new-session bar stays visible on the %s tab',
    async (key) => {
      const { send } = await setup();
      await send(board([row('a')]));
      fireEvent.click(document.querySelector(`[data-tab="${key}"]`) as HTMLElement);
      await settle();
      expect(document.querySelectorAll('.new-session')).toHaveLength(1);
    },
  );

  it('AC6 keyboard: Enter on a card focuses that session', async () => {
    const { api, send } = await setup();
    await send(board([row('a')]));
    fireEvent.keyDown(card('a') as HTMLElement, { key: 'Enter' });
    await settle();
    expect(api.focusSession).toHaveBeenCalledWith('a');
  });

  it('AC3/AC4: cards say where they run, and only the card shown in the Nexus terminal is live', async () => {
    const { send } = await setup();
    await send(
      board([
        row('n', { owned: true, active: true }),
        row('m', { owned: true }),
        row('c'),
        row('g', { gone: true }),
      ]),
    );
    const tag = (id: string) => card(id)?.querySelector('.where-tag')?.textContent ?? null;
    expect([tag('n'), tag('m'), tag('c'), tag('g')]).toEqual(['Nexus', 'Nexus', 'CLI', null]);
    const live = [...document.querySelectorAll('.session-card[data-active="true"]')];
    expect(live.map((el) => (el as HTMLElement).dataset.id)).toEqual(['n']);
    expect(card('n')?.querySelector('.live-pill')?.textContent).toBe('LIVE');
    expect(document.querySelectorAll('.live-pill')).toHaveLength(1);
  });

  it('opens the terminal from the button, primary while waiting', async () => {
    const { api, send } = await setup();
    await send(board([row('a', { state: 'needs-you' })]));
    const button = within(card('a') as HTMLElement).getByRole('button', { name: /Open terminal/ });
    expect(button.dataset.variant).toBe('default');
    fireEvent.click(button);
    await settle();
    expect(api.focusSession).toHaveBeenCalledTimes(1);
  });

  it('AC39: hovered grid keeps prior order; mouseleave re-sorts', async () => {
    const { send } = await setup();
    await send(board([row('a'), row('b')]));
    fireEvent.mouseEnter(grid() as HTMLElement);
    await send(board([row('b'), row('a')]));
    expect(ids()).toEqual(['a', 'b']);
    fireEvent.mouseLeave(grid() as HTMLElement);
    expect(ids()).toEqual(['b', 'a']);
  });

  it('AC39 gone card: deleted while hovered stays greyed with "process gone"', async () => {
    const { send } = await setup();
    await send(board([row('a'), row('b')]));
    fireEvent.mouseEnter(grid() as HTMLElement);
    await send(board([row('b')]));
    expect(ids()).toEqual(['a', 'b']);
    expect(card('a')?.dataset.tone).toBe('closed');
    expect(card('a')?.querySelector('.age')?.textContent).toContain('process gone');
    fireEvent.mouseLeave(grid() as HTMLElement);
    expect(ids()).toEqual(['b']);
  });

  it('AC39: window blur releases the hover freeze', async () => {
    const { send } = await setup();
    await send(board([row('a'), row('b')]));
    fireEvent.mouseEnter(grid() as HTMLElement);
    await send(board([row('b'), row('a')]));
    await act(() => window.dispatchEvent(new Event('blur')));
    expect(ids()).toEqual(['b', 'a']);
  });

  it('AC40: clicking ✕ dismisses without focusing', async () => {
    const { api, send } = await setup();
    await send(board([row('a')]));
    fireEvent.click(dismissButton('a') as HTMLButtonElement);
    await settle();
    expect(api.closeSession).toHaveBeenCalledWith('a');
    expect(api.focusSession).not.toHaveBeenCalled();
    expect(card('a')).toBeNull();
  });

  it('✕ → Close Terminal removes the card; Cancel keeps it', async () => {
    const { api, send, closeWith } = await setup();
    await send(board([row('a'), row('b')]));
    closeWith('cancelled');
    fireEvent.click(dismissButton('a') as HTMLButtonElement);
    await settle();
    expect(ids()).toEqual(['a', 'b']);
    closeWith('closed');
    fireEvent.click(dismissButton('a') as HTMLButtonElement);
    await settle();
    expect(ids()).toEqual(['b']);
    expect(api.closeSession).toHaveBeenCalledTimes(2);
  });

  it('✕ that could not close the tab keeps the card and says why', async () => {
    const { send, closeWith } = await setup();
    await send(board([row('a')]));
    closeWith('still-running');
    fireEvent.click(dismissButton('a') as HTMLButtonElement);
    await settle();
    expect(ids()).toEqual(['a']);
    expect(document.querySelector('.toast')?.textContent).toContain('still running');
  });

  it('AC40 keyboard: Enter on ✕ does not focus the session', async () => {
    const { api, send } = await setup();
    await send(board([row('a')]));
    fireEvent.keyDown(dismissButton('a') as HTMLButtonElement, { key: 'Enter' });
    await settle();
    expect(api.focusSession).not.toHaveBeenCalled();
  });

  it('AC40 dismiss-then-push: no flash, and returns once main sends it again after dropping it', async () => {
    const { send } = await setup();
    await send(board([row('a'), row('b')]));
    fireEvent.click(dismissButton('a') as HTMLButtonElement);
    await settle();
    await send(board([row('a'), row('b')]));
    expect(ids()).toEqual(['b']);
    await send(board([row('b')]));
    await send(board([row('a'), row('b')]));
    expect(ids()).toEqual(['a', 'b']);
  });

  it('AC40/QA-T2-002: dismiss while hovered hides immediately, not greyed', async () => {
    const { send } = await setup();
    await send(board([row('a'), row('b')]));
    fireEvent.mouseEnter(grid() as HTMLElement);
    fireEvent.click(dismissButton('a') as HTMLButtonElement);
    await settle();
    await send(board([row('b')]));
    expect(ids()).toEqual(['b']);
  });

  it('AC24: not-found shows "Tab not found" on that card only', async () => {
    const { send, replyWith } = await setup();
    await send(board([row('a'), row('b')]));
    replyWith('not-found');
    fireEvent.click(card('a') as HTMLElement);
    await settle();
    expect(card('a')?.querySelector('.notice')?.textContent).toContain('Tab not found');
    expect(card('b')?.querySelector('.notice')).toBeNull();
  });

  it('AC5: a dead card offers Start fresh, which asks main for a new session', async () => {
    const { api, send, replyWith } = await setup();
    await send(board([row('a')]));
    replyWith('not-found');
    fireEvent.click(card('a') as HTMLElement);
    await settle();
    const button = card('a')?.querySelector('.start-fresh') as HTMLElement;
    fireEvent.click(button);
    await settle();
    expect(api.startFresh).toHaveBeenCalledWith('a');
    expect(api.focusSession).toHaveBeenCalledTimes(1);
  });

  it('AC13: a card resumed here shows when', async () => {
    const { send } = await setup();
    await send(board([row('a', { resumedAgo: '4m' }), row('b')]));
    expect(card('a')?.querySelector('.resumed')?.textContent).toBe('resumed 4m ago');
    expect(card('b')?.querySelector('.resumed')).toBeNull();
  });

  it('AC24 notFoundIds pruning: notice cleared once the card disappears', async () => {
    const { send, replyWith } = await setup();
    await send(board([row('a')]));
    replyWith('not-found');
    fireEvent.click(card('a') as HTMLElement);
    await settle();
    await send(board([]));
    await send(board([row('a')]));
    expect(card('a')?.querySelector('.notice')).toBeNull();
  });

  it('AC25: denied shows banner whose button opens Automation settings', async () => {
    const { api, send, replyWith } = await setup();
    await send(board([row('a')]));
    expect(banner()).toBeNull();
    replyWith('denied');
    fireEvent.click(card('a') as HTMLElement);
    await settle();
    expect(banner()?.textContent).toContain('Automation permission was denied');
    fireEvent.click(screen.getByRole('button', { name: 'Open Automation Settings' }));
    expect(api.openAutomationSettings).toHaveBeenCalled();
  });

  it('AC25 focusDenied reset when permission returns to granted', async () => {
    const { send, replyWith } = await setup();
    await send(board([row('a')]));
    replyWith('denied');
    fireEvent.click(card('a') as HTMLElement);
    await settle();
    expect(banner()).not.toBeNull();
    await send(board([row('a')], { permission: 'granted' }));
    expect(banner()).toBeNull();
  });

  it('AC25 banner states: denied wins over first-run', async () => {
    const { send } = await setup();
    await send(board([], { settings: { ...settings, firstRun: true } }));
    expect(banner()?.textContent).toContain('Allow notifications');
    await send(board([], { permission: 'denied', settings: { ...settings, firstRun: true } }));
    expect(banner()?.textContent).toContain('Automation permission was denied');
  });

  it('AC25: busy/superseded replies change nothing', async () => {
    const { send, replyWith } = await setup();
    await send(board([row('a')]));
    for (const reply of ['busy', 'superseded'] as const) {
      replyWith(reply);
      fireEvent.click(card('a') as HTMLElement);
      await settle();
    }
    expect(banner()).toBeNull();
    expect(card('a')?.querySelector('.notice')).toBeNull();
  });

  it('QA-T6-001: keyboard focus survives a re-render', async () => {
    const { send } = await setup();
    await send(board([row('a'), row('b')]));
    (card('b') as HTMLElement).focus();
    await send(board([row('a', { age: '2m ago' }), row('b', { age: '2m ago' })]));
    expect(document.activeElement).toBe(card('b'));
  });

  it('QA-T6-004: dismissing a focused card moves focus to next, then previous, then the grid', async () => {
    const { send } = await setup();
    await send(board([row('a'), row('b'), row('c')]));
    (dismissButton('a') as HTMLButtonElement).focus();
    fireEvent.click(dismissButton('a') as HTMLButtonElement);
    await settle();
    expect(document.activeElement).toBe(card('b'));
    (card('c') as HTMLElement).focus();
    fireEvent.click(dismissButton('c') as HTMLButtonElement);
    await settle();
    expect(document.activeElement).toBe(card('b'));
    fireEvent.click(dismissButton('b') as HTMLButtonElement);
    await settle();
    expect(card('b')).toBeNull();
  });

  it('QA-T7-005: dismissing via ✕ while focus is outside the cards leaves focus where it was', async () => {
    const { send } = await setup();
    await send(board([row('a'), row('b')]));
    const outside = screen.getByRole('button', { name: 'Keep on Top' });
    outside.focus();
    fireEvent.click(dismissButton('a') as HTMLButtonElement);
    await settle();
    expect(document.activeElement).toBe(outside);
  });

  it('toggles a setting through the API', async () => {
    const { api, send } = await setup();
    await send(board([]));
    fireEvent.click(screen.getByRole('button', { name: 'Keep on Top' }));
    expect(api.setSetting).toHaveBeenCalledWith('keepOnTop', true);
  });

  it('copies the resume command through main and confirms it', async () => {
    const { api, send } = await setup();
    await send(board([row('a', { resume: 'copilot --resume=a' })]));
    fireEvent.click(within(card('a') as HTMLElement).getByRole('button', { name: /Copy resume/ }));
    await settle();
    expect(api.copyResume).toHaveBeenCalledWith('a');
    expect(api.focusSession).not.toHaveBeenCalled();
    expect(document.querySelector('.toast')?.textContent).toBe('Copied: copilot --resume=a');
  });

  describe('saved sessions', () => {
    const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
    const rows = () =>
      [...document.querySelectorAll<HTMLElement>('.saved-row')].map((row) => row.dataset.saved);

    const treePush = () =>
      board([row('c', { resume: 'cortex --resume c' })], {
        tree: {
          nodes: [
            { id: 'p', label: 'Parent', agent: 'cortex', live: false, owners: ['c'] },
            { id: 'c', label: 'Child', agent: 'cortex', live: true },
          ],
          edges: [{ id: 'p>c', source: 'p', target: 'c', kind: 'branch' }],
        },
      });
    // React Flow hides unmeasured nodes in jsdom, so these query the DOM rather than roles.
    const node = (id: string) => document.querySelector(`[data-node="${id}"]`) as HTMLElement;
    const button = (scope: HTMLElement, label: string) =>
      scope.querySelector(`button[aria-label="${label}"]`) as HTMLElement;

    it('AC11: Map tab shows the full session card for live nodes, Resume for closed ones', async () => {
      localStorage.setItem('nexus.tree.shown', '["c"]');
      const { api, send } = await setup();
      await send(treePush());
      fireEvent.click(tab('Map'));
      expect(grid()).toBeNull();
      expect(node('p').dataset.live).toBe('false');
      expect(node('c').querySelector('.session-card')).not.toBeNull();
      fireEvent.click(node('p').querySelector('button') as HTMLElement);
      await settle();
      expect(api.openSession).toHaveBeenCalledWith('p');
      expect(api.focusSession).not.toHaveBeenCalled();
      fireEvent.click(node('c').querySelector('.session-card') as HTMLElement);
      await settle();
      expect(api.focusSession).toHaveBeenCalledWith('c');
    });

    it('Branches and Linked are exclusive views that keep every card, and the pick is remembered', async () => {
      localStorage.setItem('nexus.tree.shown', '["c"]');
      localStorage.removeItem('nexus.tree.mode');
      const { send } = await setup();
      await send(treePush());
      fireEvent.click(tab('Map'));
      const toggle = (name: string) =>
        screen.getByRole('button', { name: new RegExp(`^${name}$`) });
      expect(toggle('Branches').getAttribute('aria-pressed')).toBe('true');
      expect(toggle('Linked').getAttribute('aria-pressed')).toBe('false');
      fireEvent.click(toggle('Linked'));
      expect(toggle('Linked').getAttribute('aria-pressed')).toBe('true');
      expect(toggle('Branches').getAttribute('aria-pressed')).toBe('false');
      expect(node('c')).not.toBeNull();
      expect(node('p')).not.toBeNull();
      expect(localStorage.getItem('nexus.tree.mode')).toBe('linked');
      fireEvent.click(toggle('Branches'));
      expect(toggle('Branches').getAttribute('aria-pressed')).toBe('true');
      expect(localStorage.getItem('nexus.tree.mode')).toBe('branches');
      localStorage.removeItem('nexus.tree.mode');
    });

    it('AC15: Branch and Copy resume on a tree card call the same actions as the Sessions tab', async () => {
      localStorage.setItem('nexus.tree.shown', '["c"]');
      const { api, send } = await setup();
      await send(treePush());
      fireEvent.click(tab('Map'));
      const card = node('c');
      expect((card.closest('.react-flow__node') as HTMLElement).style.pointerEvents).toBe('all');
      fireEvent.click(button(card, 'Branch'));
      await settle();
      expect(api.branchSession).toHaveBeenCalledWith('c');
      fireEvent.click(button(card, 'Copy resume'));
      await settle();
      expect(api.copyResume).toHaveBeenCalledWith('c');
      expect(api.focusSession).not.toHaveBeenCalled();
    });

    it('AC16: inactive family starts hidden; a card shows and hides it, and the choice survives a restart', async () => {
      localStorage.removeItem('nexus.tree.shown');
      const { send } = await setup();
      await send(treePush());
      fireEvent.click(tab('Map'));
      expect(node('p')).toBeNull();
      fireEvent.click(button(node('c'), 'Show inactive'));
      expect(node('p')).not.toBeNull();
      expect(JSON.parse(localStorage.getItem('nexus.tree.shown') ?? '[]')).toEqual(['c']);
      fireEvent.click(button(node('c'), 'Hide inactive'));
      expect(node('p')).toBeNull();
      expect(localStorage.getItem('nexus.tree.shown')).toBe('[]');
    });

    it('AC19: a linked Overlord shows on the tree as its full card with an Overlord tag', async () => {
      const { send } = await setup();
      await send(
        board([row('b')], {
          overlord: row('o'),
          tree: {
            nodes: [
              { id: 'o', label: 'Overlord', agent: 'cortex', live: true, overlord: true },
              { id: 'b', label: 'B', agent: 'cortex', live: true },
            ],
            edges: [{ id: 'o>b', source: 'o', target: 'b', kind: 'branch' }],
          },
        }),
      );
      fireEvent.click(tab('Map'));
      expect(node('o').querySelector('.session-card')).not.toBeNull();
      expect(node('o').querySelector('.overlord-tag')?.textContent).toBe('Overlord');
      expect(node('b').querySelector('.overlord-tag')).toBeNull();
    });

    it('AC17: tree cards clamp the title to one line', async () => {
      const { send } = await setup();
      await send(treePush());
      fireEvent.click(tab('Map'));
      expect(node('c').querySelector('.title')?.closest('[class*="line-clamp-1"]')).not.toBeNull();
    });

    it('Save on a card keeps it, and the Saved sessions tab lists it with its title', async () => {
      const { api, send } = await setup();
      await send(board([row('a', { resume: 'copilot --resume=a' })]));
      fireEvent.click(
        within(card('a') as HTMLElement).getByRole('button', { name: 'Save session' }),
      );
      await settle();
      expect(api.saveSession).toHaveBeenCalledWith('a');
      expect(api.focusSession).not.toHaveBeenCalled();
      expect(document.querySelector('.toast')?.textContent).toBe('Saved to Saved sessions');

      fireEvent.click(tab('Saved sessions'));
      expect(tab('Saved sessions').getAttribute('aria-selected')).toBe('true');
      expect(grid()).toBeNull();
      expect(rows()).toEqual(['a']);
      expect(document.querySelector('.saved-title')?.textContent).toBe('title-a');
    });

    it('saving twice says so and keeps one entry', async () => {
      const { send } = await setup();
      await send(board([row('a', { resume: 'copilot --resume=a' })]));
      const save = () =>
        fireEvent.click(
          within(card('a') as HTMLElement).getByRole('button', { name: 'Save session' }),
        );
      save();
      await settle();
      save();
      await settle();
      expect(document.querySelector('.toast')?.textContent).toBe(
        'Already saved: title and command updated',
      );
      fireEvent.click(tab('Saved sessions'));
      expect(rows()).toEqual(['a']);
    });

    it('no Save button on a session without a resume command', async () => {
      const { send } = await setup();
      await send(board([row('a', { resume: '' })]));
      expect(
        within(card('a') as HTMLElement).queryByRole('button', { name: 'Save session' }),
      ).toBeNull();
    });

    it('Open on a saved row reopens it through main', async () => {
      const { api, send } = await setup();
      await send(board([row('a', { resume: 'copilot --resume=a' })]));
      await api.saveSession('a');
      fireEvent.click(tab('Saved sessions'));
      await settle();
      fireEvent.click(screen.getByRole('button', { name: 'Open title-a' }));
      await settle();
      expect(api.openSaved).toHaveBeenCalledWith('a');
      expect(document.querySelector('.toast')?.textContent).toBe('Reopened in a new terminal');
    });

    it('AC37: pinning moves a row to the top, and a tag is searchable and removable', async () => {
      const { api, send } = await setup();
      await send(
        board([
          row('a', { resume: 'copilot --resume=a' }),
          row('b', { resume: 'copilot --resume=b' }),
        ]),
      );
      await api.saveSession('a');
      await api.saveSession('b');
      fireEvent.click(tab('Saved sessions'));
      await settle();
      expect(rows()).toEqual(['b', 'a']);
      fireEvent.click(screen.getByRole('button', { name: 'Pin title-a' }));
      await settle();
      expect(rows()).toEqual(['a', 'b']);
      const input = screen.getByLabelText('Add tag to title-b');
      fireEvent.change(input, { target: { value: 'zespri' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await settle();
      fireEvent.change(screen.getByLabelText('Search saved sessions'), {
        target: { value: 'zespri' },
      });
      expect(rows()).toEqual(['b']);
      fireEvent.click(screen.getByRole('button', { name: 'Remove tag zespri from title-b' }));
      await settle();
      expect(rows()).toEqual([]);
    });

    it('Remove asks first; Cancel keeps it, Confirm removes it', async () => {
      const { api, send } = await setup();
      await send(board([row('a', { resume: 'copilot --resume=a' })]));
      await api.saveSession('a');
      fireEvent.click(tab('Saved sessions'));
      await settle();
      fireEvent.click(screen.getByRole('button', { name: 'Remove title-a' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(api.removeSaved).not.toHaveBeenCalled();
      expect(rows()).toEqual(['a']);

      fireEvent.click(screen.getByRole('button', { name: 'Remove title-a' }));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm remove' }));
      await settle();
      expect(api.removeSaved).toHaveBeenCalledWith('a');
      expect(rows()).toEqual([]);
      expect(screen.getByText('No saved sessions yet')).toBeTruthy();
    });

    it('search narrows saved sessions by title or repo', async () => {
      const { api, send } = await setup();
      await send(board([]));
      await api.saveSession('a');
      await api.saveSession('b');
      fireEvent.click(tab('Saved sessions'));
      await settle();
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search saved sessions' }), {
        target: { value: 'TITLE-B' },
      });
      expect(rows()).toEqual(['b']);
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search saved sessions' }), {
        target: { value: 'zzz' },
      });
      expect(screen.getByText('No saved session matches')).toBeTruthy();
    });

    it('back on Sessions, the board shows again', async () => {
      const { send } = await setup();
      await send(board([row('a')]));
      fireEvent.click(tab('Saved sessions'));
      fireEvent.click(tab('^Sessions'));
      expect(ids()).toEqual(['a']);
    });
  });

  it('shows process-only sessions as Running with a best-guess note', async () => {
    const { send } = await setup();
    await send(board([row('a', { source: 'process', guess: true })]));
    expect(card('a')?.dataset.tone).toBe('unknown');
    expect(card('a')?.querySelector('.state-badge')?.textContent).toBe('Running');
    expect(card('a')?.querySelector('.guess')).toBeNull();
    expect((await info('a')).querySelector('.guess')).not.toBeNull();
  });

  it('shows every session by default, needs-you first', async () => {
    const { send } = await setup();
    await send(
      board([
        row('a', { state: 'needs-you' }),
        row('b', { state: 'thinking' }),
        row('c', { source: 'process' }),
      ]),
    );
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(document.querySelector('[data-tile]')).toBeNull();
    // The only tabs are the views; states are filter chips, not tabs.
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Map',
      'Sessions',
      'Brief',
      'Saved sessions',
    ]);
  });

  it('opens on the Map view', async () => {
    await setup(null);
    expect(screen.getByRole('tab', { name: 'Map' }).getAttribute('aria-selected')).toBe('true');
  });

  it('filters by any mix of states, with counts, and Show all clears them', async () => {
    const { send } = await setup();
    await send(
      board([
        row('a', { state: 'needs-you' }),
        row('b', { state: 'thinking' }),
        row('c', { source: 'process' }),
        row('d', { state: 'done' }),
      ]),
    );
    const chip = (bucket: string) =>
      document.querySelector<HTMLElement>(`[data-filter="${bucket}"]`) as HTMLElement;
    expect(chip('open').textContent).toContain('1');
    fireEvent.click(chip('thinking'));
    expect(ids()).toEqual(['b']);
    fireEvent.click(chip('waiting'));
    expect(ids()).toEqual(['a', 'b']);
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(ids()).toHaveLength(4);
  });

  it('searches every word across title, repo, branch, ticket and agent', async () => {
    const { send } = await setup();
    await send(
      board([
        row('a', { label: 'Fix login loop', repo: 'zespri-ui', branch: 'fix/login' }),
        row('b', { label: 'Node upgrade', ticket: 'MCS27-18', agent: 'cortex' }),
      ]),
    );
    const search = screen.getByRole('searchbox', { name: 'Search sessions' });
    fireEvent.change(search, { target: { value: 'mcs27' } });
    expect(ids()).toEqual(['b']);
    fireEvent.change(search, { target: { value: 'LOGIN zespri' } });
    expect(ids()).toEqual(['a']);
    fireEvent.change(search, { target: { value: 'login cortex' } });
    expect(ids()).toEqual([]);
    expect(document.querySelector('.empty')?.textContent).toContain('No sessions match');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(ids()).toHaveLength(2);
  });

  it('sorts by date and title, untitled last', async () => {
    const { send } = await setup();
    await send(
      board([
        row('a', { label: 'beta', updated: 2 }),
        row('b', { label: 'Alpha', updated: 3 }),
        row('c', { label: '', updated: 1 }),
      ]),
    );
    const sort = screen.getByRole('combobox', { name: 'Sort' });
    fireEvent.change(sort, { target: { value: 'title-asc' } });
    expect(ids()).toEqual(['b', 'a', 'c']);
    fireEvent.change(sort, { target: { value: 'title-desc' } });
    expect(ids()).toEqual(['a', 'b', 'c']);
    fireEvent.change(sort, { target: { value: 'newest' } });
    expect(ids()).toEqual(['b', 'a', 'c']);
    fireEvent.change(sort, { target: { value: 'oldest' } });
    expect(ids()).toEqual(['c', 'a', 'b']);
  });

  it('remembers sort and filters across launches', async () => {
    localStorage.setItem(
      'nexus.board',
      JSON.stringify({ sort: 'oldest', filters: ['thinking', 'bogus'] }),
    );
    const { send } = await setup();
    await send(
      board([
        row('a', { state: 'thinking', updated: 2 }),
        row('b', { state: 'thinking', updated: 1 }),
        row('c'),
      ]),
    );
    expect(ids()).toEqual(['b', 'a']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), {
      target: { value: 'newest' },
    });
    expect(JSON.parse(localStorage.getItem('nexus.board') ?? '{}')).toEqual({
      sort: 'newest',
      filters: ['thinking'],
    });
  });

  it('ignores unreadable saved preferences', async () => {
    localStorage.setItem('nexus.board', '{nope');
    const { send } = await setup();
    await send(board([row('a'), row('b')]));
    expect(ids()).toEqual(['a', 'b']);
  });

  it('AC39: a hovered card stays on screen and in place when it stops matching', async () => {
    const { send } = await setup();
    await send(board([row('a', { state: 'thinking' }), row('b', { state: 'thinking' })]));
    fireEvent.click(document.querySelector('[data-filter="thinking"]') as HTMLElement);
    fireEvent.mouseEnter(grid() as HTMLElement);
    await send(board([row('b', { state: 'thinking' }), row('a', { state: 'done' })]));
    expect(ids()).toEqual(['a', 'b']);
    fireEvent.mouseLeave(grid() as HTMLElement);
    expect(ids()).toEqual(['b']);
  });

  it('puts the needs-you count in the window title', async () => {
    const { send } = await setup();
    await send(board([row('a', { state: 'needs-you' })], { needsYouCount: 1 }));
    expect(document.title).toBe('(1) Nexus');
    await send(board([]));
    expect(document.title).toBe('Nexus');
  });

  it('AC15: the Brief card has its own tab, off the Sessions tab, and follows pushes', async () => {
    const { api, send, sendBrief } = await setup();
    expect(api.getBrief).toHaveBeenCalled();
    await send(board([row('a')]));
    expect(document.querySelector('.brief-card')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Brief' }));
    const brief = document.querySelector<HTMLElement>('.brief-card');
    expect(brief).not.toBeNull();
    expect(card('a')).toBeNull();
    await sendBrief({ brief: null, state: 'missing', provider: null });
    expect(brief?.dataset.state).toBe('missing');
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    expect(api.runBrief).toHaveBeenCalled();
  });
});

describe('pinned Overlord card (AC70, AC71)', () => {
  const pinned = () => document.querySelector<HTMLElement>('.overlord-card');

  it('AC70: shows "Not running" at the top of Sessions when there is no Overlord session', async () => {
    const { send } = await setup();
    await send(board([row('a')]));
    expect(pinned()?.textContent).toContain('Overlord');
    expect(pinned()?.textContent).toContain('Not running');
    expect(pinned()?.compareDocumentPosition(card('a') as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it.each([
    ['thinking', 'Thinking'],
    ['needs-you', 'Waiting on you'],
    ['done', 'Your turn'],
    ['idle', 'Open'],
  ] as const)('AC70: a live %s Overlord reads %s and is not in the grid', async (state, label) => {
    const { send } = await setup();
    await send(board([row('a')], { overlord: row('o', { label: 'Overlord', state }) }));
    expect(pinned()?.textContent).toContain(label);
    expect(pinned()?.textContent).not.toContain('Not running');
    expect(ids()).toEqual(['a']);
  });

  it('AC70: clicking the live Overlord focuses its terminal', async () => {
    const { send, api } = await setup();
    await send(board([], { overlord: row('o', { label: 'Overlord', state: 'thinking' }) }));
    fireEvent.click(within(pinned() as HTMLElement).getByRole('button', { name: /Thinking/ }));
    await settle();
    expect(api.focusSession).toHaveBeenCalledWith('o');
  });

  it.each([
    ['opened', 'Overlord started'],
    ['denied', 'Nexus isn’t allowed to control Terminal'],
    ['error', 'Couldn’t start Overlord'],
  ] as const)('AC71: Activate Overlord → %s shows "%s"', async (reply, note) => {
    const { send, api, overlordWith } = await setup();
    overlordWith(reply);
    await send(board([]));
    fireEvent.click(screen.getByRole('button', { name: 'Activate Overlord' }));
    await settle();
    expect(api.activateOverlord).toHaveBeenCalledWith();
    expect(pinned()?.textContent).toContain(note);
  });
});
