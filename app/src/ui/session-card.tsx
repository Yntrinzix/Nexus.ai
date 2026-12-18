import {
  ArrowUpFromLine,
  BookmarkPlus,
  BookOpen,
  Bot,
  CircleCheck,
  CircleDashed,
  Copy,
  CornerLeftUp,
  CornerRightDown,
  Eye,
  EyeOff,
  FileDiff,
  FileText,
  FolderGit2,
  Gauge,
  GitBranch,
  Info,
  MoveRight,
  NotebookPen,
  Pencil,
  ShieldAlert,
  Split,
  SquareArrowOutUpRight,
  Ticket,
  Timer,
  TriangleAlert,
  Users,
  X,
} from 'lucide-react';
import { type KeyboardEvent, type MouseEvent, type ReactNode, useState } from 'react';
import type { DocLinkGroup } from '../core/docs';
import { CONTEXT_HIGH_PERCENT, CONTEXT_WARN_PERCENT, verifyState } from '../core/facts';
import { TITLE_MAX } from '../shared/ipc';
import { GUESS_TEXT, NOT_FOUND_TEXT, type RowModel, TONE_LABEL, UNKNOWN_TEXT } from '../view';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from './components/ui/card';
import { Popover, PopoverContent, PopoverTrigger } from './components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from './components/ui/tooltip';
import { TONE } from './lib/tones';
import { cn } from './lib/utils';

export interface SessionCardProps {
  model: RowModel;
  /** `kind:id` launches in flight: their buttons are disabled until main answers. */
  pending?: ReadonlySet<string> | undefined;
  onFocus: (id: string) => void;
  onDismiss: (id: string) => void;
  onCopyResume: (id: string) => void;
  onSave: (id: string) => void;
  onContinue: (id: string) => void;
  onOpenParent: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onBranch: (id: string) => void;
  onTransfer: (id: string) => void;
  /** Dead card only: a new session of the same agent in the same folder. */
  onStartFresh?: ((id: string) => void) | undefined;
  onListDocs: (id: string) => Promise<DocLinkGroup[]>;
  onOpenDoc: (id: string, path: string) => void;
  /** Tree tab only: show or hide this card's closed parents and children. */
  inactive?: { hidden: boolean; count: number; onToggle: (id: string) => void } | undefined;
}

// Buttons inside the card must not also trigger the card's own focus action.
const isolate = (action: () => void) => (event: MouseEvent) => {
  event.stopPropagation();
  action();
};
const stopKeys = (event: KeyboardEvent) => event.stopPropagation();

