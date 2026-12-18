import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  decideWake,
  isSafeNudge,
  pendingWake,
  THREAD_ID,
  type ThreadFacts,
  type ThreadNote,
  type WakeNudgeHistory,
  wakeText,
} from '../core/wake';
import {
  capturePaneArgv,
  clientActivityArgv,
  sendEnterArgv,
  sendTextArgv,
  type TmuxRunner,
} from './tmux';

const TICK_MS = 3_000;
const STABLE_GAP_MS = 400;
const ENTER_GAP_MS = 150;

export interface WakeSession {
  sessionId: string;
  state: string;
  waitingFor: string;
  updated: number;
  /** The Nexus-owned tmux session this agent runs in; undefined for a Terminal.app tab. */
  tmuxName: string | undefined;
}

export interface WakeStore {
  notes(sid: string): ThreadNote[];
  threads(): Map<string, ThreadFacts>;
  /** The card chip for a message that never got picked up; null clears it. */
  alert(sid: string, text: string | null): void;
}

export interface WakeDeps {
  sessions(): WakeSession[];
  store: WakeStore;
  run: TmuxRunner;
  tmux(): string | null;
  socket: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(event: string, data?: Record<string, unknown>): void;
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};
const obj = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Reads $NEXUS_HOME as hooks/family_store.py writes it. Unreadable or odd files are skipped, never trusted. */
export const nodeWakeStore = (home: string): WakeStore => ({
  notes: (sid) => {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(sid) || sid === '.' || sid === '..') return [];
    const dir = path.join(home, 'inbox', sid);
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const notes: ThreadNote[] = [];
    for (const name of names) {
      const n = obj(readJson(path.join(dir, name)));
      if (n.kind !== 'thread' || typeof n.from !== 'string') continue;
      if (typeof n.thread !== 'string' || !THREAD_ID.test(n.thread)) continue;
      if (typeof n.seq !== 'number' || !Number.isInteger(n.seq)) continue;
      notes.push({ from: n.from, thread: n.thread, seq: n.seq });
    }
    return notes;
  },
  threads: () => {
    const dir = path.join(home, 'threads');
    const out = new Map<string, ThreadFacts>();
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => /^t-[0-9a-f]{6}\.json$/.test(n));
    } catch {
      return out;
    }
    for (const name of names) {
      const t = obj(readJson(path.join(dir, name)));
      const members = Array.isArray(t.members)
        ? t.members.filter((m) => typeof m === 'string')
        : [];
      if (members.length !== 2 || typeof t.state !== 'string') continue;
      out.set(name.slice(0, -'.json'.length), {
        members,
        state: t.state,
        wake: t.wake !== false,
      });
    }
    return out;
  },
  alert: (sid, text) => {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(sid) || sid === '.' || sid === '..') return;
    const file = path.join(home, 'alerts', `${sid}.json`);
    const table = obj(readJson(file));
    if (text) table.wake = [{ level: 'warn', text }];
    else delete table.wake;
    try {
      if (Object.keys(table).length === 0) return void rmSync(file, { force: true });
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.wake.tmp`;
      writeFileSync(tmp, JSON.stringify(table), { mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      // a chip that cannot be written is not worth stopping the loop for
    }
  },
});

export const createWakeWatch = (deps: WakeDeps) => {
  const history = new Map<string, WakeNudgeHistory>();
  const alerted = new Set<string>();

  const userIdleMs = async (tmux: string, name: string): Promise<number> => {
    const { stdout } = await deps.run(tmux, clientActivityArgv(deps.socket, name));
    const seconds = stdout
      .split('\n')
      .map((l) => Number(l.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    return seconds.length ? deps.now() - Math.max(...seconds) * 1000 : Number.POSITIVE_INFINITY;
  };

  /** Two captures a moment apart must match: output still moving, or someone typing, means not now. */
  const settled = async (tmux: string, name: string): Promise<boolean> => {
    const a = await deps.run(tmux, capturePaneArgv(deps.socket, name));
    await deps.sleep(STABLE_GAP_MS);
    const b = await deps.run(tmux, capturePaneArgv(deps.socket, name));
    return a.stdout === b.stdout;
  };

  const wakeOne = async (tmux: string, s: WakeSession, threads: Map<string, ThreadFacts>) => {
    if (!s.tmuxName) return;
    const pending = pendingWake(s.sessionId, deps.store.notes(s.sessionId), threads);
    if (pending === null) {
      history.delete(s.sessionId);
      if (alerted.delete(s.sessionId)) deps.store.alert(s.sessionId, null);
      return;
    }
    const last = history.get(s.sessionId);
    const decision = decideWake({
      session: s,
      pendingSeq: pending.seq,
      userIdleMs: await userIdleMs(tmux, s.tmuxName),
      ...(last ? { last } : {}),
      now: deps.now(),
    });
    if (decision === 'gave-up' && !alerted.has(s.sessionId)) {
      alerted.add(s.sessionId);
      deps.store.alert(
        s.sessionId,
        'A thread message was not picked up. Type a prompt here to read it.',
      );
      deps.log('wake.gave-up', { id: s.sessionId, seq: pending.seq });
    }
    if (decision !== 'send') return;
    if (!(await settled(tmux, s.tmuxName)))
      return deps.log('wake.not-settled', { id: s.sessionId });
    const { seq, thread: threadId } = pending;
    const text = wakeText(threadId);
    if (!isSafeNudge(text)) return;
    await deps.run(tmux, sendTextArgv(deps.socket, s.tmuxName, text));
    await deps.sleep(ENTER_GAP_MS);
    await deps.run(tmux, sendEnterArgv(deps.socket, s.tmuxName));
    const prev = history.get(s.sessionId);
    history.set(s.sessionId, {
      at: deps.now(),
      seq,
      count: prev && prev.seq === seq ? prev.count + 1 : 1,
    });
    deps.log('wake.sent', { id: s.sessionId, thread: threadId, seq });
  };

  const tick = async () => {
    const tmux = deps.tmux();
    if (!tmux) return;
    const threads = deps.store.threads();
    if (threads.size === 0) return;
    for (const s of deps.sessions()) {
      try {
        await wakeOne(tmux, s, threads);
      } catch (error) {
        deps.log('wake.failed', { id: s.sessionId, error: String(error) });
      }
    }
  };

  return {
    tick,
    start: () => {
      let busy = false;
      const timer = setInterval(() => {
        if (busy) return;
        busy = true;
        void tick().finally(() => {
          busy = false;
        });
      }, TICK_MS);
      return () => clearInterval(timer);
    },
  };
};
