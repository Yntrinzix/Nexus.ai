import { execFile } from 'node:child_process';
import { access, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  changedDocs,
  type DocGroup,
  groupDocs,
  handoverName,
  progressDocs,
  ticketIds,
} from './core/docs';
import { copilotTouches, cortexTouches, type DocTouch, mergeTouches } from './core/history';
import { parseRecord, type SessionRecord } from './core/record';

/** Reads and launches, injectable so tests never touch real files or apps. */
export interface DocsProbes {
  git: (args: string[], cwd: string) => Promise<string | null>;
  readText: (path: string) => Promise<string | null>;
  list: (dir: string) => Promise<{ name: string; isDir: boolean }[]>;
  /** The real path behind symlinks, or null when missing. */
  realpath: (path: string) => Promise<string | null>;
  /** Modification time in ms, or null when missing; keys the session-log cache. */
  mtime: (path: string) => Promise<number | null>;
  /** Every `.md` under a folder (no `_archive`, `node_modules` or dot folders); [] when missing. */
  walk: (dir: string) => Promise<string[]>;
  exists: (path: string) => Promise<boolean>;
  launch: (file: string, args: string[]) => Promise<boolean>;
}

const TICKET_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOTE_AREAS = ['Knowledge', 'Tickets', 'docs', 'Forum'];
const MENTIONS_MAX = 15;
const NAMED_MAX = 25;
export const VSCODE_CLI = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';

