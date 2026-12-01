import { ChevronDown, Ellipsis, Newspaper, Play, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import {
  type BriefItem,
  type BriefPush,
  type BriefSections,
  type DeferMode,
  isOpenableUrl,
  isProvider,
  MISSING_TEXT,
  PROVIDERS,
  type Provider,
} from '../core/brief';
import type { DeferReply, OpenUrlReply, RunBriefReply, SetProviderReply } from '../shared/ipc';
import { Button } from './components/ui/button';
import { Card, CardContent, CardHeader } from './components/ui/card';
import { Popover, PopoverContent, PopoverTrigger } from './components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from './components/ui/tooltip';
import { cn } from './lib/utils';

interface Props {
  push: BriefPush | null;
  onRunNow: () => Promise<RunBriefReply>;
  onSetProvider: (provider: Provider) => Promise<SetProviderReply>;
  onDefer: (id: string, mode: DeferMode, sig: string) => Promise<DeferReply>;
  onUndefer: (id: string) => Promise<DeferReply>;
  onOpenUrl: (url: string) => Promise<OpenUrlReply>;
}

type ItemActions = Pick<Props, 'onDefer' | 'onUndefer' | 'onOpenUrl'> & {
  onNote: (note: string) => void;
};

const PROVIDER_LABEL: Record<Provider, string> = {
  none: 'Facts only',
  cortex: 'Cortex',
  copilot: 'Copilot',
};

const RUN_NOTE: Record<RunBriefReply, string> = {
  started: 'Brief started: it appears here when it’s written',
  'not-installed': 'The brief job isn’t installed: run install.py --brief',
  error: 'Couldn’t start the brief',
};

const PROVIDER_NOTE: Record<SetProviderReply, string> = {
  saved: '',
  invalid: 'Couldn’t save the provider',
  error: 'Couldn’t save the provider',
};

const DEFER_CHOICES: { mode: DeferMode; label: string }[] = [
  { mode: 'change', label: 'Defer until it changes' },
  { mode: 'week', label: 'Defer for a week' },
  { mode: 'forever', label: 'Defer for good' },
];

const FAILED_NOTE = {
  defer: 'Couldn’t defer that',
  undefer: 'Couldn’t undefer that',
  open: 'Couldn’t open that link',
};

const openLabel = (url: string) =>
  url.startsWith('https://github.com/') ? 'Open on GitHub' : 'Open in Jira';

const timeOf = (ms: number) =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' }).format(ms);

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'text'; text: string };

