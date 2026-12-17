import type { EffectiveState, RowView } from './core/board';
import type { SessionFacts } from './core/facts';
import type { BoardPush, FocusReply } from './shared/ipc';

// DOM-free view logic, kept apart from renderer.ts so it can be tested without a window.

export const STATE_ICON: Record<EffectiveState, string> = {
  'needs-you': '🔴',
  error: '⚠️',
  done: '🟢',
  thinking: '🟡',
  idle: '⚪',
  stale: '💤',
};

export const EMPTY_TEXT = 'No agent sessions yet';
export const NOT_FOUND_TEXT = 'Tab not found';
export const GONE_TEXT = 'process gone';
export const FIRST_RUN_TEXT = 'Allow notifications: System Settings → Notifications → Nexus';
export const DENIED_TEXT = 'Nexus can’t switch terminal tabs: Automation permission was denied.';

export const UNKNOWN_TEXT = 'Running · state unknown until its next restart';
export const GUESS_TEXT = 'Matched by folder and start time: may be the wrong conversation';

/** Which filter chip a session falls under. */
export type Bucket = 'waiting' | 'your-turn' | 'thinking' | 'open' | 'closed';
/** Card badge style: one per state, plus process-only sessions whose state is unknown. */
export type Tone = 'waiting' | 'done' | 'error' | 'thinking' | 'idle' | 'unknown' | 'closed';
export type SortKey = 'status' | 'newest' | 'oldest' | 'title-asc' | 'title-desc';

export const TONE_LABEL: Record<Tone, string> = {
  waiting: 'Waiting on you',
  done: 'Your turn',
  error: 'Error',
  thinking: 'Thinking',
  idle: 'Idle',
  unknown: 'Running',
  closed: 'Closed',
};

export const AGENT_NAME: Record<string, string> = { copilot: 'Copilot', cortex: 'Cortex' };

export interface RowModel {
  id: string;
  icon: string;
  agent: string;
  repo: string;
  title: string;
  waitingFor: string;
  age: string;
  state: EffectiveState;
  tone: Tone;
  bucket: Bucket;
  gone: boolean;
  notFound: boolean;
  cwd: string;
  branch: string;
  ticket: string;
  unknown: boolean;
  guess: boolean;
  resume: string;
  canFocus: boolean;
  /** Where the live session runs: Nexus's own terminal or an outside CLI tab; null when closed. */
  where: 'nexus' | 'cli' | null;
  /** Shown in the Nexus terminal right now. */
  active: boolean;
  updated: number;
  inState: string;
  knowledgeAgo: string;
  docsAgo: string;
  verifiedAgo: string;
  /** "4m" since Nexus resumed it in its own terminal; '' when it did not. */
  resumedAgo: string;
  facts: SessionFacts | null;
  parent: RowView['parent'];
  ancestors: string[];
  continuedIn: string;
  branches: string[];
  /** Offer Branch: any session Nexus knows by id, of an agent it can launch. */
  canBranch: boolean;
  /** Offer "Continue in new terminal": long context on a session Nexus can relaunch. */
  canContinue: boolean;
  customTitle: boolean;
  /** Offer Transfer: a live Terminal.app session with a Nexus record, of an agent Nexus can resume. */
  canTransfer: boolean;
}

const toneOf = (row: RowView): Tone => {
  if (row.gone || row.state === 'stale') return 'closed';
  if (row.source === 'process') return 'unknown';
  switch (row.state) {
    case 'needs-you':
      return 'waiting';
    case 'done':
    case 'error':
    case 'thinking':
    case 'idle':
      return row.state;
  }
};

const BUCKET: Record<Tone, Bucket> = {
  waiting: 'waiting',
  done: 'your-turn',
  error: 'your-turn',
  thinking: 'thinking',
  idle: 'open',
  unknown: 'open',
  closed: 'closed',
};

export const rowModel = (row: RowView, notFoundIds: ReadonlySet<string>): RowModel => {
  const tone = toneOf(row);
  return {
    id: row.id,
    icon: STATE_ICON[row.state],
    agent: AGENT_NAME[row.agent] ?? (row.agent || 'Agent'),
    repo: row.repo,
    title: row.label,
    waitingFor: row.waitingFor,
    age: row.gone ? `${row.age} · ${GONE_TEXT}` : row.age,
    state: row.state,
    tone,
    bucket: BUCKET[tone],
    gone: row.gone,
    notFound: notFoundIds.has(row.id),
    cwd: row.cwd,
    branch: row.branch,
    ticket: row.ticket,
    unknown: tone === 'unknown',
    guess: row.guess,
    resume: row.resume,
    canFocus: row.tty !== '' && !row.gone,
    where: row.gone ? null : row.owned ? 'nexus' : row.tty !== '' ? 'cli' : null,
    active: row.active && !row.gone,
    updated: row.updated,
    inState: row.source === 'process' ? '' : row.inState,
    knowledgeAgo: row.knowledgeAgo,
    docsAgo: row.docsAgo,
    verifiedAgo: row.verifiedAgo,
    resumedAgo: row.resumedAgo,
    facts: row.facts,
    parent: row.parent,
    ancestors: row.ancestors,
    continuedIn: row.continuedIn,
    branches: row.branches,
    canBranch: !row.id.startsWith('proc-') && (row.agent === 'cortex' || row.agent === 'copilot'),
    customTitle: row.customTitle,
    canTransfer:
      !row.owned &&
      !row.gone &&
      row.tty !== '' &&
      row.source !== 'process' &&
      !row.id.startsWith('proc-') &&
      (row.agent === 'cortex' || row.agent === 'copilot'),
    canContinue:
      row.contextLong &&
      !row.gone &&
      !row.id.startsWith('proc-') &&
      (row.agent === 'cortex' || row.agent === 'copilot'),
  };
};

