/**
 * RED tests for ~/.ai/Knowledge/nexus/tmux-launch-paths-spec.md (AC1-AC6, AC8-AC14, handler side).
 *
 * New IpcDeps assumed (see the report):
 *  - startOwnedWith(req: OwnedLaunchRequest): Promise<'opened' | 'unavailable' | 'error'>
 *      structured request, never a shell string: { kind, agent, cwd, prompt, env, worktreeSlug? }
 *      or { kind: 'overlord', code }.
 *  - tabContent(record): Promise<'agent-only' | 'other' | 'unknown'>
 *  - embeddedReady(): boolean   pre-flight, checked before anything else; false/missing -> 'unavailable'
 *  - confirmTransfer({ kind: 'busy', record, lost }): Promise<'go' | 'cancel'>   (busy only)
 *  - transferSession replies include 'unavailable' and 'other-content' (warn-only refusal)
 *  - handlers.transferSession(id): Promise<TransferReply>
 */
import { describe, expect, it, type Mock, vi } from 'vitest';
import type { SessionRecord } from '../core/record';
import { createIpcHandlers, type IpcDeps } from './ipc';

const ID = '125ef8fc-afd7-487f-8a01-d9c8e09ab86c';
const AT = '2026-11-30T03:40:00.000Z';

const rec = (id: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  agent: 'cortex',
  sessionId: id,
  cwd: '/r',
  repo: 'nexus',
  branch: 'main',
  ticket: '',
  title: 'Auth',
  state: 'idle',
  waitingFor: '',
  tty: '/dev/ttys004',
  termSessionId: '',
  started: 1,
  updated: 2,
  ...over,
});

const baseDeps = (records: SessionRecord[], over: Partial<IpcDeps> = {}): IpcDeps => ({
  record: (id: string) => records.find((r) => r.sessionId === id),
  focus: vi.fn(async () => 'ok' as const),
  dismiss: vi.fn(),
  settings: vi.fn(() => ({ keepOnTop: false, notifyDetails: false, firstRun: false })),
  setSetting: vi.fn(),
  openCommand: vi.fn(async (_c: string) => 'opened' as const),
  branchName: () => 'Auth (branch 1)',
  now: () => new Date(AT),
  ...over,
});

type ConfirmAsk = Parameters<NonNullable<IpcDeps['confirmTransfer']>>[0];

/** The vi.fn behind a dep, for call inspection; the dep is always a mock in these tests. */
const mocked = <K extends keyof IpcDeps>(deps: IpcDeps, key: K) =>
  deps[key] as unknown as Mock<Extract<NonNullable<IpcDeps[K]>, (...args: never[]) => unknown>>;

const handlers = (deps: IpcDeps) => createIpcHandlers(deps);

type Req = Record<string, unknown> & { env?: Record<string, string>; prompt?: string };
const firstReq = (deps: IpcDeps): Req => mocked(deps, 'startOwnedWith').mock.calls[0]?.[0] as Req;

describe('AC1: Branch starts in the embedded tmux terminal', () => {
  const setup = (over: Record<string, unknown> = {}) => {
    const deps = baseDeps([rec(ID)], {
      startOwnedWith: vi.fn(async () => 'opened' as const),
      ...over,
    });
    return { deps, h: handlers(deps) };
  };

  it('AC1: starts an owned session for the parent and opens no Terminal window', async () => {
    const { deps, h } = setup();
    expect(await h.branchSession(ID)).toBe('opened');
    expect(deps.startOwnedWith).toHaveBeenCalledTimes(1);
    expect(firstReq(deps)).toMatchObject({ kind: 'branch', agent: 'cortex', cwd: '/r' });
    expect(deps.openCommand).not.toHaveBeenCalled();
  });

  it('AC1: the branch carries the parent link, pinned time and title; prompt mentions the parent', async () => {
    const { deps, h } = setup();
    await h.branchSession(ID);
    const req = firstReq(deps);
    expect(req.env).toMatchObject({
      NEXUS_PREVIOUS_SESSION: ID,
      NEXUS_LINK_KIND: 'branch',
      NEXUS_SESSION_TITLE: 'Auth (branch 1)',
    });
    expect(req.prompt).toContain(ID);
    expect(req.prompt).toContain(`--before ${AT}`);
  });

  it('AC1: the worktree choice follows the setting (slug on, none off)', async () => {
    const on = setup();
    await on.h.branchSession(ID);
    expect(firstReq(on.deps).worktreeSlug).toBe('auth-branch-1');
    const off = setup({ worktreeForks: () => false });
    await off.h.branchSession(ID);
    expect(firstReq(off.deps).worktreeSlug).toBeUndefined();
  });
});

