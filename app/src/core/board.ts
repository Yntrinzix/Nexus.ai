import { resumeCommand } from './discover';
import { contextIsLong, type SessionFacts } from './facts';
import { branchesOf, chainOf, childOf, type Ledger, labelOf } from './lineage';
import type { SessionRecord, SessionState } from './record';

export type EffectiveState = SessionState | 'stale';

export interface RowView {
  id: string;
  agent: string;
  repo: string;
  label: string;
  waitingFor: string;
  state: EffectiveState;
  gone: boolean;
  age: string;
  tty: string;
  updated: number;
  cwd: string;
  branch: string;
  ticket: string;
  /** `hook`: live state from hooks. `process`: found running, state unknown. */
  source: 'hook' | 'process';
  /** Process-only Cortex session matched by working directory and start time. */
  guess: boolean;
  /** Command that reopens this session, or '' for unknown agents and unlinked processes. */
  resume: string;
  /** Time in the current state while live waiting or thinking ("18s", "12m"), else ''. */
  inState: string;
  /** "4m" since this session last saved knowledge / updated docs; '' when it hasn't. */
  knowledgeAgo: string;
  docsAgo: string;
  /** Repo and ticket facts, or null before the first scan. */
  facts: SessionFacts | null;
  /** "5m" since verify passed for the current state; '' when it hasn't. */
  verifiedAgo: string;
  /** The session this one continues or branched from; `open` when its tab is still live. */
  parent: { id: string; label: string; open: boolean; kind: 'branch' | 'continue' } | null;
  /** Labels of sessions branched from this one, oldest first. */
  branches: string[];
  /** Labels of earlier sessions in the chain, grandparent first after the parent. */
  ancestors: string[];
  /** Label of the session that continues this one, or ''. */
  continuedIn: string;
  /** Context long enough to offer "Continue in new terminal". */
  contextLong: boolean;
  /** The title is Archangel's own, set in Nexus. */
  customTitle: boolean;
  /** "4m" since Nexus resumed this session in its own terminal; '' when it did not. */
  resumedAgo: string;
  /** Running in Nexus's own tmux terminal, not a Terminal.app tab. */
  owned: boolean;
  /** Owned, and the session the Nexus terminal is showing right now. */
  active: boolean;
}

export interface DismissKey {
  state: SessionState;
  needsYouSince: number | null;
}

export const dismissKey = (record: SessionRecord): DismissKey => ({
  state: record.state,
  needsYouSince: record.needsYouSince ?? null,
});

export interface BoardSettings {
  staleMs: number;
  /**
   * sessionId → (state, needsYouSince) at the time of dismissal; JSON-serialisable (AC40).
   * One-shot: the dismissal is forgotten once the row resurfaces.
   */
  dismissed: Readonly<Record<string, DismissKey>>;
  /** Ids whose process is dead and tty detached (NEW-1). */
  goneIds: ReadonlySet<string>;
  /** Repo and ticket facts by session id, from the periodic scan. */
  facts?: ReadonlyMap<string, SessionFacts>;
  /** Which session continued which (Nexus's own ledger). */
  lineage?: Ledger;
  /** Set by derive: ids with a live, open session right now. */
  liveIds?: ReadonlySet<string>;
  /** Ids Nexus runs in its own tmux sessions. */
  ownedIds?: ReadonlySet<string>;
  /** Ids whose tmux session is attached and visible in the Nexus terminal. */
  activeIds?: ReadonlySet<string>;
}

export interface BoardSnapshot {
  rows: RowView[];
  needsYouCount: number;
  /** The live Overlord session, most recently updated first; never among `rows` (AC70). */
  overlord: RowView | null;
}

const RANK: Record<EffectiveState, number> = {
  'needs-you': 0,
  error: 1,
  done: 2,
  thinking: 3,
  idle: 4,
  stale: 5,
};

const MINUTE_MS = 60_000;
const ID_PREFIX_LENGTH = 8;

/** Only thinking goes stale (DA3). */
/** Quiet "thinking" goes stale, unless its process is still running: then it's just long work. */
export const effectiveState = (
  record: SessionRecord,
  now: number,
  staleMs: number,
): EffectiveState =>
  record.state === 'thinking' && !record.running && now - record.updated >= staleMs
    ? 'stale'
    : record.state;

const displayState = (record: SessionRecord, now: number, settings: BoardSettings) =>
  settings.goneIds.has(record.sessionId) ? 'stale' : effectiveState(record, now, settings.staleMs);

export const isDismissed = (record: SessionRecord, dismissed: BoardSettings['dismissed']) => {
  const key = dismissed[record.sessionId];
  return (
    key !== undefined &&
    key.state === record.state &&
    key.needsYouSince === (record.needsYouSince ?? null)
  );
};