export function SessionCard({
  model,
  pending,
  onFocus,
  onDismiss,
  onCopyResume,
  onSave,
  onContinue,
  onOpenParent,
  onRename,
  onBranch,
  onTransfer,
  onStartFresh,
  onListDocs,
  onOpenDoc,
  inactive,
}: SessionCardProps) {
  const tone = TONE[model.tone];
  const Icon = tone.icon;
  const label = TONE_LABEL[model.tone];
  const closed = model.tone === 'closed';

  return (
    <Card
      data-id={model.id}
      data-tone={model.tone}
      data-active={model.active}
      role="button"
      tabIndex={0}
      aria-label={`${model.agent}: ${model.title}, ${label}`}
      onClick={() => onFocus(model.id)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target === event.currentTarget) onFocus(model.id);
      }}
      className={cn(
        'session-card cursor-pointer gap-3 border-border/60 bg-card/60 py-4 outline-none transition-all hover:-translate-y-0.5 hover:border-border focus-visible:ring-2 focus-visible:ring-ring',
        tone.ring,
        closed && 'opacity-60 hover:opacity-90',
        model.active && 'live-card',
      )}
    >
      <CardHeader className="gap-2 px-4">
        <div className="flex items-center justify-between gap-2">
          <span
            className={cn(
              'flex items-center gap-1.5 text-xs font-medium',
              model.agent === 'Cortex' ? 'text-sky-300' : 'text-foreground/90',
            )}
          >
            <Bot className="size-3.5" />
            {model.agent}
          </span>
          <div className="flex items-center gap-1">
            {model.active && (
              <span className="live-pill rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-emerald-300">
                LIVE
              </span>
            )}
            {model.where && (
              <span className="where-tag rounded-md border border-border/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {model.where === 'nexus' ? 'Nexus' : 'CLI'}
              </span>
            )}
            <UnverifiedBadge model={model} />
            <FamilyBadge model={model} />
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge
                  variant="outline"
                  className={cn('state-badge gap-1.5 font-medium', tone.badge)}
                >
                  <span className="relative flex size-2">
                    {tone.pulse && (
                      <span
                        className={cn(
                          'absolute inline-flex size-full animate-ping rounded-full opacity-60',
                          tone.dot,
                        )}
                      />
                    )}
                    <span className={cn('relative inline-flex size-2 rounded-full', tone.dot)} />
                  </span>
                  {label}
                </Badge>
              </TooltipTrigger>
              <TooltipContent>{model.unknown ? UNKNOWN_TEXT : label}</TooltipContent>
            </Tooltip>
            {model.inState && (
              <span
                className={cn('in-state flex items-center gap-1 text-xs tabular-nums', tone.text)}
                title={`${label} for ${model.inState}`}
              >
                <Timer className="size-3.5" />
                {model.inState}
              </span>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="dismiss text-muted-foreground hover:text-foreground"
                  aria-label={`Close ${model.title}`}
                  onClick={isolate(() => onDismiss(model.id))}
                  onKeyDown={stopKeys}
                >
                  <X />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {model.canFocus ? 'Close this terminal (asks first)' : 'Hide this card'}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
        <TitleEditor model={model} onRename={onRename} />
      </CardHeader>

      {/* One status line, always there, so every card is the same height; the rest is in Info. */}
      <CardContent className="flex h-5 items-center gap-2 px-4 text-xs text-muted-foreground">
        {model.notFound ? (
          <p className="notice flex min-w-0 items-center gap-1.5 text-amber-300">
            <TriangleAlert className="size-3.5 shrink-0" />
            <span className="truncate">{NOT_FOUND_TEXT}</span>
            {onStartFresh && (
              <Button
                variant="outline"
                size="xs"
                className="start-fresh ml-1 h-5 shrink-0 px-2 text-xs"
                onClick={isolate(() => onStartFresh(model.id))}
                onKeyDown={stopKeys}
              >
                Start fresh
              </Button>
            )}
          </p>
        ) : (
          model.waitingFor &&
          !closed && (
            <p className={cn('waiting flex min-w-0 items-center gap-1.5', tone.text)}>
              <Icon className={cn('size-3.5 shrink-0', tone.spin && 'animate-spin')} />
              <span className="truncate">{model.waitingFor}</span>
            </p>
          )
        )}
        {model.resumedAgo && (
          <span className="resumed shrink-0 text-xs text-sky-300" title="Resumed here by Nexus">
            resumed {model.resumedAgo} ago
          </span>
        )}
        {!model.inState && (
          <span className="age ml-auto flex shrink-0 items-center gap-1 tabular-nums">
            <Timer className="size-3.5" />
            {model.age}
          </span>
        )}
      </CardContent>

      <CardFooter className="mt-auto flex-nowrap gap-2 border-t border-border/50 px-4 pt-3 pb-3">
        {model.canFocus && (
          <IconAction
            label="Open terminal"
            tip="Bring this session's Terminal tab to the front"
            variant={model.tone === 'waiting' ? 'default' : 'secondary'}
            onClick={() => onFocus(model.id)}
          >
            <SquareArrowOutUpRight />
          </IconAction>
        )}
        {model.canBranch && (
          <IconAction
            label="Branch"
            tip="Branch: a new session that starts small and recalls this one's history only when you ask about it"
            className="branch"
            disabled={pending?.has(`branch:${model.id}`)}
            onClick={() => onBranch(model.id)}
          >
            <GitBranch />
          </IconAction>
        )}
        {model.canTransfer && (
          <IconAction
            label="Transfer to tmux"
            tip="Close this Terminal tab and resume the same session in Nexus's embedded terminal"
            className="transfer"
            onClick={() => onTransfer(model.id)}
          >
            <MoveRight />
          </IconAction>
        )}
        <DocsAction model={model} onListDocs={onListDocs} onOpenDoc={onOpenDoc} />
        {model.canContinue && (
          <IconAction
            label="Continue in new terminal"
            tip="Context is getting long: write a handover, then continue in a new terminal"
            variant="outline"
            className="continue border-amber-500/40 text-amber-200"
            disabled={pending?.has(`continue:${model.id}`)}
            onClick={() => onContinue(model.id)}
          >
            <Split />
          </IconAction>
        )}
        {model.resume && (
          <IconAction
            label="Copy resume"
            tip="Copy the command that reopens this session"
            onClick={() => onCopyResume(model.id)}
          >
            <Copy />
          </IconAction>
        )}
        {model.resume && (
          <IconAction
            label="Save session"
            tip="Save the resume command to the Saved sessions tab, to reopen this session later"
            className="save"
            onClick={() => onSave(model.id)}
          >
            <BookmarkPlus />
          </IconAction>
        )}
        <InfoAction model={model} onOpenParent={onOpenParent} />
        {inactive && inactive.count > 0 && (
          <IconAction
            label={inactive.hidden ? 'Show inactive' : 'Hide inactive'}
            tip={`${inactive.hidden ? 'Show' : 'Hide'} this session's ${inactive.count} closed parent and child sessions`}
            className="inactive-toggle"
            onClick={() => inactive.onToggle(model.id)}
          >
            {inactive.hidden ? <Eye /> : <EyeOff />}
          </IconAction>
        )}
        <span className="ml-auto min-w-0 truncate font-mono text-[10px] text-muted-foreground/60">
          {model.id.startsWith('proc-') ? model.id : model.id.slice(0, 8)}
        </span>
      </CardFooter>
    </Card>
  );
}