describe('AC2: Continue starts in tmux with the parent link and title', () => {
  const setup = (over: Record<string, unknown> = {}) => {
    const order: string[] = [];
    const deps = baseDeps([rec(ID, { title: 'Auth' })], {
      writeHandover: vi.fn(async () => {
        order.push('handover');
      }),
      startOwnedWith: vi.fn(async () => {
        order.push('start');
        return 'opened' as const;
      }),
      ...over,
    });
    return { deps, h: handlers(deps), order };
  };

  it('AC2: carries NEXUS_PREVIOUS_SESSION and NEXUS_SESSION_TITLE, after the handover, with no Terminal window', async () => {
    const { deps, h, order } = setup();
    expect(await h.continueSession(ID)).toBe('opened');
    expect(firstReq(deps)).toMatchObject({ kind: 'continue', agent: 'cortex', cwd: '/r' });
    expect(firstReq(deps).env).toMatchObject({
      NEXUS_PREVIOUS_SESSION: ID,
      NEXUS_SESSION_TITLE: 'Auth (cont.)',
    });
    expect(firstReq(deps).prompt).toContain(ID);
    expect(order).toEqual(['handover', 'start']);
    expect(deps.openCommand).not.toHaveBeenCalled();
  });

  it('AC2: a continuation is not marked as a branch', async () => {
    const { deps, h } = setup();
    await h.continueSession(ID);
    expect(firstReq(deps).env).not.toHaveProperty('NEXUS_LINK_KIND');
  });
});

describe('AC3: Overlord starts in tmux', () => {
  const setup = (over: Record<string, unknown> = {}) => {
    const deps = baseDeps([], {
      liveOverlord: () => undefined,
      claimOverlordLaunch: vi.fn(async () => 'c0ffee1234'),
      overlordCommand: (code: string) => `cd ~ && NEXUS_ROLE=overlord:${code} overlord -- 'p'`,
      startOwnedWith: vi.fn(async () => 'opened' as const),
      ...over,
    });
    return { deps, h: handlers(deps) };
  };

  it('AC3: starts the owned Overlord with the one-time launch code and opens no Terminal window', async () => {
    const { deps, h } = setup();
    expect(await h.activateOverlord()).toBe('opened');
    expect(deps.startOwnedWith).toHaveBeenCalledWith({ kind: 'overlord', code: 'c0ffee1234' });
    expect(deps.openCommand).not.toHaveBeenCalled();
  });

  it('AC3: a launch still pending starts nothing in either place', async () => {
    const { deps, h } = setup({ claimOverlordLaunch: vi.fn(async () => null) });
    expect(await h.activateOverlord()).toBe('pending');
    expect(deps.startOwnedWith).not.toHaveBeenCalled();
    expect(deps.openCommand).not.toHaveBeenCalled();
  });

  it('AC3: a live Overlord is still focused, not duplicated', async () => {
    const live = rec('o', { role: 'overlord', tty: '/dev/ttys009' });
    const { deps, h } = setup({ liveOverlord: () => live });
    expect(await h.activateOverlord()).toBe('focused');
    expect(deps.startOwnedWith).not.toHaveBeenCalled();
  });
});

describe('AC4: fall back to Terminal.app only when tmux is unavailable', () => {
  const actions: [string, (h: ReturnType<typeof handlers>) => Promise<unknown>, RegExp][] = [
    ['branch', (h) => h.branchSession(ID), /NEXUS_LINK_KIND=branch/],
    ['continue', (h) => h.continueSession(ID), /NEXUS_SESSION_TITLE='Auth \(cont\.\)'/],
    ['overlord', (h) => h.activateOverlord(), /NEXUS_ROLE=overlord:c0ffee1234/],
  ];
  const make = (start?: IpcDeps['startOwnedWith']) =>
    baseDeps([rec(ID)], {
      liveOverlord: () => undefined,
      claimOverlordLaunch: vi.fn(async () => 'c0ffee1234'),
      overlordCommand: (code: string) => `cd ~ && NEXUS_ROLE=overlord:${code} overlord -- 'p'`,
      ...(start ? { startOwnedWith: start } : {}),
    });

  it.each(actions)(
    'AC4: %s uses the existing Terminal.app command when tmux is unavailable',
    async (_n, act, pattern) => {
      const deps = make(vi.fn(async () => 'unavailable' as const));
      expect(await act(handlers(deps))).toBe('opened');
      expect(deps.openCommand).toHaveBeenCalledTimes(1);
      expect(mocked(deps, 'openCommand').mock.calls[0]?.[0]).toMatch(pattern);
    },
  );

  it.each(actions)(
    'AC4: %s with tmux present but the start failing reports error and opens no Terminal window',
    async (_n, act) => {
      const deps = make(vi.fn(async () => 'error' as const));
      expect(await act(handlers(deps))).toBe('error');
      expect(deps.startOwnedWith).toHaveBeenCalledTimes(1);
      expect(deps.openCommand).not.toHaveBeenCalled();
    },
  );

  it.each(actions)(
    'AC4: %s whose owned start throws is an error, never a silent Terminal window',
    async (_n, act) => {
      const deps = make(
        vi.fn(async () => {
          throw new Error('tmux exploded');
        }),
      );
      expect(await act(handlers(deps))).toBe('error');
      expect(deps.openCommand).not.toHaveBeenCalled();
    },
  );
});