/** Headings, bullets and plain lines only; everything stays text, never HTML. */
const toBlocks = (body: string) =>
  body.split('\n').reduce<Block[]>((blocks, raw) => {
    const line = raw.trim().replace(/\*\*|`/g, '');
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    const last = blocks.at(-1);
    if (!line) return blocks;
    if (heading?.[1] && heading[2] !== undefined)
      return [...blocks, { kind: 'heading', level: heading[1].length, text: heading[2] }];
    if (bullet?.[1] !== undefined)
      return last?.kind === 'list'
        ? [...blocks.slice(0, -1), { kind: 'list', items: [...last.items, bullet[1]] }]
        : [...blocks, { kind: 'list', items: [bullet[1]] }];
    return [...blocks, { kind: 'text', text: line.replace(/^>\s?/, '') }];
  }, []);

function BriefBody({ body }: { body: string }) {
  return (
    <div className="brief-body flex flex-col gap-1.5 text-sm leading-relaxed">
      {toBlocks(body).map((block, index) => {
        const key = `${block.kind}-${index}`;
        if (block.kind === 'heading')
          return block.level <= 2 ? (
            <h3 key={key} className="pt-1 font-heading text-sm font-semibold">
              {block.text}
            </h3>
          ) : (
            <h4 key={key} className="text-xs font-semibold text-muted-foreground uppercase">
              {block.text}
            </h4>
          );
        if (block.kind === 'list')
          return (
            <ul key={key} className="list-disc pl-5 text-foreground/90">
              {block.items.map((item, itemIndex) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: lines are static text, never reordered
                <li key={itemIndex}>{item}</li>
              ))}
            </ul>
          );
        return (
          <p key={key} className="text-foreground/90">
            {block.text}
          </p>
        );
      })}
    </div>
  );
}

const menuItemClass =
  'w-full rounded-md px-2 py-1.5 text-left text-xs outline-none hover:bg-muted focus-visible:bg-muted';

function ItemRow({ item, actions }: { item: BriefItem; actions: ItemActions }) {
  const [open, setOpen] = useState(false);
  const run = async (action: () => Promise<string>, failed: string) => {
    setOpen(false);
    const reply = await action();
    actions.onNote(reply === 'saved' || reply === 'opened' ? '' : failed);
  };
  return (
    <li className="brief-item flex items-start gap-2">
      <span className="client-chip shrink-0 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-xs text-muted-foreground">
        {item.client}
      </span>
      <span className="min-w-0 flex-1 text-foreground/90">{item.text}</span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            className="size-6 shrink-0"
            aria-label={`Actions for ${item.ticket} · ${item.text}`}
          >
            <Ellipsis className="size-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" role="menu" className="flex w-52 flex-col gap-0.5 p-1">
          {DEFER_CHOICES.map(({ mode, label }) => (
            <button
              key={mode}
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() =>
                void run(() => actions.onDefer(item.id, mode, item.sig), FAILED_NOTE.defer)
              }
            >
              {label}
            </button>
          ))}
          {isOpenableUrl(item.url) && (
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => void run(() => actions.onOpenUrl(item.url), FAILED_NOTE.open)}
            >
              {openLabel(item.url)}
            </button>
          )}
        </PopoverContent>
      </Popover>
    </li>
  );
}

function ItemSection({
  title,
  items,
  empty,
  actions,
}: {
  title: string;
  items: BriefItem[];
  empty: string;
  actions: ItemActions;
}) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="pt-1 font-heading text-sm font-semibold">{title}</h3>
      {items.length ? (
        <ul className="flex flex-col gap-1">
          {items.map((item) => (
            <ItemRow key={item.id} item={item} actions={actions} />
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">{empty}</p>
      )}
    </section>
  );
}

function BriefSectionsView({
  sections,
  actions,
}: {
  sections: BriefSections;
  actions: ItemActions;
}) {
  const [showDeferred, setShowDeferred] = useState(false);
  const undefer = async (id: string) =>
    actions.onNote((await actions.onUndefer(id)) === 'saved' ? '' : FAILED_NOTE.undefer);
  return (
    <div className="brief-sections flex flex-col gap-2 text-sm leading-relaxed">
      <ItemSection
        title={`Needs you (${sections.needs.length})`}
        items={sections.needs}
        empty="Nothing waiting on you"
        actions={actions}
      />
      {sections.worth.length > 0 && (
        <ItemSection
          title={`Worth a look (${sections.worth.length})`}
          items={sections.worth}
          empty=""
          actions={actions}
        />
      )}
      <ItemSection
        title={`In flight (${sections.inflight.length + sections.more})`}
        items={sections.inflight}
        empty="Nothing in flight"
        actions={actions}
      />
      {sections.more > 0 && <p className="text-muted-foreground">+{sections.more} more</p>}
      <button
        type="button"
        aria-expanded={showDeferred}
        onClick={() => setShowDeferred(!showDeferred)}
        className="flex items-center gap-1 self-start rounded text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <ChevronDown
          className={cn('size-3.5 transition-transform', !showDeferred && '-rotate-90')}
        />
        {sections.deferred.length} deferred
      </button>
      {showDeferred && (
        <ul className="flex flex-col gap-1">
          {sections.deferred.map((item) => (
            <li key={item.id} className="flex items-start gap-2 text-muted-foreground">
              <span className="client-chip shrink-0 rounded-full border border-border px-2 py-0.5 text-xs">
                {item.client}
              </span>
              <span className="min-w-0 flex-1">{item.text}</span>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-xs"
                aria-label={`Undefer ${item.text}`}
                onClick={() => void undefer(item.id)}
              >
                Undefer
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function BriefCard({ push, onRunNow, onSetProvider, onDefer, onUndefer, onOpenUrl }: Props) {
  const [open, setOpen] = useState(true);
  const [note, setNote] = useState('');
  const brief = push?.brief ?? null;
  const stamp = brief?.generatedAt;
  // A new brief answers any earlier Run now / provider note (e.g. "isn't installed" from before the install)
  const [noteFor, setNoteFor] = useState(stamp);
  if (stamp !== noteFor) {
    setNoteFor(stamp);
    setNote('');
  }
  const missing = push?.state === 'missing';
  const failing = brief?.sources.filter((source) => source.status !== 'ok') ?? [];
  const generated = brief
    ? `${push?.state === 'fresh' ? '' : `${brief.date} `}${brief.generatedAt ? timeOf(brief.generatedAt) : ''}`.trim()
    : '';

  const runNow = async () => setNote(RUN_NOTE[await onRunNow()]);
  const changeProvider = async (value: string) => {
    if (isProvider(value)) setNote(PROVIDER_NOTE[await onSetProvider(value)]);
  };

  return (
    <Card
      size="sm"
      data-state={push?.state ?? 'stale'}
      className={cn('brief-card', missing && 'bg-destructive/10 ring-destructive/50')}
    >
      <CardHeader className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <ChevronDown
            className={cn('size-4 shrink-0 transition-transform', !open && '-rotate-90')}
          />
          <Newspaper className="size-4 shrink-0 text-primary" />
          <span className="shrink-0 whitespace-nowrap font-heading font-semibold">
            Morning brief
          </span>
          <span className="truncate text-xs text-muted-foreground tabular-nums">
            {[generated, brief?.provider].filter(Boolean).join(' · ')}
          </span>
        </button>
        {/* Own row, so warnings never squeeze the title or the controls */}
        {failing.length > 0 && (
          <div className="order-last flex w-full flex-wrap gap-1.5 pl-12">
            {failing.map((source) => (
              <Tooltip key={source.name}>
                <TooltipTrigger asChild>
                  <span
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: focus opens the reason tooltip
                    tabIndex={0}
                    className="source-chip inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-xs text-amber-300"
                  >
                    {source.name}
                  </span>
                </TooltipTrigger>
                <TooltipContent>{source.reason}</TooltipContent>
              </Tooltip>
            ))}
          </div>
        )}
        <select
          aria-label="Brief provider"
          value={push?.provider ?? 'none'}
          onChange={(event) => void changeProvider(event.target.value)}
          className="h-7 rounded-lg border border-input bg-card/60 px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {PROVIDERS.map((provider) => (
            <option key={provider} value={provider}>
              {PROVIDER_LABEL[provider]}
            </option>
          ))}
        </select>
        <Button size="sm" variant="secondary" className="h-7" onClick={() => void runNow()}>
          <Play className="size-3.5" />
          Run now
        </Button>
      </CardHeader>
      {(open || missing || note) && (
        <CardContent className="flex flex-col gap-2">
          {missing && (
            <p role="alert" className="flex items-center gap-2 font-medium text-destructive">
              <TriangleAlert className="size-4" />
              {MISSING_TEXT}
            </p>
          )}
          {note && <p className="text-xs text-muted-foreground">{note}</p>}
          {open && brief && (
            <div className="max-h-72 overflow-y-auto pr-1">
              {brief.sections ? (
                <BriefSectionsView
                  sections={brief.sections}
                  actions={{ onDefer, onUndefer, onOpenUrl, onNote: setNote }}
                />
              ) : (
                <BriefBody body={brief.body} />
              )}
            </div>
          )}
        </CardContent>
      )}
    </Card>
  );
}
