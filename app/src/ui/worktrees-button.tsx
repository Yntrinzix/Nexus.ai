import { FolderGit2 } from 'lucide-react';
import { useState } from 'react';
import type { RemoveWorktreesReply, WorktreeVerdict } from '../shared/ipc';
import { Button } from './components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from './components/ui/tooltip';
import { cn } from './lib/utils';

/** "~/Projects/Worktrees/nexus/nexus/auth-branch-1" → "nexus/nexus/auth-branch-1". */
export const shortPath = (full: string) => full.replace(/^.*\/Worktrees\//, '');

/** One line for the toast after a delete. */
export const removeSummary = (reply: RemoveWorktreesReply): string | null => {
  if (reply === 'cancelled') return null;
  if (reply === 'invalid') return 'Nothing deleted: delete a worktree Nexus didn’t make on its own';
  const done = reply.filter((v) => v.removed).length;
  const kept = reply.length - done;
  if (done === 0) return 'Nothing deleted: it isn’t safe any more, see the reasons';
  const folders = `${done} worktree folder${done === 1 ? '' : 's'}`;
  return kept ? `Deleted ${folders}; ${kept} kept, see the reasons` : `Deleted ${folders}`;
};

const isLoud = (reason: string) => reason.startsWith('has .env');

/** Every worktree under ~/Projects/Worktrees: tick the safe Nexus ones, see why the rest stay. */
export function WorktreesButton({
  onList,
  onRemove,
  onDone,
}: {
  onList: () => Promise<WorktreeVerdict[]>;
  onRemove: (paths: string[]) => Promise<RemoveWorktreesReply>;
  onDone: (message: string) => void;
}) {
  const [rows, setRows] = useState<WorktreeVerdict[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setRows(null);
    setPicked(new Set());
    setRows(await onList());
  };
  const remove = async (paths: string[]) => {
    setBusy(true);
    try {
      const message = removeSummary(await onRemove(paths));
      if (message) onDone(message);
      await load();
    } finally {
      setBusy(false);
    }
  };
  const toggle = (path: string, on: boolean) =>
    setPicked((before) => {
      const next = new Set(before);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });

  const ticks = (rows ?? []).filter((v) => v.safe && v.nexus && v.path);
  return (
    <Popover onOpenChange={(open) => open && void load()}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button size="sm" variant="outline" aria-label="Worktrees" className="worktrees-button">
              <FolderGit2 className="size-4" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent className="max-w-64">
          Worktrees: delete the folders of finished branches (never the branches)
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        className="worktrees-popup max-h-[28rem] w-[min(30rem,calc(100vw-2rem))] overflow-y-auto"
      >
        <p className="mb-2 text-xs font-medium text-foreground/90">
          Worktrees · ~/Projects/Worktrees
        </p>
        {rows === null ? (
          <p className="text-xs text-muted-foreground">Checking (fetches each repo’s origin)…</p>
        ) : rows.length === 0 ? (
          <p className="worktrees-empty text-xs text-muted-foreground">No worktrees.</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {rows.map((v) => {
              const path = v.path ?? '';
              const tickable = v.safe && v.nexus && path !== '';
              return (
                <li
                  key={path}
                  className="worktree-row flex items-start gap-2 rounded-md px-1.5 py-1"
                >
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    aria-label={`Select ${shortPath(path)}`}
                    disabled={!tickable || busy}
                    checked={picked.has(path)}
                    onChange={(event) => toggle(path, event.target.checked)}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 text-sm text-foreground">
                      <span className="truncate" title={path}>
                        {shortPath(path)}
                      </span>
                      {!v.nexus && (
                        <span className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground">
                          not Nexus
                        </span>
                      )}
                    </p>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {v.branch ?? 'detached HEAD'}
                      {v.safe && ' · safe to delete'}
                    </p>
                    {v.reasons.map((reason) => (
                      <p
                        key={reason}
                        className={cn(
                          'worktree-reason text-[11px]',
                          isLoud(reason) ? 'font-medium text-red-400' : 'text-amber-300/90',
                        )}
                      >
                        {reason}
                      </p>
                    ))}
                  </div>
                  {v.safe && !v.nexus && path && (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="shrink-0"
                      disabled={busy}
                      onClick={() => void remove([path])}
                    >
                      Delete…
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {ticks.length > 0 && (
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-border pt-2">
            <button
              type="button"
              className="text-[11px] text-muted-foreground hover:text-foreground"
              disabled={busy}
              onClick={() =>
                setPicked(
                  picked.size === ticks.length
                    ? new Set()
                    : new Set(ticks.map((v) => v.path ?? '')),
                )
              }
            >
              {picked.size === ticks.length ? 'Select none' : 'Select all safe'}
            </button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy || picked.size === 0}
              onClick={() => void remove([...picked])}
            >
              Delete {picked.size || ''} selected
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