const Chip = ({
  icon: Icon,
  className,
  title,
  children,
}: {
  icon: typeof Ticket;
  className?: string;
  title?: string;
  children: ReactNode;
}) => (
  <span className={cn('flex min-w-0 items-center gap-1', className)} title={title}>
    <Icon className="size-3.5 shrink-0" />
    <span className="truncate">{children}</span>
  </span>
);

/** The ticket's own record (progress.md), so it is labelled as the ticket's, not the session's. */
function TicketLine({ model }: { model: RowModel }) {
  const ticket = model.facts?.ticket;
  if (!ticket && !model.ticket) return null;
  if (!ticket)
    return (
      <p className="ticket flex items-center gap-1.5">
        <Chip icon={Ticket} className="font-mono text-foreground/80">
          {model.ticket}
        </Chip>
      </p>
    );
  return (
    <p className="ticket flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <Chip icon={Ticket} className="font-mono text-foreground/80">
        {ticket.id}
      </Chip>
      {ticket.state && <span className="text-foreground/80">· {ticket.state}</span>}
      {ticket.next && (
        <span className="min-w-0 truncate" title={`Next: ${ticket.next}`}>
          · next: {ticket.next}
        </span>
      )}
      {ticket.blockedOn && (
        <span
          className="ticket-blocked min-w-0 truncate text-amber-300"
          title={`Blocked on: ${ticket.blockedOn}`}
        >
          · blocked on: {ticket.blockedOn}
        </span>
      )}
      <span
        className={cn('ticket-updated', ticket.stale && 'text-amber-300')}
        title={
          ticket.stale ? 'progress.md not updated in over 14 days' : 'progress.md last updated'
        }
      >
        · {ticket.updated ? `updated ${ticket.updated}` : 'no update date'}
      </span>
    </p>
  );
}

const VERIFY_CHIP = {
  changed: {
    className: 'text-amber-300',
    label: 'changed, not verified',
    title: "this repo has uncommitted or unpushed work and verify hasn't passed for it",
  },
  clean: {
    className: '',
    label: 'not verified',
    title: "verify hasn't passed for the current commit and changes",
  },
  'no-check': {
    className: '',
    label: 'no verify check',
    title: 'verify finds no check command here: add a .verify file at the repo root',
  },
} as const;

function VerifyChip({ model }: { model: RowModel }) {
  const state = verifyState(model.facts);
  if (!state) return null;
  if (state === 'verified')
    return (
      <Chip
        icon={CircleCheck}
        className="verified text-emerald-300"
        title="verify passed for the current commit and changes"
      >
        verified {model.verifiedAgo} ago
      </Chip>
    );
  const chip = VERIFY_CHIP[state];
  return (
    <Chip
      icon={state === 'changed' ? TriangleAlert : CircleDashed}
      className={cn('verified', `verify-${state}`, chip.className)}
      title={chip.title}
    >
      {chip.label}
    </Chip>
  );
}

