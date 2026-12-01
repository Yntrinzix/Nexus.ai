import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentProc,
  type CortexConversation,
  copilotSessionId,
  findAgents,
  guessCortexConversation,
  type LinkedSession,
  parseCortexConversation,
  parseLsof,
  parsePs,
  parseWorkspaceYaml,
  processRecord,
} from './core/discover';
import type { SessionRecord } from './core/record';

/** Shell-outs and file reads, injectable so tests never touch real processes. */
export interface DiscoveryProbes {
  ps: () => Promise<string>;
  lsof: (pid: number) => Promise<string>;
  readText: (path: string) => Promise<string | null>;
  /** File names in a directory with their mtime; [] when missing. */
  list: (dir: string) => Promise<{ name: string; mtimeMs: number }[]>;
}

export interface DiscoveryOptions {
  home?: string;
  probes?: DiscoveryProbes;
}

const TIMEOUT_MS = 3000;
const ENV = { ...process.env, LC_ALL: 'C' };

const run = (command: string, args: string[]) =>
  new Promise<string>((resolve) => {
    // lsof exits 1 when some files can't be stat'ed but still prints the rest.
    execFile(
      command,
      args,
      { env: ENV, timeout: TIMEOUT_MS, maxBuffer: 8 << 20 },
      (_error, stdout) => resolve(String(stdout)),
    );
  });

export const defaultDiscoveryProbes: DiscoveryProbes = {
  ps: () => run('ps', ['-axo', 'pid=,ppid=,tty=,lstart=,command=']),
  lsof: (pid) => run('lsof', ['-n', '-P', '-p', String(pid), '-Fn']),
  readText: async (path) => {
    try {
      return await readFile(path, 'utf8');
    } catch {
      return null;
    }
  },
  list: async (dir) => {
    try {
      const names = await readdir(dir);
      return await Promise.all(
        names
          .filter((name) => name.endsWith('.json'))
          .map(async (name) => ({ name, mtimeMs: (await stat(join(dir, name))).mtimeMs })),
      );
    } catch {
      return [];
    }
  },
};

interface Linked {
  started: number;
  cwd: string;
  linked: LinkedSession | null;
}

/**
 * Finds running Copilot and Cortex sessions from processes. Exact links (Copilot's open
 * session-state folder, a `--resume` id) are cached per pid + start time; Cortex best guesses
 * are redone each scan so a later hook or conversation can correct them.
 */
export const createDiscovery = ({
  home = homedir(),
  probes = defaultDiscoveryProbes,
}: DiscoveryOptions = {}) => {
  const exact = new Map<number, Linked>();
  const conversations = new Map<string, { mtimeMs: number; value: CortexConversation | null }>();
  const conversationsDir = join(home, '.snowflake', 'cortex', 'conversations');

  const loadConversations = async () => {
    const files = await probes.list(conversationsDir);
    const live = new Set(files.map((file) => file.name));
    for (const name of conversations.keys()) if (!live.has(name)) conversations.delete(name);
    await Promise.all(
      files.map(async ({ name, mtimeMs }) => {
        if (conversations.get(name)?.mtimeMs === mtimeMs) return;
        const text = await probes.readText(join(conversationsDir, name));
        conversations.set(name, {
          mtimeMs,
          value: text === null ? null : parseCortexConversation(text),
        });
      }),
    );
    return [...conversations.values()].flatMap(({ value }) => (value ? [value] : []));
  };

  const copilotLink = async (id: string): Promise<LinkedSession> => {
    const yaml = await probes.readText(
      join(home, '.copilot', 'session-state', id, 'workspace.yaml'),
    );
    return { id, ...parseWorkspaceYaml(yaml ?? ''), guess: false };
  };

  const cortexLink = (conversation: CortexConversation, guess: boolean): LinkedSession => ({
    id: conversation.id,
    title: conversation.title,
    cwd: conversation.cwd,
    branch: conversation.branch,
    gitRoot: conversation.gitRoot,
    guess,
  });

  const link = async (agent: AgentProc, all: readonly CortexConversation[]): Promise<Linked> => {
    const cached = exact.get(agent.pid);
    if (cached && cached.started === agent.started) return cached;
    const { cwd, files } = parseLsof(await probes.lsof(agent.pid));
    let linked: LinkedSession | null = null;
    if (agent.kind === 'copilot') {
      const id = agent.resumeId || copilotSessionId(files);
      if (id) linked = await copilotLink(id);
    } else if (agent.resumeId) {
      const conversation = all.find((candidate) => candidate.id === agent.resumeId);
      linked = conversation
        ? cortexLink(conversation, false)
        : { id: agent.resumeId, title: '', cwd, branch: '', gitRoot: '', guess: false };
    }
    const result = { started: agent.started, cwd, linked };
    if (linked) exact.set(agent.pid, result);
    return result;
  };

  const scan = async (): Promise<SessionRecord[]> => {
    const agents = findAgents(parsePs(await probes.ps()));
    const alive = new Set(agents.map((agent) => agent.pid));
    for (const pid of exact.keys()) if (!alive.has(pid)) exact.delete(pid);

    const all = agents.some((agent) => agent.kind === 'cortex') ? await loadConversations() : [];
    const links = await Promise.all(agents.map((agent) => link(agent, all)));

    // Guess oldest process first, so each claims the conversation nearest its own start.
    const claimed = new Set(links.flatMap(({ linked }) => (linked ? [linked.id] : [])));
    const order = agents
      .map((_, index) => index)
      .sort((a, b) => (agents[a]?.started ?? 0) - (agents[b]?.started ?? 0));
    for (const index of order) {
      const agent = agents[index];
      const entry = links[index];
      if (!agent || !entry || entry.linked || agent.kind !== 'cortex') continue;
      const guess = guessCortexConversation(entry.cwd, agent.started, all, claimed);
      if (!guess) continue;
      claimed.add(guess.id);
      links[index] = { ...entry, linked: cortexLink(guess, true) };
    }

    return agents.map((agent, index) => {
      const entry = links[index];
      return processRecord(agent, entry?.linked ?? null, entry?.cwd ?? '');
    });
  };

  return { scan };
};