export const FILTERS: { bucket: Bucket; label: string }[] = [
  { bucket: 'waiting', label: 'Waiting on you' },
  { bucket: 'your-turn', label: 'Your turn' },
  { bucket: 'thinking', label: 'Thinking' },
  { bucket: 'open', label: 'Open' },
  { bucket: 'closed', label: 'Closed' },
];

export const SORTS: { key: SortKey; label: string }[] = [
  { key: 'status', label: 'Needs you first' },
  { key: 'newest', label: 'Newest' },
  { key: 'oldest', label: 'Oldest' },
  { key: 'title-asc', label: 'Title A–Z' },
  { key: 'title-desc', label: 'Title Z–A' },
];

export const isSortKey = (value: unknown): value is SortKey =>
  SORTS.some(({ key }) => key === value);

export const isBucket = (value: unknown): value is Bucket =>
  FILTERS.some(({ bucket }) => bucket === value);

export const countBuckets = (models: readonly Pick<RowModel, 'bucket'>[]) => {
  const counts: Record<Bucket, number> = {
    waiting: 0,
    'your-turn': 0,
    thinking: 0,
    open: 0,
    closed: 0,
  };
  for (const { bucket } of models) counts[bucket]++;
  return counts;
};

/** No chip selected means every session. */
export const matchesFilter = (model: Pick<RowModel, 'bucket'>, filters: ReadonlySet<Bucket>) =>
  filters.size === 0 || filters.has(model.bucket);

/**
 * Every whitespace-separated word must appear (case-insensitive) somewhere in the card's own
 * fields. Conversation text is never read, so it can't be searched.
 */
export const matchesQuery = (model: RowModel, query: string) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [
    model.title,
    model.repo,
    model.cwd,
    model.branch,
    model.ticket,
    model.agent,
    model.waitingFor,
    TONE_LABEL[model.tone],
    model.id,
  ]
    .join('\n')
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
};

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** Untitled sessions sort last in both title orders. `status` keeps main's order (AC7). */
export const sortModels = (models: readonly RowModel[], sort: SortKey): RowModel[] => {
  const byTitle = (direction: 1 | -1) => (a: RowModel, b: RowModel) =>
    a.title === '' || b.title === ''
      ? Number(a.title === '') - Number(b.title === '')
      : direction * collator.compare(a.title, b.title) || b.updated - a.updated;
  switch (sort) {
    case 'status':
      return [...models];
    case 'newest':
      return [...models].sort((a, b) => b.updated - a.updated);
    case 'oldest':
      return [...models].sort((a, b) => a.updated - b.updated);
    case 'title-asc':
      return [...models].sort(byTitle(1));
    case 'title-desc':
      return [...models].sort(byTitle(-1));
  }
};

/** While hovered (AC39): cards keep their on-screen order; new ones go to the end. */
export const keepOrder = (previousIds: readonly string[], models: readonly RowModel[]) => {
  const rank = new Map(previousIds.map((id, index) => [id, index]));
  return [...models].sort(
    (a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
};

export const windowTitle = (needsYouCount: number) =>
  needsYouCount > 0 ? `(${needsYouCount}) Nexus` : 'Nexus';

export const NO_MATCH_TEXT = 'No sessions match.';

export type Banner = 'denied' | 'first-run' | null;

/** Denied outranks the first-run hint: it blocks the app's main action. */
export const bannerFor = (
  push: Pick<BoardPush, 'permission' | 'settings'>,
  focusDenied: boolean,
): Banner => {
  if (focusDenied || push.permission === 'denied') return 'denied';
  return push.settings.firstRun ? 'first-run' : null;
};

export type FocusOutcome = 'not-found' | 'denied' | 'none';

/** busy/superseded/ok/error/invalid are ignored quietly. */
export const focusOutcome = (reply: FocusReply): FocusOutcome =>
  reply === 'not-found' || reply === 'denied' ? reply : 'none';
