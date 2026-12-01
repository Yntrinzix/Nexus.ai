import {
  BellRing,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CirclePause,
  Loader,
  type LucideIcon,
  MoonStar,
} from 'lucide-react';
import type { Tone } from '../../view';

export interface ToneStyle {
  icon: LucideIcon;
  dot: string;
  badge: string;
  /** Tailwind text colour for icons tinted by this tone. */
  text: string;
  ring: string;
  pulse: boolean;
  spin: boolean;
}

export const TONE: Record<Tone, ToneStyle> = {
  waiting: {
    icon: BellRing,
    dot: 'bg-amber-400',
    badge: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
    text: 'text-amber-300',
    ring: 'ring-1 ring-amber-500/50 shadow-[0_0_24px_-8px] shadow-amber-500/40',
    pulse: true,
    spin: false,
  },
  done: {
    icon: CircleCheck,
    dot: 'bg-emerald-400',
    badge: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    text: 'text-emerald-300',
    ring: 'ring-1 ring-emerald-500/30',
    pulse: false,
    spin: false,
  },
  error: {
    icon: CircleAlert,
    dot: 'bg-destructive',
    badge: 'border-destructive/40 bg-destructive/15 text-destructive',
    text: 'text-destructive',
    ring: 'ring-1 ring-destructive/40',
    pulse: false,
    spin: false,
  },
  thinking: {
    icon: Loader,
    dot: 'bg-violet-400',
    badge: 'border-violet-500/40 bg-violet-500/15 text-violet-300',
    text: 'text-violet-300',
    ring: '',
    pulse: true,
    spin: true,
  },
  idle: {
    icon: CirclePause,
    dot: 'bg-sky-400',
    badge: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
    text: 'text-sky-300',
    ring: '',
    pulse: false,
    spin: false,
  },
  unknown: {
    icon: CircleDashed,
    dot: 'bg-muted-foreground',
    badge: 'border-border bg-muted text-foreground/80',
    text: 'text-muted-foreground',
    ring: '',
    pulse: false,
    spin: false,
  },
  closed: {
    icon: MoonStar,
    dot: 'bg-muted-foreground/50',
    badge: 'border-border bg-muted text-muted-foreground',
    text: 'text-muted-foreground',
    ring: '',
    pulse: false,
    spin: false,
  },
};
