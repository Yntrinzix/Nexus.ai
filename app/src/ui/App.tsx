import { ArrowDownUp, Pin, Plus, Radar, ScanEye, Search, ShieldAlert, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { BriefPush } from '../core/brief';
import type { SavedEdit, SavedSession } from '../core/saved';
import type { TreeGraph } from '../core/tree';
import type { NexusApi } from '../preload';
import type {
  BranchReply,
  CloseReply,
  ContinueReply,
  LinkReply,
  OpenDocReply,
  OpenSavedReply,
  ParentReply,
  ResumeRefusal,
  SaveReply,
  SettingKey,
  SettingsView,
  TransferReply,
} from '../shared/ipc';
import { isSessionId } from '../shared/ipc';
import {
  type Bucket,
  bannerFor,
  countBuckets,
  DENIED_TEXT,
  EMPTY_TEXT,
  FILTERS,
  FIRST_RUN_TEXT,
  focusOutcome,
  isBucket,
  isSortKey,
  keepOrder,
  matchesFilter,
  matchesQuery,
  NO_MATCH_TEXT,
  rowModel,
  SORTS,
  type SortKey,
  sortModels,
  windowTitle,
} from '../view';
import {
  applyFocusOutcome,
  type BoardState,
  dismissRow,
  initialBoard,
  neighbourOf,
  receive,
  setHover,
} from './board-state';
import { BriefCard } from './brief-card';
import { Button } from './components/ui/button';
import { Skeleton } from './components/ui/skeleton';
import { Toggle } from './components/ui/toggle';
import { ToggleGroup, ToggleGroupItem } from './components/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './components/ui/tooltip';
import { TONE } from './lib/tones';
import { cn } from './lib/utils';
import { OverlordCard } from './overlord-card';
import { SavedList } from './saved-list';
import { SessionCard } from './session-card';
import { Toast, useToast } from './toast';
import { TreeView } from './tree-view';
import { WorktreesButton } from './worktrees-button';

type Action =
  | { type: 'state'; next: (state: BoardState) => BoardState }
  | { type: 'push'; push: Parameters<typeof receive>[1] };

const reducer = (state: BoardState, action: Action) =>
  action.type === 'push' ? receive(state, action.push) : action.next(state);

const CHIP_TONE: Record<Bucket, keyof typeof TONE> = {
  waiting: 'waiting',
  'your-turn': 'done',
  thinking: 'thinking',
  open: 'idle',
  closed: 'closed',
};

const PREFS_KEY = 'nexus.board';

interface Prefs {
  sort: SortKey;
  filters: Bucket[];
}

/** Sort and filters survive restarts; anything unreadable falls back to the defaults. */
const loadPrefs = (): Prefs => {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}');
    const data = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    return {
      sort: isSortKey(data.sort) ? data.sort : 'status',
      filters: Array.isArray(data.filters) ? data.filters.filter(isBucket) : [],
    };
  } catch {
    return { sort: 'status', filters: [] };
  }
};

const SETTINGS: { key: SettingKey; label: string; icon: typeof Pin }[] = [
  { key: 'keepOnTop', label: 'Keep on Top', icon: Pin },
  { key: 'notifyDetails', label: 'Show details in notifications', icon: ScanEye },
];

const CONTINUE_TOAST: Record<ContinueReply, string> = {
  opened: 'New terminal opened with the handover',
  replaced: 'New terminal opened; previous one closed',
  denied: 'Nexus isn’t allowed to control Terminal',
  error: 'Couldn’t open a new terminal',
  invalid: 'This session can’t be continued from Nexus',
  busy: 'Already continuing that session',
};

const LINK_TOAST: Record<LinkReply, string> = {
  ok: 'Linked',
  full: 'One of them already has 4 links; delete one first',
  invalid: 'Those two can’t be linked',
  error: 'Couldn’t change the link',
};

const BRANCH_TOAST: Record<BranchReply, string> = {
  opened: 'Branch opened in a new terminal',
  denied: 'Nexus isn’t allowed to control Terminal',
  error: 'Couldn’t open a new terminal',
  invalid: 'This session can’t be branched from Nexus',
  busy: 'Already starting that session',
};

const NEW_TOAST: Record<BranchReply, string> = {
  ...BRANCH_TOAST,
  opened: 'New session started',
  invalid: 'Couldn’t start that session',
};

