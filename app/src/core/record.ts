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
  tty: string;
  termSessionId: string;
  pid?: number;
  started: number;
  updated: number;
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
    tty: TTY_PATTERN.test(tty) ? tty : '',
    termSessionId: text(data.termSessionId),
    ...(pid === undefined ? {} : { pid }),
    started: finiteNumber(data.started) ?? 0,
    updated: finiteNumber(data.updated) ?? 0,
  };
};
