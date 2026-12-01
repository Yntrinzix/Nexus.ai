import type { SessionRecord } from './record';

/**
 * Which session continued which. Session files vanish when a session ends, so Nexus keeps this
 * small ledger itself (`$NEXUS_HOME/lineage.json`) to show a whole chain and reopen closed parents.
 */

export interface LineageEntry {
  agent: string;
  title: string;
  cwd: string;
  parentId?: string;
  /** How it came from its parent: a branch (lazy recall) or a continuation (handover). */
  kind?: 'branch' | 'continue';
  /** Last time Nexus saw this session, for pruning. */
  seen: number;
  /** First time Nexus saw it; orders branches by when they were made. */
  since?: number;
}

export type Ledger = Readonly<Record<string, LineageEntry>>;

export const MAX_ENTRIES = 500;
const MAX_CHAIN = 25;
const ID = /^[A-Za-z0-9._-]{1,128}$/;

const str = (value: unknown) => (typeof value === 'string' ? value : '');

/** Anything malformed is dropped entry by entry, never the whole ledger. */
export const parseLedger = (text: string): Record<string, LineageEntry> => {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return {};
  const ledger: Record<string, LineageEntry> = {};
  for (const [id, raw] of Object.entries(data)) {
    if (!ID.test(id) || typeof raw !== 'object' || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const parentId = str(entry.parentId);
    ledger[id] = {
      agent: str(entry.agent),
      title: str(entry.title),
      cwd: str(entry.cwd),
      ...(ID.test(parentId) && parentId !== id
        ? { parentId, kind: entry.kind === 'branch' ? ('branch' as const) : ('continue' as const) }
        : {}),
      seen: typeof entry.seen === 'number' && Number.isFinite(entry.seen) ? entry.seen : 0,
      ...(typeof entry.since === 'number' && Number.isFinite(entry.since)
        ? { since: entry.since }
        : {}),
    };
  }
  return ledger;
};

/** Notes a session Nexus can see. A known parent link is never rewritten. Process-only ids aren't kept. */
export const remember = (ledger: Ledger, record: SessionRecord, now: number): Ledger => {
  if (record.sessionId.startsWith('proc-')) return ledger;
  const old = ledger[record.sessionId];
  const parentId = old?.parentId ?? record.previousSessionId;
  const kind = old?.kind ?? (record.linkKind === 'branch' ? 'branch' : 'continue');
  const next: LineageEntry = {
    agent: record.agent || old?.agent || '',
    title: record.title || old?.title || '',
    cwd: record.cwd || old?.cwd || '',
    ...(parentId ? { parentId, kind } : {}),
    seen: now,
    since: old?.since ?? now,
  };
  return { ...ledger, [record.sessionId]: next };
};

/** Same entries, ignoring `seen`: whether the ledger is worth writing to disk. */
export const sameLedger = (a: Ledger, b: Ledger) => {
  const strip = (l: Ledger) =>
    JSON.stringify(
      Object.entries(l)
        .map(([id, { seen: _seen, since: _since, ...rest }]) => [id, rest])
        .sort(([x], [y]) => String(x).localeCompare(String(y))),
    );
  return strip(a) === strip(b);
};

/** Keeps the newest entries, plus every ancestor of a kept entry, so chains never break. */
export const prune = (ledger: Ledger, max = MAX_ENTRIES): Ledger => {
  const ids = Object.keys(ledger);
  if (ids.length <= max) return ledger;
  const keep = new Set(
    ids.sort((a, b) => (ledger[b]?.seen ?? 0) - (ledger[a]?.seen ?? 0)).slice(0, max),
  );
  for (const id of [...keep]) for (const ancestor of chainOf(ledger, id)) keep.add(ancestor);
  return Object.fromEntries([...keep].map((id) => [id, ledger[id] as LineageEntry]));
};

/** Ancestor ids, nearest first: [parent, grandparent, …]. Stops on a cycle or after MAX_CHAIN hops. */
export const chainOf = (ledger: Ledger, id: string): string[] => {
  const chain: string[] = [];
  let next = ledger[id]?.parentId;
  while (next && next !== id && !chain.includes(next) && chain.length < MAX_CHAIN) {
    chain.push(next);
    next = ledger[next]?.parentId;
  }
  return chain;
};

/** Sessions branched from `id`, oldest first. */
export const branchesOf = (ledger: Ledger, id: string) =>
  Object.entries(ledger)
    .filter(([, entry]) => entry.parentId === id && entry.kind === 'branch')
    .sort(([, a], [, b]) => (a.since ?? a.seen) - (b.since ?? b.seen))
    .map(([child]) => child);

/** The most recently seen session that continues `id` (not a branch), if any. */
export const childOf = (ledger: Ledger, id: string) =>
  Object.entries(ledger)
    .filter(([, entry]) => entry.parentId === id && entry.kind !== 'branch')
    .sort(([, a], [, b]) => b.seen - a.seen)[0]?.[0];

export const labelOf = (ledger: Ledger, id: string) => ledger[id]?.title || id.slice(0, 8);
