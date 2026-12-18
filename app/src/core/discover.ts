import { parseLstart } from './board';
import type { SessionRecord } from './record';

/**
 * Process discovery: finds agent sessions that never reported through a hook (started before the
 * hooks were installed, or with a broken hook file). Everything here is pure; I/O lives in
 * `../discovery.ts`.
 */

export type AgentKind = 'copilot' | 'cortex';

export interface Proc {
  pid: number;
  ppid: number;
  /** `ttysNNN`, or '' when ps shows `??`. */
  tty: string;
  started: number;
  argv: string[];
}

export interface AgentProc {
  kind: AgentKind;
  pid: number;
  started: number;
  /** Outermost tty in the parent chain, as `/dev/ttysNNN`: the Terminal tab. */
  tty: string;
  /** Session id from `--resume <id>` / `--resume=<id>` in this agent's chain, else ''. */
  resumeId: string;
}

export interface LinkedSession {
  id: string;
  title: string;
  cwd: string;
  branch: string;
  gitRoot: string;
  /** True when matched by working directory and start time, not by an exact handle. */
  guess: boolean;
}

const TTY_PATTERN = /^ttys\d{1,4}$/;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ANCESTORS = 12;
const NON_INTERACTIVE = new Set(['-p', '--print', '--prompt']);
/** A conversation created this long before its process cannot belong to it. */
const START_SLACK_MS = 60_000;

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * Parses `ps -axo pid=,ppid=,tty=,lstart=,command=` under LC_ALL=C. Arguments are split on
 * whitespace, which is fine for the agents we look for and wrong only for paths with spaces.
 */
export const parsePs = (input: string): Proc[] =>
  input.split('\n').flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 9) return [];
    const [pid, ppid, tty, ...rest] = fields;
    const started = parseLstart(rest.slice(0, 5).join(' '));
    const argv = rest.slice(5);
    if (started === null || !/^\d+$/.test(pid ?? '') || !/^\d+$/.test(ppid ?? '')) return [];
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        tty: TTY_PATTERN.test(tty ?? '') ? (tty as string) : '',
        started,
        argv,
      },
    ];
  });

/** Interactive `copilot` / `cortex` (launcher or versioned binary); not MCP servers, hooks or `-p` runs. */
export const agentKind = (argv: readonly string[]): AgentKind | null => {
  const [command] = argv;
  if (command === undefined || argv.some((arg) => NON_INTERACTIVE.has(arg))) return null;
  const name = basename(command);
  return name === 'copilot' || name === 'cortex' ? name : null;
};

const resumeArg = (argv: readonly string[]) => {
  for (const [index, arg] of argv.entries()) {
    const value =
      arg === '--resume' ? argv[index + 1] : arg.startsWith('--resume=') ? arg.slice(9) : '';
    if (value && SESSION_ID_PATTERN.test(value)) return value;
  }
  return '';
};

/**
 * One entry per running session. A chain like launcher → versioned binary → nested `--resume`
 * collapses to its innermost agent, which is the one reading the keyboard.
 */
export const findAgents = (procs: readonly Proc[]): AgentProc[] => {
  const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
  const ancestors = (proc: Proc) => {
    const chain: Proc[] = [];
    for (let parent = byPid.get(proc.ppid); parent && chain.length < MAX_ANCESTORS; ) {
      if (parent.pid <= 1 || parent === proc || chain.includes(parent)) break;
      chain.push(parent);
      parent = byPid.get(parent.ppid);
    }
    return chain;
  };

  const agents = procs.flatMap((proc) => {
    const kind = agentKind(proc.argv);
    return kind ? [{ proc, kind, chain: ancestors(proc) }] : [];
  });
  const shadowed = new Set(agents.flatMap(({ chain }) => chain.map((proc) => proc.pid)));

  return agents.flatMap(({ proc, kind, chain }) => {
    if (shadowed.has(proc.pid)) return [];
    const outer = [proc, ...chain].findLast((candidate) => candidate.tty !== '');
    if (!outer) return [];
    const agentChain = [proc, ...chain.filter((parent) => agentKind(parent.argv) === kind)];
    const resumeId = agentChain.map((member) => resumeArg(member.argv)).find(Boolean) ?? '';
    return [{ kind, pid: proc.pid, started: proc.started, tty: `/dev/${outer.tty}`, resumeId }];
  });
};

/** `lsof -p <pid> -Fn` output: the cwd and every open path. */
export const parseLsof = (input: string) => {
  let fd = '';
  let cwd = '';
  const files: string[] = [];
  for (const line of input.split('\n')) {
    if (line.startsWith('f')) fd = line.slice(1);
    else if (line.startsWith('n')) {
      const name = line.slice(1);
      if (fd === 'cwd') cwd = name;
      else files.push(name);
    }
  }
  return { cwd, files };
};

/** Copilot keeps `~/.copilot/session-state/<id>/…` open, which names the session exactly. */
export const copilotSessionId = (files: readonly string[]) => {
  for (const file of files) {
    const id = /\/\.copilot\/session-state\/([^/]+)\//.exec(file)?.[1];
    if (id && SESSION_ID_PATTERN.test(id)) return id;
  }
  return '';
};

/**
 * Top-level scalars from Copilot's `workspace.yaml`. `name` is often a `|-` block, so indentation
 * is matched with `[ \t]` only: `\s` would swallow the newline and lose the first line.
 */