/** Keeps only dismissals whose session still exists and still matches its key (AC40, one-shot). */
export const expireDismissals = (
  dismissed: BoardSettings['dismissed'],
  records: Iterable<SessionRecord>,
): Record<string, DismissKey> =>
  Object.fromEntries(
    [...records].flatMap((record) => {
      const key = dismissed[record.sessionId];
      return key && isDismissed(record, dismissed) ? [[record.sessionId, key] as const] : [];
    }),
  );

const formatDuration = (ms: number) => {
  if (ms < MINUTE_MS) return `${Math.max(0, Math.floor(ms / 1000))}s`;
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
};

const linkKind = (ledger: Ledger, record: SessionRecord): 'branch' | 'continue' =>
  ledger[record.sessionId]?.kind ?? (record.linkKind === 'branch' ? 'branch' : 'continue');

const lineageView = (record: SessionRecord, settings: BoardSettings) => {
  const ledger = settings.lineage ?? {};
  const parentId = record.previousSessionId ?? ledger[record.sessionId]?.parentId;
  const chain = parentId ? [parentId, ...chainOf(ledger, parentId)] : [];
  const childId = childOf(ledger, record.sessionId);
  return {
    parent: parentId
      ? {
          id: parentId,
          label: labelOf(ledger, parentId),
          open: settings.liveIds?.has(parentId) ?? false,
          kind: linkKind(ledger, record),
        }
      : null,
    branches: branchesOf(ledger, record.sessionId).map((id) => labelOf(ledger, id)),
    ancestors: chain.slice(1).map((id) => labelOf(ledger, id)),
    continuedIn: childId ? labelOf(ledger, childId) : '',
  };
};

const since = (at: number | undefined, now: number) =>
  at === undefined ? '' : formatDuration(now - at);

/** Duration shown beside the state badge: live needs-you, or live thinking with a known start. */
export const inStateDuration = (record: SessionRecord, now: number, shown: EffectiveState) => {
  if (shown === 'needs-you') return formatDuration(now - (record.needsYouSince ?? record.updated));
  if (shown === 'thinking' && record.stateSince !== undefined)
    return formatDuration(now - record.stateSince);
  return '';
};

/**
 * "waiting Nm" for live needs-you (from needsYouSince), "thinking Nm" for live thinking since
 * the turn began (stateSince), "Nm ago" otherwise (AC6). Stale thinking reads "ago": its
 * duration would be a guess. Records from before stateSince existed also read "ago".
 */
export const relativeAge = (
  record: SessionRecord,
  now: number,
  gone = false,
  shown: EffectiveState = record.state,
) => {
  if (gone) return `${formatDuration(now - record.updated)} ago`;
  if (shown === 'needs-you')
    return `waiting ${formatDuration(now - (record.needsYouSince ?? record.updated))}`;
  if (shown === 'thinking' && record.stateSince !== undefined)
    return `thinking ${formatDuration(now - record.stateSince)}`;
  return `${formatDuration(now - record.updated)} ago`;
};

const label = (record: SessionRecord) =>
  record.title || record.branch || record.sessionId.slice(0, ID_PREFIX_LENGTH);

const sortKey = (row: RowView, record: SessionRecord) =>
  row.state === 'needs-you' ? (record.needsYouSince ?? record.updated) : -record.updated;

interface Ranked {
  row: RowView;
  record: SessionRecord;
}

const compareRanked = (a: Ranked, b: Ranked) =>
  RANK[a.row.state] - RANK[b.row.state] ||
  sortKey(a.row, a.record) - sortKey(b.row, b.record) ||
  b.record.updated - a.record.updated ||
  (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0);

const toRow = (record: SessionRecord, now: number, settings: BoardSettings): RowView => {
  const gone = settings.goneIds.has(record.sessionId);
  return {
    id: record.sessionId,
    agent: record.agent,
    repo: record.repo,
    label: label(record),
    waitingFor: record.waitingFor,
    state: displayState(record, now, settings),
    gone,
    age: relativeAge(record, now, gone, displayState(record, now, settings)),
    inState: gone ? '' : inStateDuration(record, now, displayState(record, now, settings)),
    knowledgeAgo: since(record.knowledgeSavedAt, now),
    docsAgo: since(record.docsUpdatedAt, now),
    resumedAgo: since(record.resumedAt, now),
    facts: settings.facts?.get(record.sessionId) ?? null,
    verifiedAgo: since(settings.facts?.get(record.sessionId)?.verifiedAt ?? undefined, now),
    ...lineageView(record, settings),
    contextLong: contextIsLong(settings.facts?.get(record.sessionId)?.context),
    customTitle: record.customTitle === true,
    owned: settings.ownedIds?.has(record.sessionId) ?? false,
    active: settings.activeIds?.has(record.sessionId) ?? false,
    tty: record.tty,
    updated: record.updated,
    cwd: record.cwd,
    branch: record.branch,
    ticket: record.ticket,
    source: record.source ?? 'hook',
    guess: record.linkGuess === true,
    resume: record.sessionId.startsWith('proc-')
      ? ''
      : resumeCommand(record.agent, record.sessionId),
  };
};

