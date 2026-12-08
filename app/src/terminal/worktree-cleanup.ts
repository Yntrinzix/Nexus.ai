import path from 'node:path';
import type { RemoveWorktreesReply, WorktreeVerdict } from '../shared/ipc';

/**
 * Worktree cleanup on top of `nexus-worktree check|list|remove`, which decides what is safe
 * (pushed, clean, no ignored files that matter, nothing running inside). Nexus adds what only it
 * knows: which sessions are still open, and when to ask.
 */

export type Verdict = WorktreeVerdict;

export type CleanupResult = 'not-a-worktree' | 'unsafe' | 'in-use' | 'kept' | 'removed' | 'failed';

/** Runs `nexus-worktree <args>`; resolves to its stdout (it exits 1 when unsafe). */
export type RunHelper = (args: string[]) => Promise<string>;

export interface CleanupDeps {
  /** ~/Projects/Worktrees (or NEXUS_WORKTREES). */
  root: string;
  run: RunHelper;
  /** cwds of every other session that is still running. */
  liveCwds: () => string[];
  ask: (verdict: Verdict) => Promise<'delete' | 'keep'>;
  /** Told when a delete it asked for didn't happen. */
  failed: (verdict: Verdict) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
}

export interface ListDeps {
  run: RunHelper;
  liveCwds: () => string[];
}

export interface RemoveDeps extends ListDeps {
  /** Native confirmation; `foreign` asks harder (one worktree Nexus didn't make). */
  confirm: (targets: Verdict[], foreign: boolean) => Promise<boolean>;
}

/** Time for the closed tab's processes to exit before lsof looks. */
export const SETTLE_MS = 2000;
export const MAX_REMOVE = 50;
export const OPEN_SESSION_REASON = 'a session is still open in it';

const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Under <root>/<repo>/nexus/<name>; the helper checks the rest. */
export const isNexusWorktreePath = (cwd: string, root: string) => {
  if (!cwd || !inside(cwd, root)) return false;
  const parts = path.relative(root, cwd).split(path.sep);
  return parts.length >= 3 && parts[1] === 'nexus' && parts[2] !== '';
};

const toVerdict = (v: unknown): Verdict | undefined => {
  if (typeof v !== 'object' || v === null) return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.safe !== 'boolean' || !Array.isArray(r.reasons)) return undefined;
  return {
    safe: r.safe,
    path: typeof r.path === 'string' ? r.path : null,
    branch: typeof r.branch === 'string' ? r.branch : null,
    nexus: r.nexus === true,
    reasons: r.reasons.filter((x): x is string => typeof x === 'string'),
    removed: r.removed === true,
  };
};

export const parseVerdict = (stdout: string): Verdict | undefined => {
  try {
    return toVerdict(JSON.parse(stdout));
  } catch {
    return undefined;
  }
};

export const parseList = (stdout: string): Verdict[] => {
  try {
    const rows = JSON.parse(stdout);
    return Array.isArray(rows)
      ? rows.map(toVerdict).filter((v): v is Verdict => v !== undefined)
      : [];
  } catch {
    return [];
  }
};

/** An open session inside makes it unsafe too, whatever lsof saw. */
const withSessions = (verdict: Verdict, liveCwds: string[]): Verdict => {
  const folder = verdict.path;
  if (!folder || !liveCwds.some((cwd) => inside(cwd, folder))) return verdict;
  return { ...verdict, safe: false, reasons: [...verdict.reasons, OPEN_SESSION_REASON] };
};

/** After a branch's tab closes: asks only when its Nexus worktree is safe; silent otherwise. */
export const offerCleanup = async (cwd: string, deps: CleanupDeps): Promise<CleanupResult> => {
  if (!isNexusWorktreePath(cwd, deps.root)) return 'not-a-worktree';
  await deps.sleep(SETTLE_MS);
  const checked = parseVerdict(await deps.run(['check', cwd]).catch(() => ''));
  if (!checked?.safe || !checked.nexus || !checked.path) return 'unsafe';
  const verdict = withSessions(checked, deps.liveCwds());
  if (!verdict.safe) return 'in-use';
  if ((await deps.ask(verdict)) !== 'delete') return 'kept';
  const done = parseVerdict(await deps.run(['remove', checked.path]).catch(() => ''));
  if (done?.removed) return 'removed';
  await deps.failed(
    done ?? { ...verdict, safe: false, reasons: ['nexus-worktree gave no answer'] },
  );
  return 'failed';
};

/** Every worktree under the root, judged now; Nexus-made first, then by path. */
export const listWorktrees = async (deps: ListDeps): Promise<Verdict[]> => {
  const live = deps.liveCwds();
  const rows = parseList(await deps.run(['list']).catch(() => '[]')).map((v) =>
    withSessions(v, live),
  );
  return rows.sort(
    (a, b) => Number(b.nexus) - Number(a.nexus) || (a.path ?? '').localeCompare(b.path ?? ''),
  );
};

/**
 * Removes the asked-for worktrees that are still safe when re-judged now. Several at once only
 * when all are Nexus-made; one Nexus didn't make goes alone, behind the stronger confirm.
 */
export const removeWorktrees = async (
  paths: unknown,
  deps: RemoveDeps,
): Promise<RemoveWorktreesReply> => {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_REMOVE) return 'invalid';
  if (!paths.every((p) => typeof p === 'string' && path.isAbsolute(p))) return 'invalid';
  const wanted = [...new Set(paths as string[])];
  const now = new Map((await listWorktrees(deps)).map((v) => [v.path, v]));
  const rows = wanted.map(
    (p): Verdict =>
      now.get(p) ?? { safe: false, path: p, branch: null, nexus: false, reasons: ['not found'] },
  );
  const targets = rows.filter((v) => v.safe);
  const foreign = targets.some((v) => !v.nexus);
  if (foreign && wanted.length > 1) return 'invalid';
  if (targets.length === 0) return rows.map((v) => ({ ...v, removed: false }));
  if (!(await deps.confirm(targets, foreign))) return 'cancelled';
  const results: Verdict[] = [];
  for (const row of rows) {
    if (!row.safe || !row.path) {
      results.push({ ...row, removed: false });
      continue;
    }
    const args = row.nexus ? ['remove', row.path] : ['remove', '--foreign', row.path];
    const done = parseVerdict(await deps.run(args).catch(() => ''));
    results.push(
      done ?? { ...row, safe: false, removed: false, reasons: ['nexus-worktree gave no answer'] },
    );
  }
  return results;
};
