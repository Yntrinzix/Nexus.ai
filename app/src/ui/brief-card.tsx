import { ChevronDown, Newspaper, Play, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { type BriefPush, isProvider, MISSING_TEXT, PROVIDERS, type Provider } from '../core/brief';
import type { RunBriefReply, SetProviderReply } from '../shared/ipc';
import { Button } from './components/ui/button';
import { Card, CardContent, CardHeader } from './components/ui/card';
import { Tooltip, TooltipContent, TooltipTrigger } from './components/ui/tooltip';
import { cn } from './lib/utils';

interface Props {
  push: BriefPush | null;
  onRunNow: () => Promise<RunBriefReply>;
  onSetProvider: (provider: Provider) => Promise<SetProviderReply>;
}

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

export function BriefCard({ push, onRunNow, onSetProvider }: Props) {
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
          <span className="font-heading font-semibold">Morning brief</span>
          <span className="truncate text-xs text-muted-foreground tabular-nums">
            {[generated, brief?.provider].filter(Boolean).join(' · ')}
          </span>
        </button>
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
              <BriefBody body={brief.body} />
            </div>
          )}
        </CardContent>
      )}
    </Card>
  );
}
