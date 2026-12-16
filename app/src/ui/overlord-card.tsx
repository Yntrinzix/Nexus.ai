import { Crown, Play } from 'lucide-react';
import { useState } from 'react';
import type { RowView } from '../core/board';
import type { OverlordReply } from '../shared/ipc';
import { FILTERS, rowModel } from '../view';
import { Button } from './components/ui/button';
import { Card, CardHeader } from './components/ui/card';
import { TONE } from './lib/tones';
import { cn } from './lib/utils';

interface Props {
  /** The live Overlord session, or null when none is running. */
  row: RowView | null;
  onFocus: (id: string) => void;
  onActivate: () => Promise<OverlordReply>;
}

const ACTIVATE_NOTE: Record<OverlordReply, string> = {
  focused: '',
  opened: 'Overlord started',
  pending: 'Overlord is still starting',
  denied: 'Nexus isn’t allowed to control Terminal',
  error: 'Couldn’t start Overlord',
  busy: 'Overlord is already starting',
};

const NO_FOCUS: ReadonlySet<string> = new Set();

/** Pinned under the brief: the one Overlord session, never in the grid (AC70). */
export function OverlordCard({ row, onFocus, onActivate }: Props) {
  const [note, setNote] = useState('');
  const model = row ? rowModel(row, NO_FOCUS) : null;
  const label = model ? (FILTERS.find(({ bucket }) => bucket === model.bucket)?.label ?? '') : '';

  const activate = async () => setNote(ACTIVATE_NOTE[await onActivate()]);

  return (
    <Card size="sm" className="overlord-card" data-state={model?.bucket ?? 'none'}>
      <CardHeader className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={!model?.canFocus}
          onClick={() => model && onFocus(model.id)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default"
        >
          <Crown className="size-4 shrink-0 text-primary" />
          <span className="shrink-0 font-heading font-semibold">Overlord</span>
          {model ? (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className={cn('inline-flex size-2 rounded-full', TONE[model.tone].dot)} />
              {label}
              {model.inState && <span className="tabular-nums">{model.inState}</span>}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">Not running</span>
          )}
        </button>
        <Button size="sm" variant="secondary" className="h-7" onClick={() => void activate()}>
          <Play className="size-3.5" />
          Activate Overlord
        </Button>
        {note && <p className="w-full pl-6 text-xs text-muted-foreground">{note}</p>}
      </CardHeader>
    </Card>
  );
}