export const parseWorkspaceYaml = (input: string) => {
  const values: Record<string, string> = {};
  const lines = input.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const match = /^([a-z_]+):[ \t]*(.*)$/.exec(lines[index] ?? '');
    if (!match) continue;
    const [, key = '', raw = ''] = match;
    if (/^[|>][-+]?$/.test(raw)) {
      const block: string[] = [];
      while (/^[ \t]+\S/.test(lines[index + 1] ?? '')) block.push((lines[++index] ?? '').trim());
      values[key] = block.join(raw.startsWith('>') ? ' ' : '\n');
    } else {
      values[key] = raw.replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  return {
    title: values.name ?? '',
    cwd: values.cwd ?? '',
    branch: values.branch ?? '',
    gitRoot: values.git_root ?? '',
  };
};

export interface CortexConversation {
  id: string;
  title: string;
  cwd: string;
  branch: string;
  gitRoot: string;
  created: number;
}

const str = (value: unknown) => (typeof value === 'string' ? value : '');

/** A Cortex `conversations/<id>.json` header; null for sub-agent runs and anything unreadable. */
export const parseCortexConversation = (input: string): CortexConversation | null => {
  let data: unknown;
  try {
    data = JSON.parse(input);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  const id = str(record.session_id);
  const title = str(record.title);
  const sessionType = str(record.session_type);
  if (!SESSION_ID_PATTERN.test(id) || title.startsWith('Chat for session:')) return null;
  if (sessionType !== '' && sessionType !== 'main') return null;
  const created = Date.parse(str(record.created_at));
  return {
    id,
    title,
    cwd: str(record.working_directory),
    branch: str(record.git_branch),
    gitRoot: str(record.git_root),
    created: Number.isFinite(created) ? created : 0,
  };
};

/**
 * Best guess for a Cortex process with no `--resume`: same working directory, created at or after
 * the process started (with slack), nearest first. Each conversation is claimed at most once.
 */
export const guessCortexConversation = (
  cwd: string,
  started: number,
  conversations: readonly CortexConversation[],
  claimed: ReadonlySet<string>,
): CortexConversation | null =>
  conversations
    .filter(
      (conversation) =>
        cwd !== '' &&
        conversation.cwd === cwd &&
        !claimed.has(conversation.id) &&
        conversation.created >= started - START_SLACK_MS,
    )
    .sort((a, b) => a.created - b.created)[0] ?? null;

export const resumeCommand = (agent: string, id: string) =>
  agent === 'copilot'
    ? `copilot --resume=${id}`
    : agent === 'cortex'
      ? `cortex --resume ${id}`
      : '';

/** A process-only record: never needs-you, so it never notifies. */
export const processRecord = (
  agent: AgentProc,
  linked: LinkedSession | null,
  cwd: string,
): SessionRecord => {
  const root = linked?.gitRoot || linked?.cwd || cwd;
  return {
    agent: agent.kind,
    sessionId: linked?.id || `proc-${agent.kind}-${agent.pid}`,
    cwd: linked?.cwd || cwd,
    repo: root ? basename(root.replace(/\/+$/, '')) : '',
    branch: linked?.branch ?? '',
    ticket: '',
    title: linked?.title ?? '',
    state: 'idle',
    waitingFor: '',
    tty: agent.tty,
    termSessionId: '',
    pid: agent.pid,
    started: agent.started,
    updated: agent.started,
    source: 'process',
    ...(linked?.guess ? { linkGuess: true } : {}),
  };
};

/**
 * Hook records win. A discovered session is also dropped when a hook record already owns its tab,
 * which covers a Cortex best guess that picked the wrong conversation.
 */
export const mergeRecords = (
  hooked: readonly SessionRecord[],
  discovered: readonly SessionRecord[],
  goneIds: ReadonlySet<string>,
): SessionRecord[] => {
  const ids = new Set(hooked.map((record) => record.sessionId));
  const procs = new Map(discovered.map((record) => [record.sessionId, record]));
  // A hook record's pid is the agent's own process, so a process with that pid is the same session
  // even when the scan guessed another id (or none yet) and the hook record has no tab.
  const byPid = new Map(
    discovered.flatMap((record) =>
      record.pid ? [[`${record.agent}:${record.pid}`, record] as const] : [],
    ),
  );
  const procOf = (record: SessionRecord) =>
    procs.get(record.sessionId) ??
    (record.pid && !goneIds.has(record.sessionId)
      ? byPid.get(`${record.agent}:${record.pid}`)
      : undefined);
  // A running process for a hooked id proves it's alive, and its tab is where it really runs:
  // a resumed session's hook can record the tab it was launched from instead.
  const folded = new Set<SessionRecord>();
  const merged = hooked.map((record) => {
    const proc = procOf(record);
    if (!proc) return record;
    folded.add(proc);
    return { ...record, running: true, ...(proc.tty ? { tty: proc.tty } : {}) };
  });
  const ttys = new Set(
    merged
      .filter((record) => record.tty !== '' && !goneIds.has(record.sessionId))
      .map((record) => record.tty),
  );
  return [
    ...merged,
    ...discovered.filter(
      (record) => !folded.has(record) && !ids.has(record.sessionId) && !ttys.has(record.tty),
    ),
  ];
};
