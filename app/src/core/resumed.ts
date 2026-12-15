import type { SessionRecord } from './record';

/** A dead record this old leaves the board for Saved sessions. */
export const EXPIRY_MS = 14 * 24 * 3600_000;

/** Records whose process is gone and that have not moved for `expiryMs`; process-only and Overlord rows never expire. */
export const expiredDead = (
  records: readonly SessionRecord[],
  goneIds: ReadonlySet<string>,
  now: number,
  expiryMs = EXPIRY_MS,
): SessionRecord[] =>
  records.filter(
    (record) =>
      goneIds.has(record.sessionId) &&
      record.source !== 'process' &&
      record.role !== 'overlord' &&
      !record.sessionId.startsWith('proc-') &&
      now - record.updated > expiryMs,
  );

/**
 * Marks a record resumed from Nexus. Until the resumed session writes its own record, the old
 * status, prompt and pending flags are dropped so the card starts fresh.
 */
export const applyResumed = (
  record: SessionRecord,
  resumedAt: number | undefined,
): SessionRecord => {
  if (resumedAt === undefined) return record;
  if (record.updated >= resumedAt) return { ...record, resumedAt };
  const { needsYouSince: _n, stateSince: _s, ...rest } = record;
  return { ...rest, state: 'idle', waitingFor: '', resumedAt };
};