/** Header icon when the repo changed without a verify pass, so it shows without opening Info. */
function UnverifiedBadge({ model }: { model: RowModel }) {
  if (verifyState(model.facts) !== 'changed') return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="unverified-badge flex items-center text-amber-300"
          role="img"
          aria-label={VERIFY_CHIP.changed.label}
        >
          <ShieldAlert className="size-3.5" />
        </span>
      </TooltipTrigger>
      <TooltipContent>{VERIFY_CHIP.changed.title}</TooltipContent>
    </Tooltip>
  );
}

/** The git checkout's state, shared by every session in it. */
function RepoLine({ model }: { model: RowModel }) {
  const facts = model.facts;
  if (!facts?.inRepo) return null;
  return (
    <p className="repo-facts flex flex-wrap items-center gap-x-3 gap-y-1">
      <VerifyChip model={model} />
      {facts.uncommitted ? (
        <Chip icon={FileDiff} className="uncommitted text-amber-300">
          {facts.uncommitted} uncommitted
        </Chip>
      ) : null}
      {facts.unpushed ? (
        <Chip icon={ArrowUpFromLine} className="unpushed text-sky-300" title="commits on no remote">
          {facts.unpushed} unpushed
        </Chip>
      ) : null}
    </p>
  );
}

/** Header icon when other sessions have something for this one; amber when any is a warning. */
function FamilyBadge({ model }: { model: RowModel }) {
  const alerts = model.facts?.alerts ?? [];
  if (!alerts.length) return null;
  const warn = alerts.some((alert) => alert.level === 'warn');
  const Glyph = warn ? TriangleAlert : Users;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            'family-badge flex items-center gap-0.5 text-xs tabular-nums',
            warn ? 'warn text-amber-300' : 'text-sky-300',
          )}
          role="img"
          aria-label={alerts.map((alert) => alert.text).join('; ')}
        >
          <Glyph className="size-3.5" />
          {alerts.length > 1 && alerts.length}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {alerts.map((alert) => (
          <div key={`${alert.source}:${alert.text}`}>{alert.text}</div>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

/** Notes, links and collisions with other sessions (family hook). Hidden when there are none. */
function FamilyLine({ model }: { model: RowModel }) {
  const alerts = model.facts?.alerts ?? [];
  if (!alerts.length) return null;
  return (
    <p className="family flex flex-wrap items-center gap-x-3 gap-y-1">
      {alerts.map((alert) => (
        <Chip
          key={`${alert.source}:${alert.text}`}
          icon={alert.level === 'warn' ? TriangleAlert : Users}
          className={cn('family-alert', alert.level === 'warn' ? 'text-amber-300' : 'text-sky-300')}
          title={alert.text}
        >
          {alert.text}
        </Chip>
      ))}
    </p>
  );
}

/** What this session itself wrote under ~/.ai, as seen by the hook. Hidden until it saves something. */
function DocsLine({ model }: { model: RowModel }) {
  if (!model.knowledgeAgo && !model.docsAgo) return null;
  return (
    <p className="docs flex flex-wrap items-center gap-x-3 gap-y-1">
      {model.knowledgeAgo && (
        <Chip
          icon={BookOpen}
          className="knowledge text-violet-300"
          title="This session saved to ~/.ai/Knowledge"
        >
          knowledge {model.knowledgeAgo} ago
        </Chip>
      )}
      {model.docsAgo && (
        <Chip
          icon={NotebookPen}
          className="docs-updated text-sky-300"
          title="This session updated ~/.ai/Tickets or ~/.ai/docs"
        >
          docs {model.docsAgo} ago
        </Chip>
      )}
    </p>
  );
}

/** "Parent session" (click: its tab, or reopen it) and, on the old card, where it continued. */
function LineageLine({
  model,
  onOpenParent,
}: {
  model: RowModel;
  onOpenParent: (id: string) => void;
}) {
  if (!model.parent && !model.continuedIn && model.branches.length === 0) return null;
  const from = model.parent?.kind === 'branch' ? 'Branched from' : 'Parent session';
  const earlier = model.ancestors.length ? `\nEarlier: ${model.ancestors.join(' ‹ ')}` : '';
  return (
    <div className="lineage flex flex-col gap-1">
      {model.parent && (
        <button
          type="button"
          className="parent flex w-fit max-w-full items-center gap-1 rounded text-left hover:text-foreground"
          title={`${model.parent.open ? 'Jump to its terminal' : 'Closed: reopen it in a new terminal'}${earlier}`}
          onClick={isolate(() => onOpenParent(model.id))}
          onKeyDown={stopKeys}
        >
          <CornerLeftUp className="size-3.5 shrink-0" />
          <span className="truncate">
            {from}: <span className="text-foreground/90">{model.parent.label}</span>
            {model.ancestors.length > 0 && ` (+${model.ancestors.length} earlier)`}
            {!model.parent.open && ' · closed'}
          </span>
        </button>
      )}
      {model.branches.length > 0 && (
        <span className="branches flex items-center gap-1" title={model.branches.join('\n')}>
          <GitBranch className="size-3.5 shrink-0" />
          <span className="truncate">
            {model.branches.length === 1 ? 'Branch' : `${model.branches.length} branches`}:{' '}
            {model.branches.join(', ')}
          </span>
        </span>
      )}
      {model.continuedIn && (
        <span className="continued flex items-center gap-1">
          <CornerRightDown className="size-3.5 shrink-0" />
          <span className="truncate">Continued in: {model.continuedIn}</span>
        </span>
      )}
    </div>
  );
}

/** Cortex: tokens in use (live). Copilot: only how many times it compacted the conversation. */
function ContextLine({ model }: { model: RowModel }) {
  const context = model.facts?.context;
  if (!context) return null;
  if (context.kind === 'compactions')
    return context.count > 0 ? (
      <p className="context flex items-center gap-1.5">
        <Gauge className={cn('size-3.5', context.count >= 1 && 'text-amber-300')} />
        compacted {context.count}×
      </p>
    ) : null;
  const fill =
    context.percent >= CONTEXT_HIGH_PERCENT
      ? '[&::-webkit-progress-value]:bg-destructive'
      : context.percent >= CONTEXT_WARN_PERCENT
        ? '[&::-webkit-progress-value]:bg-amber-400'
        : '[&::-webkit-progress-value]:bg-sky-400';
  return (
    <div
      className="context flex items-center gap-2"
      title={`${context.used.toLocaleString()} of ${context.window.toLocaleString()} tokens`}
    >
      <Gauge className="size-3.5 shrink-0" />
      <span className="tabular-nums">context {context.percent}%</span>
      <progress
        className={cn(
          'meter h-1.5 w-24 overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-muted',
          fill,
        )}
        max={100}
        value={context.percent}
      />
    </div>
  );
}

/** The title, with a pencil to rename it. Enter or leaving the field saves; Esc cancels; empty resets. */
function TitleEditor({
  model,
  onRename,
}: {
  model: RowModel;
  onRename: (id: string, title: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => {
    if (draft === null) return;
    const next = draft.trim();
    setDraft(null);
    if (next !== model.title || (next === '' && model.customTitle)) onRename(model.id, next);
  };

  if (draft !== null)
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: only stops clicks reaching the card
      // biome-ignore lint/a11y/useKeyWithClickEvents: keys are handled by the input itself
      <div className="flex flex-col gap-1" onClick={(event) => event.stopPropagation()}>
        <input
          // biome-ignore lint/a11y/noAutofocus: the user just asked to edit this field
          autoFocus
          aria-label="Card title"
          className="rename h-8 w-full rounded-md border border-input bg-background px-2 text-[15px] font-semibold outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
          value={draft}
          maxLength={TITLE_MAX}
          placeholder="Empty: use the automatic title"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={save}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'Enter') save();
            if (event.key === 'Escape') setDraft(null);
          }}
        />
        <span className="text-[11px] text-muted-foreground">
          Enter saves · Esc cancels · empty goes back to the automatic title
        </span>
      </div>
    );

  return (
    <div className="group/title flex items-start gap-1">
      <CardTitle
        className="title line-clamp-2 min-h-[2lh] min-w-0 flex-1 text-[15px] leading-snug"
        title={model.title}
      >
        {model.title || <span className="italic text-muted-foreground">Untitled session</span>}
      </CardTitle>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className="rename-button shrink-0 text-muted-foreground opacity-0 group-hover/card:opacity-100 focus-visible:opacity-100 hover:text-foreground"
            aria-label={`Rename ${model.title || 'session'}`}
            onClick={isolate(() => setDraft(model.title))}
            onKeyDown={stopKeys}
          >
            <Pencil />
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          {model.customTitle ? 'Rename (this is your own title)' : 'Rename this card'}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

/** A footer action: icon only, with a Radix tooltip saying what it does. */
function IconAction({
  label,
  tip,
  variant = 'secondary',
  className,
  disabled,
  onClick,
  children,
}: {
  label: string;
  tip: string;
  variant?: 'default' | 'secondary' | 'outline';
  className?: string;
  disabled?: boolean | undefined;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-sm"
          variant={variant}
          aria-label={label}
          disabled={disabled}
          className={cn('[&_svg]:size-3.5', className)}
          onClick={isolate(onClick)}
          onKeyDown={stopKeys}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">{tip}</TooltipContent>
    </Tooltip>
  );
}

/** Folder, git branch, lineage, repo state and context use, kept off the card face. */
function InfoAction({
  model,
  onOpenParent,
}: {
  model: RowModel;
  onOpenParent: (id: string) => void;
}) {
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              size="icon-sm"
              variant="secondary"
              aria-label="Session info"
              className="info [&_svg]:size-3.5"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={stopKeys}
            >
              <Info />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent className="max-w-64">
          Folder, branch, lineage, verify and context for this session
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="start"
        className="info-popup flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2.5 text-xs text-muted-foreground"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <span
            className="repo flex min-w-0 items-center gap-1"
            title={model.cwd || 'unknown folder'}
          >
            <FolderGit2 className="size-3.5 shrink-0" />
            <span className="truncate">{model.repo || 'unknown folder'}</span>
          </span>
          {model.branch && (
            <span className="flex min-w-0 items-center gap-1">
              <GitBranch className="size-3.5 shrink-0" />
              <span className="max-w-[14rem] truncate font-mono" title={model.branch}>
                {model.branch}
              </span>
            </span>
          )}
        </div>
        <TicketLine model={model} />
        <DocsLine model={model} />
        <LineageLine model={model} onOpenParent={onOpenParent} />
        <RepoLine model={model} />
        <FamilyLine model={model} />
        <ContextLine model={model} />
        {model.guess && (
          <p className="guess text-[11px] text-muted-foreground/70" title={GUESS_TEXT}>
            best guess: {GUESS_TEXT}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Documents and knowledge behind this session, as links that open in VS Code. Loaded on open. */
function DocsAction({
  model,
  onListDocs,
  onOpenDoc,
}: {
  model: RowModel;
  onListDocs: (id: string) => Promise<DocLinkGroup[]>;
  onOpenDoc: (id: string, path: string) => void;
}) {
  const [groups, setGroups] = useState<DocLinkGroup[] | null>(null);
  const onOpenChange = (open: boolean) => {
    if (!open) return;
    setGroups(null);
    void onListDocs(model.id).then(setGroups);
  };
  return (
    <Popover onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              size="icon-sm"
              variant="secondary"
              aria-label="Documents"
              className="docs-button [&_svg]:size-3.5"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={stopKeys}
            >
              <FileText />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent className="max-w-64">
          Documents and knowledge behind this session: open them in VS Code
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="start"
        className="docs-popup max-h-96 w-[min(22rem,calc(100vw-2rem))] overflow-y-auto"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <p className="mb-2 text-xs font-medium text-foreground/90">
          Documents · {model.title || 'session'}
        </p>
        {groups === null ? (
          <p className="text-xs text-muted-foreground">Looking…</p>
        ) : groups.length === 0 ? (
          <p className="docs-empty text-xs text-muted-foreground">
            No documents yet. They appear once this session reads or writes notes in ~/.ai, or works
            on a ticket or repo with docs.
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {groups.map((group) => (
              <section key={group.title} className="docs-group flex flex-col gap-1">
                <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  {group.title}
                </h3>
                {group.links.map((link) => (
                  <button
                    key={link.path}
                    type="button"
                    className="doc-link flex flex-col rounded-md px-2 py-1 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
                    title={link.missing ? `${link.path} (no longer on disk)` : link.path}
                    disabled={link.missing}
                    onClick={() => onOpenDoc(model.id, link.path)}
                  >
                    <span className="flex items-center gap-1.5 text-sm text-foreground">
                      <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className={link.missing ? 'truncate line-through' : 'truncate'}>
                        {link.name}
                      </span>
                    </span>
                    <span className="truncate pl-5 text-[11px] text-muted-foreground">
                      {link.folder}
                      {link.note && ` · ${link.note}`}
                    </span>
                  </button>
                ))}
              </section>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
