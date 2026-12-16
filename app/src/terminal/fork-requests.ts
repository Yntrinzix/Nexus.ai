import { basename, dirname } from 'node:path';
import { branchPrompt, continueName, continuePrompt, worktreeSlug } from './commands';
import type { OwnedLaunchRequest } from './owned-launch';

/** The answer the script polls for. `refused`/`ignored` are never `opened`; the script falls back for both. */
export type ForkResult = 'opened' | 'unavailable' | 'error' | 'refused' | 'ignored';

export interface FileInfo {
  isFile: boolean;
  isSymlink: boolean;
  uid: number;
  mode: number;
  mtimeMs: number;
}

export interface ForkRecord {
  sessionId: string;
  agent: string;
  cwd: string;
  title: string;
}

export interface ForkDeps {
  uid: number;
  now(): number;
  at(): string;
  dir: string;
  /** lstat, so a symlink is seen as one; null when the file is gone. */
  lstat(path: string): FileInfo | null;
  read(path: string): string;
  /** Atomic rename to `.claimed`; false when someone else got there first. */
  claim(path: string): boolean;
  remove(path: string): void;
  writeResult(id: string, result: { status: ForkResult }): void;
  record(id: string): ForkRecord | undefined;
  isDir(path: string): boolean;
  startOwnedWith(req: OwnedLaunchRequest): Promise<'opened' | 'unavailable' | 'error'>;
  handled: Set<string>;
  log(event: string, data?: Record<string, unknown>): void;
}

const MAX_AGE_MS = 60_000;
const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;
const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;
const KEYS = ['v', 'id', 'kind', 'agent', 'parent', 'number', 'worktree', 'cwd'];

interface ForkRequest {
  id: string;
  kind: 'branch' | 'handover';
  agent: 'cortex' | 'copilot';
  parent: string;
  number?: number | undefined;
  worktree: boolean;
  cwd: string;
}

const hasControlChar = (value: string) =>
  [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

/** Strict shape check; anything outside the contract is refused, never coerced. */
const parse = (raw: string): ForkRequest | null => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (!Object.keys(r).every((key) => KEYS.includes(key)) || r.v !== 1) return null;
  const { id, kind, agent, parent, number, worktree, cwd } = r;
  if (typeof id !== 'string' || !REQUEST_ID.test(id)) return null;
  if (kind !== 'branch' && kind !== 'handover') return null;
  if (agent !== 'cortex' && agent !== 'copilot') return null;
  if (typeof parent !== 'string' || parent.startsWith('.') || !SESSION_ID.test(parent)) return null;
  if (typeof worktree !== 'boolean') return null;
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || hasControlChar(cwd)) return null;
  if (kind === 'branch') {
    if (!Number.isInteger(number) || (number as number) < 1 || (number as number) > 9999)
      return null;
  } else if (number !== undefined) return null;
  return { id, kind, agent, parent, number: number as number | undefined, worktree, cwd };
};

/** The launch the card buttons would make for this session, from the app's own record of the parent. */
const toLaunch = (req: ForkRequest, record: ForkRecord, at: string): OwnedLaunchRequest => {
  if (req.kind === 'handover') {
    return {
      kind: 'continue',
      agent: record.agent,
      cwd: req.cwd,
      prompt: continuePrompt(record.agent, record.sessionId, record.title),
      env: {
        NEXUS_PREVIOUS_SESSION: record.sessionId,
        NEXUS_SESSION_TITLE: continueName(record.title, record.sessionId),
      },
    };
  }
  const name = `${record.title || record.sessionId.slice(0, 8)} (branch ${req.number})`;
  return {
    kind: 'branch',
    agent: record.agent,
    cwd: req.cwd,
    prompt: branchPrompt(record.agent, record.sessionId, record.title, at),
    env: {
      NEXUS_PREVIOUS_SESSION: record.sessionId,
      NEXUS_LINK_KIND: 'branch',
      NEXUS_SESSION_TITLE: name,
    },
    ...(req.worktree ? { worktreeSlug: worktreeSlug(name, record.sessionId) } : {}),
  };
};

/**
 * One request file from `nexus-fork`: trusted only if private and ours, claimed once, validated
 * against the app's own record of the parent, then launched exactly as the card buttons would.
 */
export async function handleForkRequest(path: string, deps: ForkDeps): Promise<ForkResult> {
  if (dirname(path) !== deps.dir || !/^[A-Za-z0-9-]{8,64}\.json$/.test(basename(path)))
    return 'ignored';
  const info = deps.lstat(path);
  if (!info) return 'ignored';
  const stale = deps.now() - info.mtimeMs > MAX_AGE_MS;
  const trusted =
    info.isFile && !info.isSymlink && info.uid === deps.uid && (info.mode & 0o077) === 0;
  if (!trusted || stale) {
    deps.log('fork.request-refused', { reason: stale && trusted ? 'stale' : 'untrusted' });
    deps.remove(path);
    deps.writeResult(basename(path, '.json'), { status: 'refused' });
    return 'refused';
  }
  const id = basename(path, '.json');
  if (deps.handled.has(id) || !deps.claim(path)) return 'ignored';
  deps.handled.add(id);
  const claimed = `${path.slice(0, -'.json'.length)}.claimed`;
  const answer = (status: ForkResult): ForkResult => {
    deps.writeResult(id, { status });
    deps.remove(claimed);
    return status;
  };

  let raw: string;
  try {
    raw = deps.read(claimed);
  } catch {
    return answer('refused');
  }
  const req = parse(raw);
  if (!req || req.id !== id || !deps.isDir(req.cwd)) {
    deps.log('fork.request-refused', { reason: 'invalid' });
    return answer('refused');
  }
  const record = deps.record(req.parent);
  if (!record) return answer('unavailable');
  if (record.agent !== req.agent) {
    deps.log('fork.request-refused', { reason: 'agent-mismatch' });
    return answer('refused');
  }
  try {
    const status = await deps.startOwnedWith(toLaunch(req, record, deps.at()));
    deps.log('fork.request', { kind: req.kind, status });
    return answer(status);
  } catch (error) {
    deps.log('fork.request-failed', { error: String(error) });
    return answer('error');
  }
}
