import type { EffectiveState, RowView } from './core/board';
import type { BoardPush, FocusReply } from './shared/ipc';

// DOM-free view logic, kept apart from renderer.ts so it can be tested without a window.

export const STATE_ICON: Record<EffectiveState, string> = {
  'needs-you': '🔴',
  error: '⚠️',
  done: '🟢',
  thinking: '🟡',
  idle: '⚪',
  stale: '💤',
};

export const EMPTY_TEXT = 'No agent sessions yet';
export const NOT_FOUND_TEXT = 'Tab not found';
export const GONE_TEXT = 'process gone';
export const FIRST_RUN_TEXT = 'Allow notifications: System Settings → Notifications → Nexus';
export const DENIED_TEXT = 'Nexus can’t switch terminal tabs: Automation permission was denied.';

export interface RowModel {
  id: string;
  icon: string;
  repo: string;
  title: string;
  waitingFor: string;
  age: string;
  state: EffectiveState;
  gone: boolean;
  notFound: boolean;
}

export const rowModel = (row: RowView, notFoundIds: ReadonlySet<string>): RowModel => ({
  id: row.id,
  icon: STATE_ICON[row.state],
  repo: row.repo,
  title: row.label,
  waitingFor: row.waitingFor,
  age: row.gone ? `${row.age} · ${GONE_TEXT}` : row.age,
  state: row.state,
  gone: row.gone,
  notFound: notFoundIds.has(row.id),
});

export type Banner = 'denied' | 'first-run' | null;

/** Denied outranks the first-run hint: it blocks the app's main action. */
export const bannerFor = (
  push: Pick<BoardPush, 'permission' | 'settings'>,
  focusDenied: boolean,
): Banner => {
  if (focusDenied || push.permission === 'denied') return 'denied';
  return push.settings.firstRun ? 'first-run' : null;
};

export type FocusOutcome = 'not-found' | 'denied' | 'none';

/** busy/superseded/ok/error/invalid are ignored quietly. */
export const focusOutcome = (reply: FocusReply): FocusOutcome =>
  reply === 'not-found' || reply === 'denied' ? reply : 'none';