describe('AC5: only validated, structured input reaches the pty', () => {
  const ALLOWED_KEYS = ['kind', 'agent', 'cwd', 'prompt', 'env', 'worktreeSlug'];
  const make = (record: SessionRecord) =>
    baseDeps([record], { startOwnedWith: vi.fn(async () => 'opened' as const) });

  it.each(['zsh', 'bash', 'cortex; rm -rf ~', ''])(
    'AC5: agent %j never reaches the pty',
    async (agent) => {
      const deps = make(rec(ID, { agent }));
      const h = handlers(deps);
      expect(await h.branchSession(ID)).toBe('invalid');
      expect(await h.continueSession(ID)).toBe('invalid');
      expect(deps.startOwnedWith).not.toHaveBeenCalled();
      expect(deps.openCommand).not.toHaveBeenCalled();
    },
  );

  it('AC5: a record without a folder never reaches the pty', async () => {
    const deps = make(rec(ID, { cwd: '' }));
    const h = handlers(deps);
    expect(await h.branchSession(ID)).toBe('invalid');
    expect(await h.continueSession(ID)).toBe('invalid');
    expect(deps.startOwnedWith).not.toHaveBeenCalled();
  });

  it.each(['../x', '.hidden', 'a b', 'a;b', 'x'.repeat(129), 'proc-cortex-9'])(
    'AC5: session id %j is refused before any start',
    async (id) => {
      const deps = baseDeps([rec('proc-cortex-9')], {
        startOwnedWith: vi.fn(async () => 'opened' as const),
      });
      const h = handlers(deps);
      expect(await h.branchSession(id)).toBe('invalid');
      expect(await h.continueSession(id)).toBe('invalid');
      expect(deps.startOwnedWith).not.toHaveBeenCalled();
      expect(deps.openCommand).not.toHaveBeenCalled();
    },
  );

  it('AC5: a hostile title travels only as data (env value / prompt), never as a command field', async () => {
    const title = `x'; touch /tmp/pwned; echo '$(id)`;
    const deps = make(rec(ID, { title }));
    await handlers(deps).continueSession(ID);
    const req = firstReq(deps);
    expect(Object.keys(req).every((key) => ALLOWED_KEYS.includes(key))).toBe(true);
    for (const [key, value] of Object.entries(req)) {
      if (key === 'env' || key === 'prompt') continue;
      expect(String(value)).not.toContain('touch /tmp/pwned');
    }
  });
});

describe('AC6: new cards from Branch, Continue and Overlord are owned cards', () => {
  it('AC6: a card started in tmux (nexusSession set) is closed and focused through the owned route, never Terminal.app', async () => {
    const child = rec('child', { nexusSession: 'nx-0123abcd', previousSessionId: ID });
    const deps = baseDeps([child], {
      routeOf: (r: SessionRecord) => ({ kind: 'owned', session: r.nexusSession ?? '' }),
      ownedClose: vi.fn(async () => 'closed' as const),
      ownedFocus: vi.fn(async () => 'ok' as const),
      closeTty: vi.fn(async () => 'closed' as const),
      confirmClose: vi.fn(async () => 'close' as const),
      startOwnedWith: vi.fn(async () => 'opened' as const),
    });
    const h = handlers(deps);
    await h.branchSession(ID);
    expect(await h.focusSession('child')).toBe('ok');
    expect(await h.closeSession('child')).toBe('closed');
    expect(deps.ownedFocus).toHaveBeenCalledWith('nx-0123abcd');
    expect(deps.ownedClose).toHaveBeenCalledWith('nx-0123abcd');
    expect(deps.focus).not.toHaveBeenCalled();
    expect(deps.closeTty).not.toHaveBeenCalled();
  });
});

/* ---------------------------------------------------------------- Transfer */

const TTY = '/dev/ttys004';
type Reply = unknown;

const transferSetup = (record: SessionRecord = rec(ID), over: Record<string, unknown> = {}) => {
  const calls: string[] = [];
  let tabOpen = true;
  const deps = baseDeps([record], {
    canJudgeLiveness: () => true,
    embeddedReady: () => true,
    isGone: () => !tabOpen,
    routeOf: (r: SessionRecord) =>
      r.nexusSession
        ? { kind: 'owned', session: r.nexusSession }
        : { kind: 'terminal-tab', tty: r.tty },
    tabContent: vi.fn(async () => 'agent-only' as const),
    confirmTransfer: vi.fn(async () => 'go' as const),
    closeTty: vi.fn(async (tty: string) => {
      calls.push(`close:${tty}`);
      tabOpen = false;
      return 'closed' as const;
    }),
    resumeOwned: vi.fn(async (t: { id: string }) => {
      calls.push(`resume:${t.id}`);
      return 'opened' as const;
    }),
    startFreshOwned: vi.fn(async () => 'opened' as const),
    removeRecord: vi.fn(async () => undefined),
    ledgerInfo: () => ({ agent: record.agent, cwd: record.cwd }),
    ...over,
  });
  return { deps, calls, h: handlers(deps), setTabOpen: (v: boolean) => (tabOpen = v) };
};

describe('AC7: Transfer applies only to non-owned cards with a live tab and a Nexus record', () => {
  const never = async (
    record: SessionRecord | undefined,
    id: string,
    over: Record<string, unknown> = {},
  ) => {
    const { deps, h } = transferSetup(record ?? rec('other'), over);
    const reply: Reply = await h.transferSession(id);
    expect(reply).toBe('invalid');
    expect(deps.closeTty).not.toHaveBeenCalled();
    expect(deps.resumeOwned).not.toHaveBeenCalled();
  };

  it('AC7: an owned card is refused (already in tmux)', () =>
    never(rec(ID, { nexusSession: 'nx-0123abcd' }), ID));
  it('AC7: a card whose Terminal tab is gone is refused', () =>
    never(rec(ID), ID, { isGone: () => true }));
  it('AC7: a card with no tty has no tab to move', () => never(rec(ID, { tty: '' }), ID));
  it('AC7: a process-only row has no Nexus record and is refused', () =>
    never(rec('proc-cortex-9'), 'proc-cortex-9'));
  it('AC7: an unknown id (no record) is refused', () => never(rec(ID), 'unknown-id'));
  it.each(['../x', '', 42, null, 'a b'])('AC7/AC5: invalid id %j is refused', (id) =>
    never(rec(ID), id as string),
  );
  it('AC5: an agent outside cortex|copilot is refused', () => never(rec(ID, { agent: 'zsh' }), ID));
});