export const defaultDocsProbes: DocsProbes = {
  git: (args, cwd) =>
    new Promise((resolve) => {
      execFile(
        'git',
        args,
        { cwd, timeout: 4000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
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
  list: async (dir) => {
    try {
      return (await readdir(dir, { withFileTypes: true })).map((entry) => ({
        name: entry.name,
        isDir: entry.isDirectory(),
      }));
    } catch {
      return [];
    }
  },
  walk: async (dir) => {
    try {
      const entries = await readdir(dir, { recursive: true });
      return entries
        .filter(
          (rel) =>
            rel.endsWith('.md') &&
            !rel
              .split('/')
              .some(
                (part) => part === '_archive' || part === 'node_modules' || part.startsWith('.'),
              ),
        )
        .map((rel) => join(dir, rel));
    } catch {
      return [];
    }
  },
  realpath: async (path) => {
    try {
      return await realpath(path);
    } catch {
      return null;
    }
  },
  mtime: async (path) => {
    try {
      return (await stat(path)).mtimeMs;
    } catch {
      return null;
    }
  },
  exists: async (path) => {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  },
  launch: (file, args) =>
    new Promise((resolve) => {
      execFile(file, args, { timeout: 15_000 }, (error) => resolve(!error));
    }),
};

export type OpenDocResult = 'opened' | 'not-listed' | 'missing' | 'no-vscode' | 'error';

/**
 * Lists a session's documents and opens them in VS Code. Only paths this module listed for that
 * session can be opened, so the page can never ask VS Code to open an arbitrary file.
 */
export const createDocs = ({
  home = homedir(),
  nexusHome = join(home, '.nexus'),
  probes = defaultDocsProbes,
  vscode = VSCODE_CLI,
}: {
  home?: string;
  nexusHome?: string;
  probes?: DocsProbes;
  vscode?: string;
} = {}) => {
  const ai = join(home, '.ai');
  const tickets = join(ai, 'Tickets');
  const listed = new Map<string, Set<string>>();
  const logCache = new Map<string, { mtime: number; touches: DocTouch[] }>();

  /** The agent's own log of this session's tool calls: paths only, cached until the file changes. */
  const fromLog = async (record: SessionRecord): Promise<DocTouch[]> => {
    if (!SESSION_ID.test(record.sessionId)) return [];
    const log =
      record.agent === 'copilot'
        ? join(home, '.copilot', 'session-state', record.sessionId, 'events.jsonl')
        : record.agent === 'cortex'
          ? join(home, '.snowflake', 'cortex', 'conversations', `${record.sessionId}.history.jsonl`)
          : '';
    const mtime = log ? await probes.mtime(log) : null;
    if (mtime === null) return [];
    const cached = logCache.get(log);
    if (cached?.mtime === mtime) return cached.touches;
    const text = (await probes.readText(log)) ?? '';
    const touches =
      record.agent === 'copilot' ? copilotTouches(text, home) : cortexTouches(text, home);
    logCache.set(log, { mtime, touches });
    return touches;
  };

  /**
   * Real files only, inside the note areas (the same ones the live hook tracks), with symlinked
   * copies such as ~/.copilot/knowledge folded into ~/.ai/Knowledge. Brain notes are logged by
   * name, so they are found under Knowledge.
   */
  const resolveTouches = async (touches: readonly DocTouch[]) => {
    const areas = (
      await Promise.all(NOTE_AREAS.map((area) => probes.realpath(join(ai, area))))
    ).filter((path): path is string => path !== null);
    const needsIndex = touches.some((t) => t.path.startsWith('knowledge:'));
    const knowledge = needsIndex ? await probes.walk(join(ai, 'Knowledge')) : [];
    const resolved = await Promise.all(
      touches.map(async (touch) => {
        const raw = touch.path.startsWith('knowledge:')
          ? knowledge.find(
              (path) => basename(path) === `${touch.path.slice('knowledge:'.length)}.md`,
            )
          : touch.path;
        const real = raw ? await probes.realpath(raw) : null;
        return real && areas.some((area) => real.startsWith(`${area}/`))
          ? { ...touch, path: real }
          : null;
      }),
    );
    return mergeTouches(resolved.filter((touch): touch is DocTouch => touch !== null));
  };

  const ticketDocs = async (ticket: string) => {
    if (!TICKET_ID.test(ticket)) return [];
    for (const client of await probes.list(tickets)) {
      if (!client.isDir || client.name.startsWith('_')) continue;
      const folder = join(tickets, client.name, ticket.toUpperCase());
      const entries = await probes.list(folder);
      if (entries.length === 0) continue;
      const files = entries
        .filter(
          (entry) => !entry.isDir && entry.name.endsWith('.md') && !entry.name.endsWith('.prev.md'),
        )
        .map((entry) => join(folder, entry.name))
        .sort((a, b) =>
          basename(a) === 'progress.md'
            ? -1
            : basename(b) === 'progress.md'
              ? 1
              : a.localeCompare(b),
        );
      const progress = await probes.readText(join(folder, 'progress.md'));
      const linked = progress ? progressDocs(progress, home) : [];
      const present = await Promise.all(
        linked.map(async (path) => ((await probes.exists(path)) ? path : '')),
      );
      return [...files, ...present.filter(Boolean)];
    }
    return [];
  };

  const repoDocs = async (cwd: string) => {
    const top = (await probes.git(['rev-parse', '--show-toplevel'], cwd))?.trim();
    if (!top) return { top: '', repo: '', branch: '', changed: [] as string[] };
    const [common, branch, status] = await Promise.all([
      probes.git(['rev-parse', '--path-format=absolute', '--git-common-dir'], top),
      probes.git(['branch', '--show-current'], top),
      probes.git(['status', '--porcelain'], top),
    ]);
    const commonDir = (common ?? '').trim();
    const repo = commonDir.endsWith('.git')
      ? basename(commonDir.slice(0, -5).replace(/\/$/, ''))
      : basename(top);
    return {
      top,
      repo,
      branch: (branch ?? '').trim() || 'detached',
      changed: changedDocs(status ?? '', top),
    };
  };

  /** `~/.ai` docs named after an id, then ones whose text mentions it. ~300 small files: a full scan is cheap. */
  const byTicket = async (ids: readonly string[]) => {
    if (ids.length === 0) return { named: [], mentions: [] };
    // Only where notes live; harness/, backups and other tooling folders hold stale copies.
    const all = (await Promise.all(NOTE_AREAS.map((area) => probes.walk(join(ai, area))))).flat();
    const lower = ids.map((id) => id.toLowerCase());
    const named = all.filter((path) =>
      lower.some((id) => basename(path).toLowerCase().includes(id)),
    );
    const rest = all.filter((path) => !named.includes(path));
    const texts = await Promise.all(
      rest.map(async (path) => [path, (await probes.readText(path)) ?? ''] as const),
    );
    const mentions = texts
      .filter(([, text]) => lower.some((id) => text.toLowerCase().includes(id)))
      .map(([path]) => path);
    return { named: named.slice(0, NAMED_MAX), mentions: mentions.slice(0, MENTIONS_MAX) };
  };

  /** Docs written by live sessions linked to this one (`$NEXUS_HOME/links.json`); closed ones have none. */
  const linkedDocs = async (sessionId: string) => {
    let table: unknown;
    try {
      table = JSON.parse((await probes.readText(join(nexusHome, 'links.json'))) ?? '{}');
    } catch {
      return [];
    }
    const ids = (table as Record<string, unknown> | null)?.[sessionId];
    if (!Array.isArray(ids)) return [];
    const valid = ids.filter((id): id is string => typeof id === 'string' && SESSION_ID.test(id));
    const records = await Promise.all(
      valid.map(async (id) => {
        const text = await probes.readText(join(nexusHome, 'sessions', `${id}.json`));
        const linked = text ? parseRecord(`${id}.json`, text) : null;
        return linked?.sessionId === id ? linked : null;
      }),
    );
    return records.flatMap((linked) =>
      linked
        ? [
            {
              title: linked.title || linked.sessionId.slice(0, 8),
              // Only ~/.ai docs, whatever another session's record claims (it is opened from here).
              docs: (linked.docs ?? []).filter(
                (d) =>
                  d.kind === 'wrote' &&
                  d.path.startsWith(`${ai}/`) &&
                  !d.path.split('/').includes('..'),
              ),
            },
          ]
        : [],
    );
  };

  const list = async (record: SessionRecord): Promise<DocGroup[]> => {
    const ids = ticketIds([record.ticket, record.branch, record.title]);
    const [ticketLists, repo, related, linked] = await Promise.all([
      Promise.all(ids.map(ticketDocs)),
      record.cwd ? repoDocs(record.cwd) : Promise.resolve(null),
      byTicket(ids),
      linkedDocs(record.sessionId),
    ]);
    const ticket = ticketLists.flat();
    const touched = mergeTouches(record.docs ?? [], await resolveTouches(await fromLog(record)));
    const handover = repo?.repo
      ? join(tickets, '_sessions', handoverName(repo.repo, repo.branch))
      : '';
    const groups = groupDocs({
      touched,
      ticket,
      named: related.named,
      mentions: related.mentions,
      handover: handover && (await probes.exists(handover)) ? [handover] : [],
      linked,
      repo: repo?.changed ?? [],
    });
    listed.set(
      record.sessionId,
      new Set(groups.flatMap((group) => group.items.map((item) => item.path))),
    );
    return groups;
  };

  /** Docs under ~/.ai open in its own window, whose settings show Markdown as the preview. */
  const open = async (id: string, path: string): Promise<OpenDocResult> => {
    if (!listed.get(id)?.has(path)) return 'not-listed';
    if (!(await probes.exists(path))) return 'missing';
    if (!(await probes.exists(vscode))) return 'no-vscode';
    const args = path.startsWith(`${ai}/`) ? [ai, path] : [path];
    return (await probes.launch(vscode, args)) ? 'opened' : 'error';
  };

  return { list, open };
};
