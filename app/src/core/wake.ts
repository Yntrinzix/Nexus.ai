/**
 * Auto wake-up for threads: when a thread message waits for an idle Nexus terminal, Nexus types one fixed
 * line into it so the agent starts a turn, and the family hook delivers the message (hooks/family_thread.py).
 * Everything here is pure; terminal/wake-watch.ts does the I/O.
 */

export interface WakeSession {
  state: string;
  waitingFor: string;
  /** When the hook last updated the record (ms). */
  updated: number;
}

export interface WakeNudgeHistory {
  at: number;
  count: number;
  /** Newest message seq the last nudge was for. */
  seq: number;
}

export interface WakeInput {
  session: WakeSession;
  /** Highest unread thread message seq that may wake this session; null when none. */
  pendingSeq: number | null;
  /** Milliseconds since the attached user last typed in this pane; Infinity when nobody is attached. */
  userIdleMs: number;
  last?: WakeNudgeHistory;
  now: number;
}

export type WakeDecision = 'send' | 'wait' | 'skip' | 'gave-up';

/** The hook counts a prompt starting with this as a wake, not as Archangel typing (keep in sync with family_thread.py). */
export const WAKE_PREFIX = /^\[nexus-wake t-[0-9a-f]{6}\]/;
export const THREAD_ID = /^t-[0-9a-f]{6}$/;

export const SETTLE_MS = 5_000; // a record this fresh may still be loading the agent
export const USER_IDLE_MS = 60_000; // typed in the pane within this long: it may hold a half-written draft
export const RETRY_MS = 45_000;
export const MAX_NUDGES = 3;

export const wakeText = (threadId: string): string => {
  if (!THREAD_ID.test(threadId)) throw new Error('invalid thread id');
  return `[nexus-wake ${threadId}] New message on this thread, shown above as shared data. Read it and, if a reply helps, answer with nexus-fork thread say.`;
};

/** Printable ASCII only, so nothing typed can be a control sequence. */
export const isSafeNudge = (text: string): boolean => /^[\x20-\x7e]{1,300}$/.test(text);

/** An agent at an empty prompt is `idle` (open, no prompt yet) or `done`; anything else is mid-turn or asking. */
export const decideWake = (i: WakeInput): WakeDecision => {
  if (i.pendingSeq === null) return 'skip';
  if (i.session.state !== 'done' && i.session.state !== 'idle') return 'wait';
  if (i.session.waitingFor) return 'wait';
  if (i.now - i.session.updated < SETTLE_MS) return 'wait';
  if (i.userIdleMs < USER_IDLE_MS) return 'wait';
  const { last } = i;
  if (last && last.seq === i.pendingSeq) {
    if (last.count >= MAX_NUDGES) return 'gave-up';
    if (i.now - last.at < RETRY_MS) return 'wait';
  }
  return 'send';
};

export interface ThreadNote {
  from: string;
  thread: string;
  seq: number;
}

export interface ThreadFacts {
  members: string[];
  state: string;
  wake: boolean;
}

/** The newest message a session may be woken for: sender and receiver are the thread's members, it is open and wake is on. */
export const pendingWake = (
  sid: string,
  notes: readonly ThreadNote[],
  threads: ReadonlyMap<string, ThreadFacts>,
): { seq: number; thread: string } | null => {
  let best: { seq: number; thread: string } | null = null;
  for (const note of notes) {
    const t = threads.get(note.thread);
    if (t?.state !== 'open' || !t.wake) continue;
    if (!t.members.includes(note.from) || !t.members.includes(sid) || note.from === sid) continue;
    if (best === null || note.seq > best.seq) best = { seq: note.seq, thread: note.thread };
  }
  return best;
};
