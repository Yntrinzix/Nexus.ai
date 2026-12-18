/**
 * Read-only facts about the repo and ticket behind a session, for the card. Pure parsing here;
 * the git, verify and file reads live in `../facts.ts`.
 */

export interface TicketFacts {
  id: string;
  state: string;
  next: string;
  /** `blocked_on:` as written, or '': what the ticket is waiting on. */
  blockedOn: string;
  /** `updated:` as written (YYYY-MM-DD), or ''. */
  updated: string;
  /** More than STALE_DAYS since `updated`, or no valid date: the same rule `orch` uses. */
  stale: boolean;
}

/** Cortex reports tokens in use; Copilot only how often it has compacted the conversation. */
export type ContextFacts =
  | { kind: 'tokens'; used: number; window: number; percent: number }
  | { kind: 'compactions'; count: number };

export interface SessionFacts {
  /** Files changed, staged or untracked in the session's git checkout; null outside git. */
  uncommitted: number | null;
  /** Commits on this branch that are on no remote; null outside git. */
  unpushed: number | null;
  /** When verify passed for the exact current commit and working tree; null when it hasn't. */
  verifiedAt: number | null;
  /** False outside a git repo, where verify has nothing to say. */
  inRepo: boolean;
  /** False when verify finds no check command for the repo (`verify --which` fails); unknown counts as true. */
  hasVerifyCheck?: boolean;
  ticket: TicketFacts | null;
  context: ContextFacts | null;
  /** Chips from $NEXUS_HOME/alerts/<id>.json: notes, links, collisions written by the family hook. */
  alerts?: SessionAlert[];
}

export interface SessionAlert {
  /** Which part of the family hook wrote it (notes, links, collisions...). */
  source: string;
  level: 'info' | 'warn';
  text: string;
}

export const ALERTS_MAX = 12;
/** Control characters (C0 and DEL) become spaces, so a chip can't carry terminal escapes. */
const printable = (ch: string) => {
  const code = ch.charCodeAt(0);
  return code < 32 || code === 127 ? ' ' : ch;
};
const ALERT_TEXT_MAX = 140;

/** `{source: [{level, text}]}` → flat chips, warnings first; anything malformed is dropped. */
export const parseAlerts = (input: string): SessionAlert[] => {
  let raw: unknown;
  try {
    raw = JSON.parse(input);
  } catch {
    return [];
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
  const alerts = Object.entries(raw as Record<string, unknown>).flatMap(([source, items]) =>
    (Array.isArray(items) ? items : []).flatMap((item): SessionAlert[] => {
      if (typeof item !== 'object' || item === null) return [];
      const { level, text } = item as Record<string, unknown>;
      const clean = typeof text === 'string' ? [...text].map(printable).join('').trim() : '';
      return clean
        ? [
            {
              source,
              level: level === 'warn' ? 'warn' : 'info',
              text: clean.slice(0, ALERT_TEXT_MAX),
            },
          ]
        : [];
    }),
  );
  return alerts
    .sort((x, y) => (x.level === y.level ? 0 : x.level === 'warn' ? -1 : 1))
    .slice(0, ALERTS_MAX);
};

export const STALE_DAYS = 14;
const DAY_MS = 86_400_000;

/** `git status --porcelain` output → number of entries. */
export const countPorcelain = (output: string) =>
  output.split('\n').filter((line) => line.trim() !== '').length;

/** A non-negative integer from `git rev-list --count`, else null. */
export const parseCount = (output: string) => {
  const value = output.trim();
  return /^\d+$/.test(value) ? Number(value) : null;
};

/** `verify --status` stdout: "verified: 2026-11-30 13:54 nexus <sha> exit 0 (...)" → epoch ms (local). */
export const parseVerify = (output: string): number | null => {
  const match = /^verified: (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})\b/.exec(output.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi] = match.map(Number);
  const at = new Date(y ?? 0, (mo ?? 1) - 1, d, h, mi).getTime();
  return Number.isFinite(at) ? at : null;
};

/**
 * The card's verify chip. `changed` is the one to act on: the repo has uncommitted or unpushed
 * work and verify hasn't passed for it. `no-check` means verify can't run there at all.
 */
export type VerifyState = 'verified' | 'changed' | 'clean' | 'no-check';

export const verifyState = (facts: SessionFacts | undefined | null): VerifyState | null => {
  if (!facts?.inRepo) return null;
  if (facts.verifiedAt !== null) return 'verified';
  if (facts.hasVerifyCheck === false) return 'no-check';
  return facts.uncommitted || facts.unpushed ? 'changed' : 'clean';
};

/** Flat `key: value` frontmatter between the first two `---` lines of a progress.md. */
export const parseProgress = (text: string, id: string, now: number): TicketFacts | null => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  const values: Record<string, string> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const pair = /^([a-z_]+):[ \t]*(.*)$/.exec(line);
    if (pair) values[pair[1] ?? ''] = (pair[2] ?? '').trim();
  }
  const updated = values.updated ?? '';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(updated) ? Date.parse(`${updated}T00:00:00`) : Number.NaN;
  return {
    id: values.id || id,
    state: values.state ?? '',
    next: values.next ?? '',
    blockedOn: values.blocked_on ?? '',
    updated,
    stale: !Number.isFinite(date) || now - date > STALE_DAYS * DAY_MS,
  };
};

/** Heads-up for the close dialog, or ''. Closing a tab keeps these on disk; the agent may be mid-change. */
export const unsavedWarning = (facts: SessionFacts | undefined) => {
  if (!facts) return '';
  const parts = [
    facts.uncommitted
      ? `${facts.uncommitted} uncommitted file${facts.uncommitted === 1 ? '' : 's'}`
      : '',
    facts.unpushed ? `${facts.unpushed} unpushed commit${facts.unpushed === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return parts.length
    ? `Its repo has ${parts.join(' and ')}. Closing the tab keeps them, but the agent may be mid-change.`
    : '';
};

/** `session_break_context_usage` from a Cortex conversation header (metadata only, no messages). */
export const parseCortexContext = (input: string): ContextFacts | null => {
  let data: unknown;
  try {
    data = JSON.parse(input);
  } catch {
    return null;
  }
  const usage =
    typeof data === 'object' && data !== null
      ? (data as Record<string, unknown>).session_break_context_usage
      : undefined;
  if (typeof usage !== 'object' || usage === null) return null;
  const { input_tokens: used, context_window: window } = usage as Record<string, unknown>;
  if (typeof used !== 'number' || typeof window !== 'number' || window <= 0 || used < 0)
    return null;
  return {
    kind: 'tokens',
    used,
    window,
    percent: Math.min(100, Math.round((used / window) * 100)),
  };
};

/** `summary_count` from Copilot's workspace.yaml. */
export const parseCopilotCompactions = (yaml: string): ContextFacts | null => {
  const match = /^summary_count:[ \t]*(\d+)[ \t]*$/m.exec(yaml);
  return match ? { kind: 'compactions', count: Number(match[1]) } : null;
};

/** When the card offers "Continue in new terminal". */
export const CONTEXT_WARN_PERCENT = 70;
export const CONTEXT_HIGH_PERCENT = 85;

export const contextIsLong = (context: ContextFacts | null | undefined) =>
  context?.kind === 'tokens' ? context.percent >= CONTEXT_WARN_PERCENT : (context?.count ?? 0) >= 1;