describe('AC8: idle and waiting transfer at once; busy asks first', () => {
  it.each(['idle', 'needs-you'] as const)(
    'AC8: %s transfers with no confirmation',
    async (state) => {
      const { deps, h } = transferSetup(rec(ID, { state }));
      expect(await h.transferSession(ID)).toBe('transferred');
      expect(deps.confirmTransfer).not.toHaveBeenCalled();
    },
  );

  it('AC8: busy asks, naming what would be lost, before anything closes', async () => {
    const { deps, h, calls } = transferSetup(rec(ID, { state: 'thinking' }), {
      confirmTransfer: vi.fn(async () => {
        calls.push('confirm');
        return 'go' as const;
      }),
    });
    expect(await h.transferSession(ID)).toBe('transferred');
    const ask = mocked(deps, 'confirmTransfer').mock.calls[0]?.[0] as ConfirmAsk;
    expect(ask.kind).toBe('busy');
    expect(ask.record.sessionId).toBe(ID);
    expect(typeof ask.lost).toBe('string');
    expect(ask.lost.length).toBeGreaterThan(0);
    expect(calls).toEqual(['confirm', `close:${TTY}`, `resume:${ID}`]);
  });

  it('AC8: declining the busy question changes nothing', async () => {
    const { deps, h } = transferSetup(rec(ID, { state: 'thinking' }), {
      confirmTransfer: vi.fn(async () => 'cancel' as const),
    });
    expect(await h.transferSession(ID)).toBe('cancelled');
    expect(deps.closeTty).not.toHaveBeenCalled();
    expect(deps.resumeOwned).not.toHaveBeenCalled();
  });
});

describe('AC9: close the tab first, then resume the same id, under the per-id lock', () => {
  it('AC9: order is close tab, then resume in tmux; no Terminal window opens', async () => {
    const { deps, h, calls } = transferSetup();
    expect(await h.transferSession(ID)).toBe('transferred');
    expect(calls).toEqual([`close:${TTY}`, `resume:${ID}`]);
    expect(deps.openCommand).not.toHaveBeenCalled();
  });

  it('AC9: if the tab will not close, nothing is resumed (that would run the session twice)', async () => {
    const { deps, h } = transferSetup(rec(ID), {
      closeTty: vi.fn(async () => 'still-running' as const),
    });
    expect(await h.transferSession(ID)).not.toBe('transferred');
    expect(deps.resumeOwned).not.toHaveBeenCalled();
  });

  it.each([
    ['false', { embeddedReady: () => false }],
    ['missing', { embeddedReady: undefined }],
  ])(
    'AC9: embeddedReady %s -> unavailable; the tab is not closed and nothing is resumed',
    async (_n, over) => {
      const { deps, h } = transferSetup(rec(ID), over);
      expect(await h.transferSession(ID)).toBe('unavailable');
      expect(deps.closeTty).not.toHaveBeenCalled();
      expect(deps.resumeOwned).not.toHaveBeenCalled();
      expect(deps.openCommand).not.toHaveBeenCalled();
    },
  );

  it('AC9: the pre-flight comes before the busy question: no point asking what cannot happen', async () => {
    const { deps, h } = transferSetup(rec(ID, { state: 'thinking' }), {
      embeddedReady: () => false,
    });
    expect(await h.transferSession(ID)).toBe('unavailable');
    expect(deps.confirmTransfer).not.toHaveBeenCalled();
    expect(deps.closeTty).not.toHaveBeenCalled();
  });

  it('AC9: embeddedReady is consulted before closeTty on a normal transfer', async () => {
    const order: string[] = [];
    const { h } = transferSetup(rec(ID), {
      embeddedReady: vi.fn(() => {
        order.push('ready');
        return true;
      }),
      closeTty: vi.fn(async () => {
        order.push('close');
        return 'closed' as const;
      }),
    });
    expect(await h.transferSession(ID)).toBe('transferred');
    expect(order).toEqual(['ready', 'close']);
  });

  it('AC9: an unavailable refusal releases the lock', async () => {
    let ready = false;
    const { deps, h } = transferSetup(rec(ID), { embeddedReady: () => ready });
    expect(await h.transferSession(ID)).toBe('unavailable');
    ready = true;
    expect(await h.transferSession(ID)).toBe('transferred');
    expect(deps.closeTty).toHaveBeenCalledTimes(1);
  });

  it('AC9: a double click runs one transfer; the second is told it is busy', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps, h, calls } = transferSetup(rec(ID), {
      closeTty: vi.fn(async (tty: string) => {
        calls.push(`close:${tty}`);
        await gate;
        return 'closed' as const;
      }),
    });
    const first = h.transferSession(ID);
    const second = await h.transferSession(ID);
    expect(second).toBe('busy');
    release();
    expect(await first).toBe('transferred');
    expect(deps.closeTty).toHaveBeenCalledTimes(1);
    expect(deps.resumeOwned).toHaveBeenCalledTimes(1);
  });

  it('AC9: shares its lock with Resume here: a resume under way blocks Transfer on the same id', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gone = true;
    const { deps, h } = transferSetup(rec(ID), {
      isGone: () => gone,
      resumeOwned: vi.fn(async () => {
        await gate;
        return 'opened' as const;
      }),
    });
    const resuming = h.openSession(ID);
    await Promise.resolve();
    gone = false;
    expect(await h.transferSession(ID)).toBe('busy');
    expect(deps.closeTty).not.toHaveBeenCalled();
    release();
    await resuming;
  });

  it('AC9: the lock is released after a refusal, so a later attempt can proceed', async () => {
    let answer: 'cancel' | 'go' = 'cancel';
    const { h, deps } = transferSetup(rec(ID, { state: 'thinking' }), {
      confirmTransfer: vi.fn(async () => answer),
    });
    expect(await h.transferSession(ID)).toBe('cancelled');
    answer = 'go';
    expect(await h.transferSession(ID)).toBe('transferred');
    expect(deps.resumeOwned).toHaveBeenCalledTimes(1);
  });
});

