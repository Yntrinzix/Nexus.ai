/**
 * Read-only facts about the repo and ticket behind a session, for the card. Pure parsing here;
 * the git, verify and file reads live in `../facts.ts`.
 */

export interface TicketFacts {
  id: string;
  state: string;
  next: string;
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
  ticket: TicketFacts | null;
  context: ContextFacts | null;
}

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
