import { isOwnedName } from './owned';
export const STATES = ['idle', 'thinking', 'needs-you', 'done', 'error'] as const;
export type SessionState = (typeof STATES)[number];

export interface SessionRecord {
  agent: string;
  sessionId: string;
  cwd: string;
  repo: string;
  branch: string;
  ticket: string;
  title: string;
  state: SessionState;
  waitingFor: string;
  needsYouSince?: number;
  /** When the current state began; written by the hook only on a real state change. */
  stateSince?: number;
  /** Last time this session changed a file under ~/.ai/Knowledge (hook-observed). */
  knowledgeSavedAt?: number;
  /** Last time this session changed a file under ~/.ai/Tickets or ~/.ai/docs (hook-observed). */
  docsUpdatedAt?: number;
  /** The session this one continues, when started from Nexus's "Continue in new terminal". */
  previousSessionId?: string;
  /** `branch`: started from Nexus's Branch (parent's history recalled on demand), else a continuation. */
  linkKind?: 'branch';
  /** `.md` files under ~/.ai this session wrote or read, newest first (hook-observed). */
  docs?: { path: string; kind: 'wrote' | 'read'; at: number }[];
  /** Set by Nexus when the title is Archangel's own (never read from hook files). */
  customTitle?: boolean;
  /** `overlord`: the pinned Overlord session (NEXUS_ROLE); shown only in its own card (AC70). */
  role?: 'overlord';
  /** Set by Nexus when it resumed this session in its own terminal; never read from hook files. */
  resumedAt?: number;
  /** A one-shot `-p` agent run: kept out of the board (AC2). */
  headless?: true;
  /** Set by mergeRecords: a process for this session id is running right now. */
  running?: boolean;
  /** Name of the Nexus-owned tmux session (`nx-<8hex>`), validated; set by the hook from NEXUS_SESSION. */
  nexusSession?: string;
  tty: string;
  termSessionId: string;
  pid?: number;
  started: number;
  updated: number;
  /** Set only by process discovery; hook files never produce it. State is then unknown. */
  source?: 'process';
  /** Discovery matched the session by working directory and start time, not exactly. */
  linkGuess?: boolean;
}

const TTY_PATTERN = /^\/dev\/ttys\d{1,4}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isState = (value: unknown): value is SessionState => STATES.some((state) => state === value);

const text = (value: unknown) => (typeof value === 'string' ? value : '');

const finiteNumber = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const safeJson = (input: string): unknown => {
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
};

const DOCS_MAX = 40;

/** Absolute `.md` paths only, no `..`; anything malformed is dropped entry by entry. */
const parseDocs = (value: unknown) =>
  (Array.isArray(value) ? value : [])
    .flatMap((entry) => {
      if (!isObject(entry)) return [];
      const path = text(entry.path);
      const at = finiteNumber(entry.at);
      const kind: 'wrote' | 'read' | undefined =
        entry.kind === 'wrote' ? 'wrote' : entry.kind === 'read' ? 'read' : undefined;
      return path.startsWith('/') &&
        path.endsWith('.md') &&
        !path.split('/').includes('..') &&
        kind &&
        at !== undefined
        ? [{ path, kind, at }]
        : [];
    })
    .slice(0, DOCS_MAX);

/** Parses `<sessionId>.json` content. Returns null for anything that must not produce a row (AC3). */
export const parseRecord = (name: string, input: string): SessionRecord | null => {
  const data = safeJson(input);
  if (!isObject(data)) return null;

  const { sessionId, state } = data;
  if (typeof sessionId !== 'string' || sessionId === '' || typeof state !== 'string') return null;
  if (name !== `${sessionId}.json`) return null;

  const tty = text(data.tty);
  const needsYouSince = finiteNumber(data.needsYouSince);
  const pid = finiteNumber(data.pid);
  const stateSince = finiteNumber(data.stateSince);
  const knowledgeSavedAt = finiteNumber(data.knowledgeSavedAt);
  const docsUpdatedAt = finiteNumber(data.docsUpdatedAt);
  const previousSessionId = text(data.previousSessionId);
  const branch = data.linkKind === 'branch';
  const docs = parseDocs(data.docs);

  return {
    agent: text(data.agent),
    sessionId,
    cwd: text(data.cwd),
    repo: text(data.repo),
    branch: text(data.branch),
    ticket: text(data.ticket),
    title: text(data.title),
    state: isState(state) ? state : 'idle',
    waitingFor: text(data.waitingFor),
    ...(needsYouSince === undefined ? {} : { needsYouSince }),
    ...(stateSince === undefined ? {} : { stateSince }),
    ...(knowledgeSavedAt === undefined ? {} : { knowledgeSavedAt }),
    ...(docsUpdatedAt === undefined ? {} : { docsUpdatedAt }),
    ...(docs.length ? { docs } : {}),
    ...(data.role === 'overlord' ? { role: 'overlord' as const } : {}),
    ...(data.headless === true ? { headless: true as const } : {}),
    ...(/^[A-Za-z0-9._-]{1,128}$/.test(previousSessionId) && previousSessionId !== sessionId
      ? { previousSessionId, ...(branch ? { linkKind: 'branch' as const } : {}) }
      : {}),
    ...(isOwnedName(data.nexusSession) ? { nexusSession: data.nexusSession } : {}),
    tty: TTY_PATTERN.test(tty) ? tty : '',
    termSessionId: text(data.termSessionId),
    ...(pid === undefined ? {} : { pid }),
    started: finiteNumber(data.started) ?? 0,
    updated: finiteNumber(data.updated) ?? 0,
  };
};