describe('AC10: a tab holding anything besides the agent is warned about, never closed', () => {
  it.each(['go', 'cancel'] as const)(
    'AC10: other content is refused as other-content whatever confirm would say (%s); nothing closes',
    async (answer) => {
      const { deps, h } = transferSetup(rec(ID), {
        tabContent: vi.fn(async () => 'other' as const),
        confirmTransfer: vi.fn(async () => answer),
      });
      expect(await h.transferSession(ID)).toBe('other-content');
      expect(deps.closeTty).not.toHaveBeenCalled();
      expect(deps.resumeOwned).not.toHaveBeenCalled();
      expect(deps.removeRecord).not.toHaveBeenCalled();
      expect(deps.dismiss).not.toHaveBeenCalled();
    },
  );

  it('AC10: a busy agent with other content is still refused, not offered a close', async () => {
    const { deps, h } = transferSetup(rec(ID, { state: 'thinking' }), {
      tabContent: vi.fn(async () => 'other' as const),
      confirmTransfer: vi.fn(async () => 'go' as const),
    });
    expect(await h.transferSession(ID)).toBe('other-content');
    expect(deps.closeTty).not.toHaveBeenCalled();
    expect(deps.resumeOwned).not.toHaveBeenCalled();
  });

  it('AC10: confirmTransfer is never offered an other-content question (no "go" path that closes)', async () => {
    const { deps, h } = transferSetup(rec(ID), {
      tabContent: vi.fn(async () => 'other' as const),
    });
    await h.transferSession(ID);
    for (const [ask] of mocked(deps, 'confirmTransfer').mock.calls)
      expect(ask.kind).not.toBe('other-content');
  });

  it('AC10: the refusal does not leave the lock held', async () => {
    let content: 'other' | 'agent-only' = 'other';
    const { deps, h } = transferSetup(rec(ID), { tabContent: vi.fn(async () => content) });
    expect(await h.transferSession(ID)).toBe('other-content');
    content = 'agent-only';
    expect(await h.transferSession(ID)).toBe('transferred');
    expect(deps.closeTty).toHaveBeenCalledTimes(1);
  });
});

describe('AC11: resume fails after the tab closed', () => {
  const failing = () =>
    transferSetup(rec(ID), { resumeOwned: vi.fn(async () => 'failed' as const) });

  it('AC11: reports failure, keeps the record and does not retry or open Terminal', async () => {
    const { deps, h } = failing();
    expect(await h.transferSession(ID)).toBe('failed');
    expect(deps.removeRecord).not.toHaveBeenCalled();
    expect(deps.dismiss).not.toHaveBeenCalled();
    expect(deps.resumeOwned).toHaveBeenCalledTimes(1);
    expect(deps.openCommand).not.toHaveBeenCalled();
  });

  it('AC11: a later click resumes the kept record, and Start fresh works in the same folder', async () => {
    const { deps, h } = failing();
    await h.transferSession(ID);
    mocked(deps, 'resumeOwned').mockResolvedValueOnce('opened');
    expect(await h.openSession(ID)).toBe('reopened');
    expect(await h.startFresh(ID)).toBe('opened');
    expect(deps.startFreshOwned).toHaveBeenCalledWith({ agent: 'cortex', cwd: '/r' });
  });
});

describe('AC12: after Transfer the card is owned and labelled resumed', () => {
  it('AC12: goes through the same resumeOwned that stamps "resumed" (not a separate path)', async () => {
    const { deps, h } = transferSetup();
    await h.transferSession(ID);
    expect(deps.resumeOwned).toHaveBeenCalledTimes(1);
    expect(deps.startFreshOwned).not.toHaveBeenCalled();
  });
});

