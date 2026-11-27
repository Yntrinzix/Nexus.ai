import { createTerminalApp, type TerminalAppDeps } from './terminal-app';

export { isTerminalTty as isTty } from './terminal-app';

export type Permission = 'unknown' | 'granted' | 'denied';

/** `superseded`: a newer pending focus replaced this one before it ran. */
export type FocusResult = 'ok' | 'not-found' | 'denied' | 'busy' | 'error' | 'superseded';

export interface TerminalAdapter {
  readonly permission: Permission;
  /** User action. Never answered `busy`: pre-empts background calls, waits for user calls. */
  focus(tty: string): Promise<FocusResult>;
  /** Background check. `null` when not granted, not frontmost or on error; `busy` if anything runs. */
  selectedTty(): Promise<string | null | 'busy'>;
}

export const createAdapter = (name: string, deps?: Partial<TerminalAppDeps>): TerminalAdapter => {
  if (name === 'terminal-app') return createTerminalApp(deps);
  throw new Error(`Unknown terminal adapter: ${name}`);
};