/** AC7: needs-you (oldest first), error, done, thinking, idle, stale; then updated desc, then id. */
export const sortRows = (
  records: readonly SessionRecord[],
  now: number,
  settings: BoardSettings,
): RowView[] =>
  records
    .map((record) => ({ record, row: toRow(record, now, settings) }))
    .sort(compareRanked)
    .map(({ row }) => row);

/** Badge/tray count: needs-you, not gone, not dismissed (AC12). */
export const needsYouCount = (
  records: readonly SessionRecord[],
  now: number,
  settings: BoardSettings,
) =>
  records.filter(
    (record) =>
      displayState(record, now, settings) === 'needs-you' &&
      !isDismissed(record, settings.dismissed),
  ).length;

export const derive = (
  records: readonly SessionRecord[],
  now: number,
  settings: BoardSettings,
): BoardSnapshot => {
  const liveIds = new Set(
    records
      .filter((record) => !settings.goneIds.has(record.sessionId))
      .map((record) => record.sessionId),
  );
  settings = { ...settings, liveIds };
  const visible = records.filter(
    (record) => !record.headless && !isDismissed(record, settings.dismissed),
  );
  const overlord = records
    .filter((record) => record.role === 'overlord' && liveIds.has(record.sessionId))
    .reduce<SessionRecord | null>(
      (latest, record) => (latest && latest.updated >= record.updated ? latest : record),
      null,
    );
  return {
    // The pinned one and dead ones leave the grid; any other live Overlord stays visible as a normal row
    rows: sortRows(
      visible.filter(
        (record) =>
          record.role !== 'overlord' ||
          (record.sessionId !== overlord?.sessionId && liveIds.has(record.sessionId)),
      ),
      now,
      settings,
    ),
    needsYouCount: needsYouCount(visible, now, settings),
    overlord: overlord ? toRow(overlord, now, settings) : null,
  };
};

/**
 * Hover freeze (AC39): previous ids keep their position with fresh content, new ids go to the end,
 * ids no longer present keep their last content and are marked gone, except dismissed ids which are
 * dropped (dismiss always happens while hovered).
 */
export const freezeOrder = (
  previous: readonly RowView[],
  next: readonly RowView[],
  dismissedIds: ReadonlySet<string> = new Set(),
): RowView[] => {
  const nextById = new Map(next.map((row) => [row.id, row]));
  const previousIds = new Set(previous.map((row) => row.id));
  const kept = previous
    .filter((row) => nextById.has(row.id) || !dismissedIds.has(row.id))
    .map((row) => nextById.get(row.id) ?? { ...row, gone: true });
  return [...kept, ...next.filter((row) => !previousIds.has(row.id))];
};

/** Dead only when the pid is dead and nothing is attached to the tty (DA1). */
export const isDead = (pidAlive: boolean, ttyAttached: boolean) => !pidAlive && !ttyAttached;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LSTART_PATTERN =
  /^\s*[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s*$/;

/**
 * Parses `ps -o lstart=` output under LC_ALL=C, e.g. "Fri Nov 27 09:15:02 2026", as local time.
 * Returns epoch ms, or null when the text is not in that format.
 */
export const parseLstart = (input: string): number | null => {
  const match = LSTART_PATTERN.exec(input);
  if (!match) return null;
  const [, month = '', day, hours, minutes, seconds, year] = match;
  const monthIndex = MONTHS.indexOf(month);
  if (monthIndex < 0) return null;
  const date = new Date(
    Number(year),
    monthIndex,
    Number(day),
    Number(hours),
    Number(minutes),
    Number(seconds),
  );
  return date.getDate() === Number(day) ? date.getTime() : null;
};

const LSTART_SLACK_MS = 1000;

/**
 * Pid-reuse guard (NEW-5): the pid belongs to a different process when it started more than 1 s
 * after the record did. lstart has 1 s resolution, hence the slack. Unparseable → not reused (alive).
 */
export const isPidReused = (lstart: string, recordStarted: number) => {
  const processStarted = parseLstart(lstart);
  return processStarted !== null && processStarted > recordStarted + LSTART_SLACK_MS;
};