describe('AC13: the resumed session keeps the same id', () => {
  it.each(['cortex', 'copilot'])(
    'AC13: %s is resumed with exactly its own id, agent and folder, nothing else',
    async (agent) => {
      const { deps, h } = transferSetup(rec(ID, { agent, cwd: '/w/x' }));
      await h.transferSession(ID);
      expect(mocked(deps, 'resumeOwned').mock.calls[0]?.[0]).toStrictEqual({
        agent,
        cwd: '/w/x',
        id: ID,
      });
    },
  );
});

describe('AC14: Transfer fails closed when liveness is unknown', () => {
  const refused = async (over: Record<string, unknown>) => {
    const { deps, h } = transferSetup(rec(ID), over);
    expect(await h.transferSession(ID)).toBe('unknown-liveness');
    expect(deps.closeTty).not.toHaveBeenCalled();
    expect(deps.resumeOwned).not.toHaveBeenCalled();
    expect(deps.confirmTransfer).not.toHaveBeenCalled();
  };

  it('AC14: before the first process scan, nothing is closed or resumed', () =>
    refused({ canJudgeLiveness: () => false }));
  it('AC14: if the tab contents cannot be read, nothing is closed or resumed', () =>
    refused({ tabContent: vi.fn(async () => 'unknown' as const) }));
  it('AC14: if the tab check itself throws, nothing is closed or resumed', () =>
    refused({
      tabContent: vi.fn(async () => {
        throw new Error('ps failed');
      }),
    }));
  it('AC14: with no tab check wired at all, it still refuses', () =>
    refused({ tabContent: undefined }));
});

// ---------------------------------------------------------------------------------------------
// QA round: new deps assumed (all optional, fail closed when missing where noted)
//  - resumeReady(target: { agent, cwd, id }): boolean | Promise<boolean>
//      usable tmux AND resolveResume ok (cwd exists, id valid). Checked before the busy dialog and
//      again, under the lock, before closeTty. false -> refusal, tab untouched.
//  - agentAlive(record): Promise<boolean>   after closeTty 'still-running' | 'error'; missing = alive.
//  - in-flight guard keyed `kind:id`; a concurrent duplicate replies 'busy' and launches nothing.
// ---------------------------------------------------------------------------------------------
const REFUSALS = ['unavailable', 'invalid', 'other-content'];

describe('AC9/AC10 QA-001: pre-flight and re-validation around the confirm dialog', () => {
  it('AC9 QA-001: resumeReady is asked before the busy dialog; false refuses with the tab untouched', async () => {
    const order: string[] = [];
    const resumeReady = vi.fn(() => {
      order.push('ready');
      return false;
    });
    const { deps, h } = transferSetup(rec(ID, { state: 'thinking' }), {
      resumeReady,
      confirmTransfer: vi.fn(async () => {
        order.push('confirm');
        return 'go' as const;
      }),
    });
    const reply = await h.transferSession(ID);
    expect(REFUSALS).toContain(reply);
    expect(resumeReady).toHaveBeenCalledWith({ agent: 'cortex', cwd: '/r', id: ID });
    expect(order).not.toContain('confirm');
    expect(deps.closeTty).not.toHaveBeenCalled();
    expect(deps.resumeOwned).not.toHaveBeenCalled();
  });

  it('AC9 QA-001: a folder or id the resume would refuse (resumeReady false) never closes an idle tab', async () => {
    const { deps, h } = transferSetup(rec(ID, { cwd: '/gone/folder' }), {
      resumeReady: vi.fn(async () => false),
    });
    expect(REFUSALS).toContain(await h.transferSession(ID));
    expect(deps.closeTty).not.toHaveBeenCalled();
  });

  it('AC9 QA-001: after "go" everything is re-checked under the lock before closeTty', async () => {
    const order: string[] = [];
    const { deps, h } = transferSetup(rec(ID, { state: 'thinking' }), {
      embeddedReady: vi.fn(() => {
        order.push('embedded');
        return true;
      }),
      resumeReady: vi.fn(() => {
        order.push('ready');
        return true;
      }),
      tabContent: vi.fn(async () => {
        order.push('tab');
        return 'agent-only' as const;
      }),
      confirmTransfer: vi.fn(async () => {
        order.push('confirm');
        return 'go' as const;
      }),
    });
    expect(await h.transferSession(ID)).toBe('transferred');
    const after = order.slice(order.indexOf('confirm') + 1);
    expect(after).toEqual(expect.arrayContaining(['embedded', 'ready', 'tab']));
    expect(mocked(deps, 'closeTty')).toHaveBeenCalledTimes(1);
  });

  it('AC9 QA-001: tmux or the folder going away during the dialog stops the close', async () => {
    let ready = true;
    const { deps, h } = transferSetup(rec(ID, { state: 'thinking' }), {
      resumeReady: vi.fn(() => ready),
      confirmTransfer: vi.fn(async () => {
        ready = false;
        return 'go' as const;
      }),
    });
    expect(REFUSALS).toContain(await h.transferSession(ID));
    expect(deps.closeTty).not.toHaveBeenCalled();
    expect(deps.resumeOwned).not.toHaveBeenCalled();
  });

  it('AC10 QA-001: a tab that gained other content during the dialog is refused, not closed', async () => {
    let content: 'agent-only' | 'other' = 'agent-only';
    const { deps, h } = transferSetup(rec(ID, { state: 'thinking' }), {
      tabContent: vi.fn(async () => content),
      confirmTransfer: vi.fn(async () => {
        content = 'other';
        return 'go' as const;
      }),
    });
    expect(await h.transferSession(ID)).toBe('other-content');
    expect(deps.closeTty).not.toHaveBeenCalled();
    expect(deps.resumeOwned).not.toHaveBeenCalled();
  });

  it('AC14 QA-001: liveness becoming unknown during the dialog also fails closed', async () => {
    let content: 'agent-only' | 'unknown' = 'agent-only';
    const { deps, h } = transferSetup(rec(ID, { state: 'thinking' }), {
      tabContent: vi.fn(async () => content),
      confirmTransfer: vi.fn(async () => {
        content = 'unknown';
        return 'go' as const;
      }),
    });
    expect(await h.transferSession(ID)).toBe('unknown-liveness');
    expect(deps.closeTty).not.toHaveBeenCalled();
  });

  it('AC9 QA-001: refusals after the dialog release the lock', async () => {
    let ready = false;
    const { h } = transferSetup(rec(ID, { state: 'thinking' }), {
      resumeReady: vi.fn(() => ready),
    });
    expect(REFUSALS).toContain(await h.transferSession(ID));
    ready = true;
    expect(await h.transferSession(ID)).toBe('transferred');
  });
});

