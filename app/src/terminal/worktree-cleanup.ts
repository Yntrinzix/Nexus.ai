import path from 'node:path';

/**
 * After a branch's tab closes, offers to delete its worktree folder, but only when
 * `nexus-worktree check` says nothing would be lost and no other live session works inside it.
 * Silent otherwise: an unsafe worktree is still in use, so there is nothing to ask.
 */

export interface Verdict {
  safe: boolean;
  path: string | null;
  branch: string | null;
  reasons: string[];
  removed?: boolean;
}

export type CleanupResult = 'not-a-worktree' | 'unsafe' | 'in-use' | 'kept' | 'removed' | 'failed';

export interface CleanupDeps {
  /** ~/Projects/Worktrees (or NEXUS_WORKTREES). */
  root: string;
  /** Runs `nexus-worktree <action> <path>`; resolves to its stdout (it exits 1 when unsafe). */
  run: (action: 'check' | 'remove', folder: string) => Promise<string>;
  /** cwds of every other session that is still running. */
  liveCwds: () => string[];
  ask: (verdict: Verdict) => Promise<'delete' | 'keep'>;
  /** Told when a delete it asked for didn't happen. */
  failed: (verdict: Verdict) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
}

/** Time for the closed tab's processes to exit before lsof looks. */
export const SETTLE_MS = 2000;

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

export const parseVerdict = (stdout: string): Verdict | undefined => {
  try {
    const v = JSON.parse(stdout);
    if (typeof v?.safe !== 'boolean' || !Array.isArray(v.reasons)) return undefined;
    return {
      safe: v.safe,
      path: typeof v.path === 'string' ? v.path : null,
      branch: typeof v.branch === 'string' ? v.branch : null,
      reasons: v.reasons.filter((r: unknown) => typeof r === 'string'),
      removed: v.removed === true,
    };
  } catch {
    return undefined;
  }
};

export const offerCleanup = async (cwd: string, deps: CleanupDeps): Promise<CleanupResult> => {
  if (!isNexusWorktreePath(cwd, deps.root)) return 'not-a-worktree';
  await deps.sleep(SETTLE_MS);
  const verdict = parseVerdict(await deps.run('check', cwd).catch(() => ''));
  if (!verdict?.safe || !verdict.path) return 'unsafe';
  const folder = verdict.path;
  if (deps.liveCwds().some((other) => inside(other, folder))) return 'in-use';
  if ((await deps.ask(verdict)) !== 'delete') return 'kept';
  const done = parseVerdict(await deps.run('remove', folder).catch(() => ''));
  if (done?.removed) return 'removed';
  await deps.failed(
    done ?? { ...verdict, safe: false, reasons: ['nexus-worktree gave no answer'] },
  );
  return 'failed';
};
