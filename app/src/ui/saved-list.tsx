import { BookmarkPlus, Pin, Search, SquareArrowOutUpRight, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { type SavedEdit, type SavedSession, sortSaved, TAG_MAX } from '../core/saved';
import { AGENT_NAME } from '../view';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';

export const SAVED_EMPTY_TEXT = 'No saved sessions yet';

/** Case-insensitive match on what Archangel would remember: title, repo, folder or agent. */
export const matchesSaved = (saved: SavedSession, query: string) => {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [
    saved.title,
    saved.repo,
    saved.cwd,
    AGENT_NAME[saved.agent] ?? saved.agent,
    ...(saved.tags ?? []),
  ].some((field) => field.toLowerCase().includes(needle));
};

const savedOn = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};

export function SavedList({
  items,
  onOpen,
  onRemove,
  onEdit,
}: {
  items: SavedSession[];
  onOpen: (id: string) => void;
  onRemove: (id: string) => void;
  onEdit: (id: string, change: SavedEdit) => void;
}) {
  const [query, setQuery] = useState('');
  // Remove is two clicks: the first arms it on that row only.
  const [arming, setArming] = useState<string | null>(null);
  const visible = sortSaved(items).filter((saved) => matchesSaved(saved, query));

  return (
    <section aria-label="Saved sessions" className="saved flex flex-col gap-3">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <input
          type="search"
          aria-label="Search saved sessions"
          placeholder="Search title, repo, folder…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => event.key === 'Escape' && setQuery('')}
          className="h-8 w-full rounded-lg border border-input bg-card/60 pr-8 pl-8 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 [&::-webkit-search-cancel-button]:hidden"
        />
        {query && (
          <button
            type="button"
            aria-label="Clear saved search"
            onClick={() => setQuery('')}
            className="absolute top-1/2 right-2 -translate-y-1/2 rounded text-muted-foreground hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        )}
      </div>

      {visible.length === 0 ? (
        <div className="empty flex flex-col items-center gap-2 rounded-xl border border-dashed border-border/60 py-14 text-center">
          <p className="text-sm font-medium">
            {items.length === 0 ? SAVED_EMPTY_TEXT : 'No saved session matches'}
          </p>
          <p className="flex items-center gap-1 text-xs text-muted-foreground">
            {items.length === 0 ? (
              <>
                Press <BookmarkPlus className="size-3.5" /> on a session card to keep its resume
                command here.
              </>
            ) : (
              'Clear the search to see every saved session.'
            )}
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {visible.map((saved) => (
            <li
              key={saved.id}
              data-saved={saved.id}
              className="saved-row flex flex-wrap items-center gap-3 rounded-xl border border-border/60 bg-card/60 px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="saved-title truncate text-sm font-medium">{saved.title}</span>
                  <Badge variant="secondary" className="shrink-0 text-[10px]">
                    {AGENT_NAME[saved.agent] ?? saved.agent}
                  </Badge>
                </div>
                <p className="truncate text-xs text-muted-foreground">
                  {[
                    saved.repo || saved.cwd,
                    savedOn(saved.savedAt) && `saved ${savedOn(saved.savedAt)}`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <p className="truncate font-mono text-[10px] text-muted-foreground/70">
                  {saved.command}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-1">
                  {(saved.tags ?? []).map((tag) => (
                    <Badge key={tag} variant="outline" className="gap-1 text-[10px]">
                      {tag}
                      <button
                        type="button"
                        aria-label={`Remove tag ${tag} from ${saved.title}`}
                        onClick={() => onEdit(saved.id, { kind: 'removeTag', tag })}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-3" />
                      </button>
                    </Badge>
                  ))}
                  <input
                    aria-label={`Add tag to ${saved.title}`}
                    placeholder="+ tag"
                    maxLength={TAG_MAX}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter') return;
                      const input = event.currentTarget;
                      if (input.value.trim())
                        onEdit(saved.id, { kind: 'addTag', tag: input.value });
                      input.value = '';
                    }}
                    className="h-5 w-16 rounded border border-transparent bg-transparent px-1 text-[10px] outline-none placeholder:text-muted-foreground/60 focus:border-input"
                  />
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {arming === saved.id ? (
                  <>
                    <Button
                      size="sm"
                      variant="destructive"
                      className="h-7 text-xs"
                      onClick={() => {
                        setArming(null);
                        onRemove(saved.id);
                      }}
                    >
                      Confirm remove
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={() => setArming(null)}
                    >
                      Cancel
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`${saved.pinned ? 'Unpin' : 'Pin'} ${saved.title}`}
                      aria-pressed={saved.pinned === true}
                      onClick={() => onEdit(saved.id, { kind: 'pin', pinned: !saved.pinned })}
                    >
                      <Pin className={saved.pinned ? 'size-3.5 fill-current' : 'size-3.5'} />
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="h-7 gap-1 text-xs"
                      aria-label={`Open ${saved.title}`}
                      title="Its tab if it's still running, else a new terminal resuming it"
                      onClick={() => onOpen(saved.id)}
                    >
                      <SquareArrowOutUpRight className="size-3.5" />
                      Open
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Remove ${saved.title}`}
                      onClick={() => setArming(saved.id)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