describe('AC9/AC11 QA-002: a closeTty that did not say "closed" is not always a stop', () => {
  const withClose = (result: string, extra: Record<string, unknown> = {}) =>
    transferSetup(rec(ID), {
      closeTty: vi.fn(async () => result as 'closed'),
      ...extra,
    });

  it('AC9 QA-002: not-found (tab already gone) continues to resumeOwned', async () => {
    const { deps, h } = withClose('not-found');
    expect(await h.transferSession(ID)).toBe('transferred');
    expect(deps.resumeOwned).toHaveBeenCalledWith(expect.objectContaining({ id: ID }));
  });

  it.each(['still-running', 'error'])(
    'AC9 QA-002: %s but the agent process is dead -> resume',
    async (result) => {
      const agentAlive = vi.fn(async () => false);
      const { deps, h } = withClose(result, { agentAlive });
      expect(await h.transferSession(ID)).toBe('transferred');
      expect(agentAlive).toHaveBeenCalledTimes(1);
      expect(deps.resumeOwned).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['still-running', 'error'])(
    'AC9 QA-002: %s and the agent is still alive -> error, nothing resumed (no double run)',
    async (result) => {
      const { deps, h } = withClose(result, { agentAlive: vi.fn(async () => true) });
      expect(['error', 'still-running']).toContain(await h.transferSession(ID));
      expect(deps.resumeOwned).not.toHaveBeenCalled();
    },
  );

  it.each(['still-running', 'error'])(
    'AC9/AC14 QA-002: %s with liveness unreadable (agentAlive throws) fails closed',
    async (result) => {
      const { deps, h } = withClose(result, {
        agentAlive: vi.fn(async () => {
          throw new Error('ps failed');
        }),
      });
      expect(await h.transferSession(ID)).not.toBe('transferred');
      expect(deps.resumeOwned).not.toHaveBeenCalled();
    },
  );

  it('AC11 QA-002: every post-close failure is "failed", whatever resumeOwned says', async () => {
    for (const bad of ['failed', 'unavailable', 'refused']) {
      const { h } = transferSetup(rec(ID), { resumeOwned: vi.fn(async () => bad as 'failed') });
      expect(await h.transferSession(ID), bad).toBe('failed');
    }
  });

  it('AC11 QA-002: resumeOwned throwing after the close is "failed", the record stays, the lock frees', async () => {
    const { deps, h } = transferSetup(rec(ID), {
      resumeOwned: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    expect(await h.transferSession(ID)).toBe('failed');
    expect(deps.removeRecord).not.toHaveBeenCalled();
    mocked(deps, 'resumeOwned').mockResolvedValueOnce('opened');
    expect(await h.transferSession(ID)).not.toBe('busy');
  });
});

describe('AC3 QA-004: Overlord launches only when its owned session is truly gone', () => {
  const live = rec('o', { role: 'overlord', tty: '', nexusSession: 'nx-0123abcd' });
  const setup = (ownedFocus: NonNullable<IpcDeps['ownedFocus']>) => {
    const deps = baseDeps([live], {
      liveOverlord: () => live,
      isGone: () => false,
      ownedFocus,
      resumeOwned: vi.fn(async () => 'opened' as const),
      claimOverlordLaunch: vi.fn(async () => 'c0ffee1234'),
      overlordCommand: (code: string) => `cd ~ && NEXUS_ROLE=overlord:${code} overlord -- 'p'`,
      startOwnedWith: vi.fn(async () => 'opened' as const),
    });
    return { deps, h: handlers(deps) };
  };

  it.each(['unsupported', 'unknown', 'error'] as const)(
    'AC3 QA-004: owned focus %s (cannot tell if it is alive) -> no second Overlord',
    async (result) => {
      const { deps, h } = setup(
        vi.fn(async () => result) as unknown as NonNullable<IpcDeps['ownedFocus']>,
      );
      expect(['error', 'pending']).toContain(await h.activateOverlord());
      expect(deps.startOwnedWith).not.toHaveBeenCalled();
      expect(deps.openCommand).not.toHaveBeenCalled();
      expect(deps.claimOverlordLaunch).not.toHaveBeenCalled();
    },
  );

  it('AC3 QA-004: owned focus not-found (session really gone) launches a fresh one', async () => {
    const { deps, h } = setup(
      vi.fn(async () => 'not-found') as unknown as NonNullable<IpcDeps['ownedFocus']>,
    );
    expect(await h.activateOverlord()).toBe('opened');
    expect(deps.startOwnedWith).toHaveBeenCalledTimes(1);
  });
});

describe('AC1-AC3/AC6 QA-006: one launch per kind:id, duplicates are a no-op', () => {
  const gate = () => {
    let release: (v: 'opened') => void = () => {};
    const pending = new Promise<'opened'>((r) => {
      release = r;
    });
    return { pending, release };
  };
  const ID2 = '225ef8fc-afd7-487f-8a01-d9c8e09ab86c';
  const make = (start: NonNullable<IpcDeps['startOwnedWith']>) =>
    baseDeps([rec(ID), rec(ID2)], {
      startOwnedWith: start,
      liveOverlord: () => undefined,
      claimOverlordLaunch: vi.fn(async () => 'c0ffee1234'),
      overlordCommand: (code: string) => `cd ~ && NEXUS_ROLE=overlord:${code} overlord -- 'p'`,
      startOwned: vi.fn(async () => 'opened' as const),
    });

  it.each([
    ['branch', (h: ReturnType<typeof handlers>) => h.branchSession(ID)],
    ['continue', (h: ReturnType<typeof handlers>) => h.continueSession(ID)],
    ['overlord', (h: ReturnType<typeof handlers>) => h.activateOverlord()],
  ])('AC1-3 QA-006: a second concurrent %s is "busy"; one launch', async (_name, act) => {
    const g = gate();
    const start = vi.fn(() => g.pending);
    const deps = make(start);
    const h = handlers(deps);
    const first = act(h);
    const second = await act(h);
    expect(second).toBe('busy');
    g.release('opened');
    expect(await first).toBe('opened');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('AC1 QA-006: different ids are independent, and branch vs continue on one id are independent', async () => {
    const g = gate();
    const start = vi.fn(() => g.pending);
    const h = handlers(make(start));
    const calls = [h.branchSession(ID), h.branchSession(ID2), h.continueSession(ID)];
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(start).toHaveBeenCalledTimes(3);
    g.release('opened');
    await Promise.all(calls);
  });

  it('AC1 QA-006: the guard releases after completion, after "error" and after a throw', async () => {
    const results: ('opened' | 'error' | Error)[] = ['opened', 'error', new Error('x')];
    const start = vi.fn(async () => {
      const next = results.shift() as 'opened' | 'error' | Error;
      if (next instanceof Error) throw next;
      return next;
    });
    const h = handlers(make(start));
    expect(await h.branchSession(ID)).toBe('opened');
    expect(await h.branchSession(ID)).toBe('error');
    expect(await h.branchSession(ID)).toBe('error');
    expect(start).toHaveBeenCalledTimes(3);
  });

  it('AC6 QA-006: a double-clicked +Cortex starts one session; the second reply is "busy"', async () => {
    const g = gate();
    const deps = make(vi.fn());
    mocked(deps, 'startOwned').mockImplementation(() => g.pending);
    const h = handlers(deps);
    const first = h.newSession('cortex');
    expect(await h.newSession('cortex')).toBe('busy');
    g.release('opened');
    expect(await first).toBe('opened');
    expect(deps.startOwned).toHaveBeenCalledTimes(1);
  });

  it('AC6 QA-006: +Copilot is not blocked by a +Cortex in flight', async () => {
    const g = gate();
    const deps = make(vi.fn());
    mocked(deps, 'startOwned').mockImplementation(() => g.pending);
    const h = handlers(deps);
    const a = h.newSession('cortex');
    const b = h.newSession('copilot');
    await new Promise((r) => setTimeout(r, 0));
    expect(deps.startOwned).toHaveBeenCalledTimes(2);
    g.release('opened');
    await Promise.all([a, b]);
  });
});

describe('AC8 QA-008: busy is judged after the tab was inspected', () => {
  it('AC8 QA-008: an idle card that turned busy while tabContent ran is asked about first', async () => {
    const records = [rec(ID, { state: 'idle' })];
    const { deps, h } = transferSetup(records[0], {
      record: (id: string) => records.find((r) => r.sessionId === id),
      tabContent: vi.fn(async () => {
        records[0] = rec(ID, { state: 'thinking' });
        return 'agent-only' as const;
      }),
    });
    await h.transferSession(ID);
    expect(deps.confirmTransfer).toHaveBeenCalledTimes(1);
  });

  it('AC8 QA-008: a busy card that went idle while tabContent ran is not asked', async () => {
    const records = [rec(ID, { state: 'thinking' })];
    const { deps, h } = transferSetup(records[0], {
      record: (id: string) => records.find((r) => r.sessionId === id),
      tabContent: vi.fn(async () => {
        records[0] = rec(ID, { state: 'idle' });
        return 'agent-only' as const;
      }),
    });
    expect(await h.transferSession(ID)).toBe('transferred');
    expect(deps.confirmTransfer).not.toHaveBeenCalled();
  });
});
