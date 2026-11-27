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
}

export interface BoardSnapshot {
  rows: RowView[];
  needsYouCount: number;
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
export const effectiveState = (
  record: SessionRecord,
  now: number,
  staleMs: number,
): EffectiveState =>
  record.state === 'thinking' && now - record.updated >= staleMs ? 'stale' : record.state;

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
  const minutes = Math.max(0, Math.floor(ms / MINUTE_MS));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
};

/** "waiting Nm" for live needs-you (from needsYouSince), "Nm ago" otherwise (AC6). */
export const relativeAge = (record: SessionRecord, now: number, gone = false) =>
  record.state === 'needs-you' && !gone
    ? `waiting ${formatDuration(now - (record.needsYouSince ?? record.updated))}`
    : `${formatDuration(now - record.updated)} ago`;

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
    age: relativeAge(record, now, gone),
    tty: record.tty,
    updated: record.updated,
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
  const visible = records.filter((record) => !isDismissed(record, settings.dismissed));
  return {
    rows: sortRows(visible, now, settings),
    needsYouCount: needsYouCount(visible, now, settings),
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