const NEW_SESSIONS = [
  {
    agent: 'copilot',
    label: 'Copilot',
    tip: 'New Copilot terminal in ~/.copilot, with --yolo (no permission prompts)',
  },
  {
    agent: 'cortex',
    label: 'Cortex',
    tip: 'New Cortex terminal in ~/.snowflake/cortex, with --bypass (no permission prompts)',
  },
] as const;

const DOC_TOAST: Partial<Record<OpenDocReply, string>> = {
  missing: 'That document no longer exists',
  'no-vscode': 'VS Code isn’t installed in /Applications',
  error: 'Couldn’t open it in VS Code',
  'not-listed': 'Reopen the list and try again',
  invalid: 'Couldn’t open that document',
};

/** Why "Resume here" did not start a session; shared by cards, the Tree and Saved. */
const RESUME_TOAST: Record<ResumeRefusal, string> = {
  busy: 'Already resuming that session',
  'running-elsewhere': 'That session is already open in another terminal: not resuming it twice',
  'unknown-liveness': 'Nexus can’t tell yet whether that session is running: try again in a moment',
  failed: 'Couldn’t resume that session: it exited straight away',
};

const PARENT_TOAST: Partial<Record<ParentReply, string>> = {
  ...RESUME_TOAST,
  reopened: 'Parent session reopened in a new terminal',
  denied: 'Nexus isn’t allowed to control Terminal',
  error: 'Couldn’t open the parent session',
  unknown: 'Nexus doesn’t know where the parent session ran',
};

const CLOSE_TOAST: Partial<Record<CloseReply, string>> = {
  'not-found': 'That Terminal tab was already closed',
  'still-running': 'Something in that tab is still running: close it in Terminal',
  error: "Couldn't close that terminal",
};

const TRANSFER_TOAST: Partial<Record<TransferReply, string>> = {
  transferred: 'Moved into the embedded terminal',
  unavailable: 'The embedded terminal isn’t available (needs tmux): the session stays in Terminal',
  'unknown-liveness': RESUME_TOAST['unknown-liveness'],
  'other-content': 'That tab holds other work besides the agent: nothing was closed',
  failed:
    'Couldn’t resume that session in the embedded terminal; its tab is closed. Click the card to retry, or Start fresh',
  busy: 'Already moving that session',
  'not-found': 'That Terminal tab was already closed: nothing was moved',
  'still-running': 'Something in that tab is still running: the session wasn’t moved',
  error: 'Couldn’t move that session: its Terminal tab didn’t close',
  invalid: 'That session can’t be moved from Nexus',
};

const SAVE_TOAST: Record<SaveReply, string> = {
  saved: 'Saved to Saved sessions',
  updated: 'Already saved: title and command updated',
  invalid: "Can't save: this session's folder or agent is unknown",
  error: 'Could not save: writing saved-sessions.json failed',
};

const OPEN_SAVED_TOAST: Record<OpenSavedReply, string> = {
  ...RESUME_TOAST,
  focused: 'Still running: switched to its tab',
  opened: 'Reopened in a new terminal',
  denied: 'Nexus isn’t allowed to control Terminal',
  error: 'Couldn’t open that session',
  invalid: 'That saved session can no longer be reopened',
};

type Tab = 'map' | 'sessions' | 'brief' | 'saved';

const TABS: { key: Tab; label: string }[] = [
  { key: 'map', label: 'Map' },
  { key: 'sessions', label: 'Sessions' },
  { key: 'brief', label: 'Brief' },
  { key: 'saved', label: 'Saved sessions' },
];

const EMPTY_TREE: TreeGraph = { nodes: [], edges: [] };

const TREE_SHOWN_KEY = 'nexus.tree.shown';
/** Cards showing their closed family on the Tree tab (hidden by default); survives restarts. */
const loadTreeShown = (): ReadonlySet<string> => {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(TREE_SHOWN_KEY) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter(isSessionId) : []);
  } catch {
    return new Set();
  }
};

const TREE_TOAST: Partial<Record<ParentReply, string>> = {
  ...RESUME_TOAST,
  reopened: 'Session reopened in a new terminal',
  denied: 'Nexus isn’t allowed to control Terminal',
  error: 'Couldn’t open that session',
  unknown: 'Nexus doesn’t know where that session ran',
  invalid: 'That session can’t be reopened',
};

