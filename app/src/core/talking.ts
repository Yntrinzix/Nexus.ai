/**
 * Which sessions are talking right now: an open thread whose latest message is recent. Only the
 * two ids and the direction leave this file, never the message text.
 */

export const TALK_WINDOW_MS = 30_000;

export interface Talking {
  /** The last sender. */
  from: string;
  to: string;
  at: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export const talkingOf = (threads: readonly unknown[], now: number): Talking[] => {
  const out: Talking[] = [];
  for (const t of threads) {
    if (!isObj(t) || t.state !== 'open' || !Array.isArray(t.members) || t.members.length !== 2)
      continue;
    const [a, b] = t.members;
    const last: unknown = Array.isArray(t.log) ? t.log[t.log.length - 1] : undefined;
    if (!isObj(last) || typeof last.at !== 'number' || typeof last.from !== 'string') continue;
    if (last.from !== a && last.from !== b) continue;
    if (now - last.at > TALK_WINDOW_MS) continue;
    out.push({ from: last.from, to: last.from === a ? String(b) : String(a), at: last.at });
  }
  return out;
};

/** Dashes run along an edge from its source to its target; `rev` runs them back. */
export const flowClass = (source: string, sender: string) =>
  sender === source ? 'talk-fwd' : 'talk-rev';
