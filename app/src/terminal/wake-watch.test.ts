import { describe, expect, it } from 'vitest';
import { SETTLE_MS, USER_IDLE_MS } from '../core/wake';
import { sendEnterArgv, sendTextArgv } from './tmux';
import { createWakeWatch, type WakeSession, type WakeStore } from './wake-watch';

const NOW = 2_000_000_000_000;
const SOCK = '/tmp/nx.sock';

describe('AC15 tmux argv', () => {
  it('types literal text after -- and only into an owned session name', () => {
    expect(sendTextArgv(SOCK, 'nx-0123abcd', '-hello')).toEqual([
      '-f',
      '/dev/null',
      '-S',
      SOCK,
      'send-keys',
      '-t',
      'nx-0123abcd',
      '-l',
      '--',
      '-hello',
    ]);
    expect(() => sendTextArgv(SOCK, 'main', 'x')).toThrow();
    expect(() => sendTextArgv(SOCK, 'nx-0123abcd', 'a\nb')).toThrow();
    expect(() => sendEnterArgv(SOCK, '../x')).toThrow();
  });
});

const setup = (
  over: Partial<WakeSession> = {},
  opts: { idleSecAgo?: number | null; panes?: string[] } = {},
) => {
  const calls: string[][] = [];
  const alerts: [string, string | null][] = [];
  let t = NOW;
  const panes = [...(opts.panes ?? ['screen', 'screen'])];
  const session: WakeSession = {
    sessionId: 'sess-b',
    state: 'done',
    waitingFor: '',
    updated: NOW - SETTLE_MS - 1,
    tmuxName: 'nx-0123abcd',
    ...over,
  };
  const store: WakeStore = {
    notes: () => [{ from: 'sess-a', thread: 't-aaaaaa', seq: 1 }],
    threads: () =>
      new Map([['t-aaaaaa', { members: ['sess-a', 'sess-b'], state: 'open', wake: true }]]),
    alert: (sid, text) => void alerts.push([sid, text]),
  };
  const watch = createWakeWatch({
    sessions: () => [session],
    store,
    tmux: () => '/opt/homebrew/bin/tmux',
    socket: SOCK,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    log: () => {},
    run: async (_file, args) => {
      calls.push(args.slice(4));
      const verb = args[4];
      if (verb === 'list-clients') {
        const ago = opts.idleSecAgo === undefined ? USER_IDLE_MS / 1000 + 5 : opts.idleSecAgo;
        return { stdout: ago === null ? '' : `${Math.floor(t / 1000 - ago)}\n` };
      }
      if (verb === 'capture-pane') return { stdout: panes.shift() ?? 'screen' };
      return { stdout: '' };
    },
  });
  return {
    watch,
    calls,
    alerts,
    advance: (ms: number) => {
      t += ms;
    },
  };
};

const sent = (calls: string[][]) => calls.filter((c) => c[0] === 'send-keys');

describe('AC16 wake watcher', () => {
  it('types the nudge then Enter into an idle, settled, owned pane', async () => {
    const s = setup();
    await s.watch.tick();
    const keys = sent(s.calls);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toEqual([
      'send-keys',
      '-t',
      'nx-0123abcd',
      '-l',
      '--',
      expect.stringMatching(/^\[nexus-wake t-aaaaaa\] /),
    ]);
    expect(keys[1]).toEqual(['send-keys', '-t', 'nx-0123abcd', 'Enter']);
  });

  it('does nothing for a Terminal tab, a busy agent, a recent typist or a moving screen', async () => {
    for (const s of [
      setup({ tmuxName: undefined }),
      setup({ state: 'thinking' }),
      setup({}, { idleSecAgo: 5 }),
      setup({}, { panes: ['one', 'two'] }),
    ]) {
      await s.watch.tick();
      expect(sent(s.calls)).toHaveLength(0);
    }
  });

  it('treats a pane nobody is attached to as idle', async () => {
    const s = setup({}, { idleSecAgo: null });
    await s.watch.tick();
    expect(sent(s.calls)).toHaveLength(2);
  });

  it('retries after the gap, then gives up with a card alert and stops typing', async () => {
    const s = setup();
    for (let n = 0; n < 6; n++) {
      await s.watch.tick();
      s.advance(60_000);
    }
    expect(sent(s.calls).filter((c) => c[1] === '-t' && c[3] === '-l')).toHaveLength(3);
    expect(s.alerts.filter(([, text]) => text)).toHaveLength(1);
  });
});
