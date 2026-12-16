import type { OwnedLaunchRequest } from './owned-launch';

type Result = 'opened' | 'unavailable' | 'error';

interface Deps {
  ready(): boolean;
  valid(req: OwnedLaunchRequest): boolean;
  runWorktree(args: string[]): Promise<string>;
  isDir(path: string): boolean;
  start(req: OwnedLaunchRequest): Promise<Result>;
}

/** Ready, then valid, then (branch only) worktree; helper output is trusted only as an existing absolute dir. */
export async function startOwnedChecked(req: OwnedLaunchRequest, deps: Deps): Promise<Result> {
  if (!deps.ready()) return 'unavailable';
  if (!deps.valid(req)) return 'error';
  if (req.kind !== 'branch' || !req.worktreeSlug) return deps.start(req);

  const { worktreeSlug, ...rest } = req;
  let cwd = req.cwd;
  try {
    const out = (await deps.runWorktree([req.cwd, worktreeSlug])).trim();
    if (out.startsWith('/') && !out.includes('\n') && deps.isDir(out)) cwd = out;
  } catch {
    // fall back to the repo folder
  }
  return deps.start({ ...rest, cwd });
}