export function App({ api }: { api: NexusApi }) {
  const [state, dispatch] = useReducer(reducer, initialBoard);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [brief, setBrief] = useState<BriefPush | null>(null);
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<Tab>('map');
  const [saved, setSaved] = useState<SavedSession[]>([]);
  const { toast, show } = useToast();
  const grid = useRef<HTMLElement>(null);
  const pendingFocus = useRef<string | null | undefined>(undefined);

  const update = useCallback(
    (next: (s: BoardState) => BoardState) => dispatch({ type: 'state', next }),
    [],
  );

  useEffect(() => {
    void api.listSaved().then(setSaved);
  }, [api]);

  useEffect(() => {
    void api.getSettings().then(setSettings);
    return api.onSessions((push) => {
      dispatch({ type: 'push', push });
      setSettings(push.settings);
    });
  }, [api]);

  useEffect(() => {
    void api.getBrief().then(setBrief);
    return api.onBrief(setBrief);
  }, [api]);

  // mouseleave never fires if the window loses focus or hides with the pointer over the cards.
  useEffect(() => {
    const release = () => update((s) => setHover(s, false));
    const onVisibility = () => document.hidden && release();
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [update]);

  const models = useMemo(
    () => state.shown.map((row) => rowModel(row, state.notFoundIds)),
    [state.shown, state.notFoundIds],
  );
  const counts = useMemo(() => countBuckets(models), [models]);
  const loaded = state.latest !== null;
  const filters = useMemo(() => new Set(prefs.filters), [prefs.filters]);
  // While hovered, cards on screen keep their place and stay even if they stop matching (AC39).
  const onScreen = useRef<readonly string[]>([]);
  const matching = models.filter(
    (model) =>
      (matchesFilter(model, filters) && matchesQuery(model, query)) ||
      (state.hovering && onScreen.current.includes(model.id)),
  );
  const sorted = sortModels(matching, prefs.sort);
  const visible = state.hovering ? keepOrder(onScreen.current, sorted) : sorted;
  onScreen.current = visible.map((model) => model.id);
  const banner = state.latest ? bannerFor(state.latest, state.focusDenied) : null;
  const narrowed = filters.size > 0 || query.trim() !== '';

  const savePrefs = (next: Prefs) => {
    setPrefs(next);
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    } catch {
      // Storage full or unavailable: the choice still applies for this session.
    }
  };

  useEffect(() => {
    document.title = windowTitle(state.latest?.needsYouCount ?? 0);
  }, [state.latest?.needsYouCount]);

  // After ✕, keep keyboard focus among the cards: next, else previous, else the grid itself.
  useEffect(() => {
    const target = pendingFocus.current;
    if (target === undefined) return;
    pendingFocus.current = undefined;
    const card = target
      ? grid.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(target)}"]`)
      : null;
    (card ?? grid.current)?.focus({ preventScroll: true });
  });

  const focus = async (id: string) => {
    const reply = await api.focusSession(id);
    const refusal = reply in RESUME_TOAST ? RESUME_TOAST[reply as ResumeRefusal] : undefined;
    if (refusal) show(refusal);
    const outcome = focusOutcome(reply);
    update((s) => applyFocusOutcome(s, id, outcome));
  };

  // ✕: main asks, then closes the tab or hides the card. Either way the card leaves at once.
  const dismiss = async (id: string) => {
    const neighbour = neighbourOf(
      visible.map((model) => model.id),
      id,
    );
    const reply = await api.closeSession(id);
    const message = CLOSE_TOAST[reply];
    if (message) show(message);
    if (reply !== 'closed' && reply !== 'hidden') return;
    // After the dialog, focus is back on the ✕ that was pressed, if it was pressed from the cards.
    if (grid.current?.contains(document.activeElement)) pendingFocus.current = neighbour ?? null;
    update((s) => dismissRow(s, id));
  };

  // One launch per kind:id in flight; its button stays disabled until main answers.
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const inFlight = useRef(new Set<string>());
  const launch = async (key: string, run: () => Promise<void>) => {
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setPending(new Set(inFlight.current));
    try {
      await run();
    } finally {
      inFlight.current.delete(key);
      setPending(new Set(inFlight.current));
    }
  };

  const continueSession = (id: string) =>
    launch(`continue:${id}`, async () => show(CONTINUE_TOAST[await api.continueSession(id)]));

  const branchSession = (id: string) =>
    launch(`branch:${id}`, async () => show(BRANCH_TOAST[await api.branchSession(id)]));
  const transferSession = async (id: string) => {
    const reply = await api.transferSession(id);
    const message = TRANSFER_TOAST[reply];
    if (message) show(message);
    // The tab is closed and the resume failed: same dead-card state, with Start fresh.
    if (reply === 'failed') update((s) => applyFocusOutcome(s, id, 'not-found'));
  };
  const startFresh = async (id: string) => show(NEW_TOAST[await api.startFresh(id)]);
  const newSession = (agent: 'copilot' | 'cortex') =>
    launch(`new:${agent}`, async () => show(NEW_TOAST[await api.newSession(agent)]));

  const openDoc = async (id: string, path: string) => {
    const message = DOC_TOAST[await api.openDoc(id, path)];
    if (message) show(message);
  };

  const openParent = async (id: string) => {
    const message = PARENT_TOAST[await api.openParent(id)];
    if (message) show(message);
  };

  const treeModels = useMemo(
    () =>
      new Map(
        [
          ...(state.latest?.rows ?? []),
          ...(state.latest?.overlord ? [state.latest.overlord] : []),
        ].map((row) => [row.id, rowModel(row, state.notFoundIds)]),
      ),
    [state.latest?.rows, state.latest?.overlord, state.notFoundIds],
  );
  const [treeShown, setTreeShown] = useState<ReadonlySet<string>>(loadTreeShown);
  const treeGraph = state.latest?.tree ?? EMPTY_TREE;
  const treeHidden = useMemo(
    () => new Set(treeGraph.nodes.filter((n) => n.live && !treeShown.has(n.id)).map((n) => n.id)),
    [treeGraph, treeShown],
  );
  const toggleTreeShown = useCallback((id: string) => {
    setTreeShown((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      try {
        localStorage.setItem(TREE_SHOWN_KEY, JSON.stringify([...next]));
      } catch {}
      return next;
    });
  }, []);

  const openFromTree = async (id: string) => {
    const message = TREE_TOAST[await api.openSession(id)];
    if (message) show(message);
  };

  const copyResume = async (id: string) => {
    const command = await api.copyResume(id);
    show(command ? `Copied: ${command}` : 'No resume command for this session');
  };

  const saveSession = async (id: string) => {
    try {
      show(SAVE_TOAST[await api.saveSession(id)]);
      setSaved(await api.listSaved());
    } catch {
      show(SAVE_TOAST.error);
    }
  };

  const openSaved = async (id: string) => {
    try {
      show(OPEN_SAVED_TOAST[await api.openSaved(id)]);
    } catch {
      show(OPEN_SAVED_TOAST.error);
    }
  };

  const editSaved = async (id: string, change: SavedEdit) => {
    try {
      if (!(await api.editSaved(id, change))) show('Could not change that saved session');
      setSaved(await api.listSaved());
    } catch {
      show('Could not change that saved session');
    }
  };

  const removeSaved = async (id: string) => {
    try {
      show((await api.removeSaved(id)) ? 'Removed from Saved sessions' : 'Could not remove it');
      setSaved(await api.listSaved());
    } catch {
      show('Could not remove it');
    }
  };

  const toggle = (key: SettingKey, value: boolean) => {
    setSettings((current) => (current ? { ...current, [key]: value } : current));
    void api.setSetting(key, value);
  };

  return (
    <TooltipProvider delayDuration={300}>
      <div className="min-h-svh bg-[radial-gradient(ellipse_at_top,_var(--color-muted)_0%,_transparent_60%)]">
        <div className="mx-auto flex max-w-7xl flex-col gap-5 px-5 py-6">
          <header className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex size-9 items-center justify-center rounded-xl bg-primary/10 ring-1 ring-primary/20">
                <Radar className="size-5 text-primary" />
              </div>
              <div>
                <h1 className="font-heading text-lg font-semibold tracking-tight">Nexus</h1>
                <p className="text-xs text-muted-foreground">
                  Every Copilot and Cortex terminal, and whether it needs you.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <WorktreesButton
                onList={api.listWorktrees}
                onRemove={api.removeWorktrees}
                onDone={show}
              />
              {SETTINGS.map(({ key, label, icon: Icon }) => (
                <Tooltip key={key}>
                  <TooltipTrigger asChild>
                    <Toggle
                      variant="outline"
                      size="sm"
                      aria-label={label}
                      data-setting={key}
                      pressed={settings?.[key] ?? false}
                      onPressedChange={(pressed) => toggle(key, pressed)}
                      className="data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
                    >
                      <Icon className="size-4" />
                    </Toggle>
                  </TooltipTrigger>
                  <TooltipContent>{label}</TooltipContent>
                </Tooltip>
              ))}
            </div>
          </header>

          {banner && (
            <div
              role="status"
              className={cn(
                'banner flex items-center gap-3 rounded-xl border px-4 py-3 text-sm',
                banner === 'denied'
                  ? 'border-destructive/40 bg-destructive/10 text-destructive'
                  : 'border-border bg-card/60 text-muted-foreground',
              )}
            >
              <ShieldAlert className="size-4 shrink-0" />
              <span className="flex-1">{banner === 'denied' ? DENIED_TEXT : FIRST_RUN_TEXT}</span>
              {banner === 'denied' && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void api.openAutomationSettings()}
                >
                  Open Automation Settings
                </Button>
              )}
            </div>
          )}

          <div className="new-session flex flex-wrap items-center gap-2">
            {NEW_SESSIONS.map(({ agent, label, tip }) => (
              <Tooltip key={agent}>
                <TooltipTrigger asChild>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 text-xs"
                    disabled={pending.has(`new:${agent}`)}
                    onClick={() => void newSession(agent)}
                  >
                    <Plus className="size-3.5" />
                    {label}
                  </Button>
                </TooltipTrigger>
                <TooltipContent className="max-w-64">{tip}</TooltipContent>
              </Tooltip>
            ))}
          </div>

          <div
            role="tablist"
            aria-label="Views"
            className="tabs flex gap-1 border-b border-border/60"
          >
            {TABS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                data-tab={key}
                onClick={() => {
                  setTab(key);
                  if (key === 'saved') void api.listSaved().then(setSaved);
                }}
                className={cn(
                  '-mb-px flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-sm transition-colors',
                  tab === key
                    ? 'border-primary text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground',
                )}
              >
                {label}
                {key === 'saved' && saved.length > 0 && (
                  <span className="tabular-nums text-xs text-muted-foreground">{saved.length}</span>
                )}
              </button>
            ))}
          </div>

          {tab === 'map' ? (
            <TreeView
              graph={treeGraph}
              talking={state.latest?.talking}
              models={treeModels}
              handlers={{
                onFocus: (id) => void focus(id),
                onDismiss: (id) => void dismiss(id),
                onCopyResume: (id) => void copyResume(id),
                onSave: (id) => void saveSession(id),
                onContinue: (id) => void continueSession(id),
                onOpenParent: (id) => void openParent(id),
                onRename: (id, title) => void api.renameSession(id, title),
                onBranch: (id) => void branchSession(id),
                onTransfer: (id) => void transferSession(id),
                onStartFresh: (id) => void startFresh(id),
                onListDocs: api.listDocs,
                onOpenDoc: (id, path) => void openDoc(id, path),
              }}
              hidden={treeHidden}
              onToggleInactive={toggleTreeShown}
              onOpen={(id) => void openFromTree(id)}
              onLink={(a, b) => void api.setLink(a, b).then((reply) => show(LINK_TOAST[reply]))}
              onUnlink={(id) =>
                void api
                  .unlinkSession(id)
                  .then((reply) => show(reply === 'ok' ? 'Unlinked' : LINK_TOAST[reply]))
              }
            />
          ) : tab === 'saved' ? (
            <SavedList
              items={saved}
              onOpen={(id) => void openSaved(id)}
              onRemove={(id) => void removeSaved(id)}
              onEdit={(id, change) => void editSaved(id, change)}
            />
          ) : tab === 'brief' ? (
            <BriefCard
              push={brief}
              onRunNow={api.runBrief}
              onSetProvider={api.setBriefProvider}
              onDefer={api.deferBriefItem}
              onUndefer={api.undeferBriefItem}
              onOpenUrl={api.openBriefUrl}
            />
          ) : (
            <>
              <OverlordCard
                row={state.latest?.overlord ?? null}
                onFocus={(id) => void focus(id)}
                onActivate={api.activateOverlord}
              />

              <section aria-label="Search, filter and sort" className="toolbar flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-56 flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                    <input
                      type="search"
                      aria-label="Search sessions"
                      placeholder="Search title, repo, branch, ticket…"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      onKeyDown={(event) => event.key === 'Escape' && setQuery('')}
                      className="h-8 w-full rounded-lg border border-input bg-card/60 pr-8 pl-8 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 [&::-webkit-search-cancel-button]:hidden"
                    />
                    {query && (
                      <button
                        type="button"
                        aria-label="Clear search"
                        onClick={() => setQuery('')}
                        className="absolute top-1/2 right-2 -translate-y-1/2 rounded text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-4" />
                      </button>
                    )}
                  </div>
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <ArrowDownUp className="size-4" />
                    <span className="sr-only">Sort</span>
                    <select
                      aria-label="Sort"
                      value={prefs.sort}
                      onChange={(event) =>
                        isSortKey(event.target.value) &&
                        savePrefs({ ...prefs, sort: event.target.value })
                      }
                      className="h-8 rounded-lg border border-input bg-card/60 px-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
                    >
                      {SORTS.map(({ key, label }) => (
                        <option key={key} value={key}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <ToggleGroup
                    type="multiple"
                    variant="outline"
                    size="sm"
                    aria-label="Filter by state"
                    value={prefs.filters}
                    onValueChange={(next) =>
                      savePrefs({ ...prefs, filters: next.filter(isBucket) })
                    }
                    className="flex-wrap"
                  >
                    {FILTERS.map(({ bucket, label }) => {
                      const tone = TONE[CHIP_TONE[bucket]];
                      return (
                        <ToggleGroupItem
                          key={bucket}
                          value={bucket}
                          data-filter={bucket}
                          aria-label={`${label} (${counts[bucket]})`}
                          className="gap-1.5 px-2.5 data-[state=on]:bg-accent data-[state=on]:text-foreground"
                        >
                          <span className={cn('inline-flex size-2 rounded-full', tone.dot)} />
                          {label}
                          <span className="tabular-nums text-muted-foreground">
                            {counts[bucket]}
                          </span>
                        </ToggleGroupItem>
                      );
                    })}
                  </ToggleGroup>
                  {narrowed && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs text-muted-foreground"
                      onClick={() => {
                        setQuery('');
                        savePrefs({ ...prefs, filters: [] });
                      }}
                    >
                      Show all
                    </Button>
                  )}
                  <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                    {loaded ? `${visible.length} of ${models.length}` : ''}
                  </span>
                </div>
              </section>

              {!loaded ? (
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {[0, 1, 2].map((i) => (
                    <Skeleton key={i} className="h-40 rounded-xl" />
                  ))}
                </div>
              ) : visible.length === 0 ? (
                <div className="empty flex flex-col items-center gap-2 rounded-xl border border-dashed border-border/60 py-14 text-center">
                  <p className="text-sm font-medium">
                    {models.length === 0 ? EMPTY_TEXT : NO_MATCH_TEXT}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {models.length === 0
                      ? 'Running Copilot and Cortex terminals appear here, including ones started before Nexus.'
                      : 'Clear the search or filters to see every session.'}
                  </p>
                </div>
              ) : (
                <section
                  ref={grid}
                  tabIndex={-1}
                  aria-label="Agent sessions"
                  className="cards grid gap-4 outline-none md:grid-cols-2 xl:grid-cols-3"
                  onMouseEnter={() => update((s) => setHover(s, true))}
                  onMouseLeave={() => update((s) => setHover(s, false))}
                >
                  {visible.map((model) => (
                    <SessionCard
                      key={model.id}
                      model={model}
                      pending={pending}
                      onFocus={(id) => void focus(id)}
                      onDismiss={(id) => void dismiss(id)}
                      onCopyResume={(id) => void copyResume(id)}
                      onSave={(id) => void saveSession(id)}
                      onContinue={(id) => void continueSession(id)}
                      onOpenParent={(id) => void openParent(id)}
                      onRename={(id, title) => void api.renameSession(id, title)}
                      onBranch={(id) => void branchSession(id)}
                      onTransfer={(id) => void transferSession(id)}
                      onStartFresh={(id) => void startFresh(id)}
                      onListDocs={api.listDocs}
                      onOpenDoc={(id, path) => void openDoc(id, path)}
                    />
                  ))}
                </section>
              )}
            </>
          )}
        </div>
      </div>
      <Toast message={toast} />
    </TooltipProvider>
  );
}
