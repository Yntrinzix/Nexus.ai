import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type ContextFacts,
  countPorcelain,
  parseAlerts,
  parseCopilotCompactions,
  parseCortexContext,
  parseCount,
  parseProgress,
  parseVerify,
  type SessionFacts,
} from './core/facts';
import type { SessionRecord } from './core/record';

/** Shell-outs and reads, injectable so tests never touch real repos. */
export interface FactsProbes {
  /** stdout of `command args` run in `cwd`, or null when it fails or isn't found. */
  run: (command: string, args: string[], cwd: string) => Promise<string | null>;
  readText: (path: string) => Promise<string | null>;
  listDirs: (dir: string) => Promise<string[]>;
}

const TIMEOUT_MS = 4000;
const TICKET_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const defaultFactsProbes: FactsProbes = {
  run: (command, args, cwd) =>
    new Promise((resolve) => {
      execFile(
        command,
        args,
        { cwd, timeout: TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' } },
        (error, stdout) => resolve(error ? null : String(stdout)),
      );
    }),
  readText: async (path) => {
    try {
      return await readFile(path, 'utf8');
    } catch {
      return null;
    }
  },
  listDirs: async (dir) => {
    try {
      return (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_'))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  },
};

interface RepoFacts {
  uncommitted: number | null;
  unpushed: number | null;
  verifiedAt: number | null;
  inRepo: boolean;
  hasVerifyCheck?: boolean;
}

const NO_REPO: RepoFacts = { uncommitted: null, unpushed: null, verifiedAt: null, inRepo: false };

/**
 * Per-session repo and ticket facts. Each git checkout is probed once per scan however many
 * sessions share it. `GIT_OPTIONAL_LOCKS=0` keeps `git status` from taking the index lock, so a
 * scan never collides with an agent's own git commands.
 */
export const createFacts = ({
  home = homedir(),
  nexusHome = join(homedir(), '.nexus'),
  verify = join(homedir(), '.local', 'bin', 'verify'),
  probes = defaultFactsProbes,
}: {
  home?: string;
  nexusHome?: string;
  verify?: string;
  probes?: FactsProbes;
} = {}) => {
  const tickets = join(home, '.ai', 'Tickets');

  const repoFacts = async (cwd: string): Promise<RepoFacts> => {
    const top = (await probes.run('git', ['rev-parse', '--show-toplevel'], cwd))?.trim();
    if (!top) return NO_REPO;
    const [status, ahead, verified] = await Promise.all([
      probes.run('git', ['status', '--porcelain'], top),
      probes.run('git', ['rev-list', '--count', 'HEAD', '--not', '--remotes'], top),
      probes.run(verify, ['--status'], top),
    ]);
    const verifiedAt = verified === null ? null : parseVerify(verified);
    // Only when unverified: is there a check command at all, or would the badge nag forever?
    const hasVerifyCheck =
      verifiedAt === null ? (await probes.run(verify, ['--which'], top)) !== null : true;
    return {
      uncommitted: status === null ? null : countPorcelain(status),
      unpushed: ahead === null ? null : parseCount(ahead),
      verifiedAt,
      inRepo: true,
      hasVerifyCheck,
    };
  };

  const ticketFacts = async (id: string, now: number) => {
    if (!TICKET_ID.test(id)) return null;
    for (const client of await probes.listDirs(tickets)) {
      const text = await probes.readText(join(tickets, client, id.toUpperCase(), 'progress.md'));
      if (text !== null) return parseProgress(text, id.toUpperCase(), now);
    }
    return null;
  };

  const contextFacts = async (record: SessionRecord): Promise<ContextFacts | null> => {
    if (!SESSION_ID.test(record.sessionId)) return null;
    if (record.agent === 'cortex') {
      const header = await probes.readText(
        join(home, '.snowflake', 'cortex', 'conversations', `${record.sessionId}.json`),
      );
      return header === null ? null : parseCortexContext(header);
    }
    if (record.agent === 'copilot') {
      const yaml = await probes.readText(
        join(home, '.copilot', 'session-state', record.sessionId, 'workspace.yaml'),
      );
      return yaml === null ? null : parseCopilotCompactions(yaml);
    }
    return null;
  };

  const alertFacts = async (record: SessionRecord) => {
    if (!SESSION_ID.test(record.sessionId)) return [];
    const text = await probes.readText(join(nexusHome, 'alerts', `${record.sessionId}.json`));
    return text === null ? [] : parseAlerts(text);
  };

  const scan = async (
    records: readonly SessionRecord[],
    now = Date.now(),
  ): Promise<Map<string, SessionFacts>> => {
    const byCwd = new Map<string, Promise<RepoFacts>>();
    const byTicket = new Map<string, ReturnType<typeof ticketFacts>>();
    const entries = await Promise.all(
      records.map(async (record) => {
        if (!record.cwd) return null;
        if (!byCwd.has(record.cwd)) byCwd.set(record.cwd, repoFacts(record.cwd));
        if (record.ticket && !byTicket.has(record.ticket))
          byTicket.set(record.ticket, ticketFacts(record.ticket, now));
        const [repo, ticket, context, alerts] = await Promise.all([
          byCwd.get(record.cwd) as Promise<RepoFacts>,
          record.ticket ? byTicket.get(record.ticket) : null,
          contextFacts(record),
          alertFacts(record),
        ]);
        const extra = alerts.length ? { alerts } : {};
        return [record.sessionId, { ...repo, ticket: ticket ?? null, context, ...extra }] as const;
      }),
    );
    return new Map(entries.flatMap((entry) => (entry ? [entry] : [])));
  };

  return { scan };
};
