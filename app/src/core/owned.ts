/**
 * Nexus-owned tmux sessions. Under tmux an agent's ancestors are the tmux server and launchd, so
 * ownership is decided from main's own `list-panes` mapping, not from process or tty ancestry.
 * Everything here is pure.
 */

export interface OwnedPane {
  panePid: number;
  paneTty: string;
}

export interface OwnedCandidate {
  pid?: number;
  tty: string;
  nexusSession?: string;
}

export type ActionTarget =
  | { kind: 'owned'; session: string }
  | { kind: 'terminal-tab'; tty: string };

export const OWNED_NAME_PATTERN = /^nx-[0-9a-f]{8}$/;
const PANE_TTY_PATTERN = /^\/dev\/ttys\d{1,4}$/;
const MAX_ANCESTORS = 64;

export const isOwnedName = (value: unknown): value is string =>
  typeof value === 'string' && OWNED_NAME_PATTERN.test(value);

/** Parses `tmux list-panes -a -F '#{session_name} #{pane_pid} #{pane_tty}'`; bad lines are dropped. */
export const parsePanes = (input: string): Map<string, OwnedPane> => {
  const panes = new Map<string, OwnedPane>();
  for (const line of input.split('\n')) {
    const [name, pid, tty] = line.trim().split(/\s+/);
    if (!isOwnedName(name) || !/^\d{1,10}$/.test(pid ?? '') || !PANE_TTY_PATTERN.test(tty ?? ''))
      continue;
    const panePid = Number(pid);
    if (panePid > 1 && tty) panes.set(name, { panePid, paneTty: tty });
  }
  return panes;
};

const isDescendant = (pid: number, ancestor: number, ppids: ReadonlyMap<number, number>) => {
  const seen = new Set<number>();
  for (let cur: number | undefined = pid; cur !== undefined; cur = ppids.get(cur)) {
    if (cur === ancestor) return true;
    if (cur <= 1 || seen.has(cur) || seen.size >= MAX_ANCESTORS) return false;
    seen.add(cur);
  }
  return false;
};

/** The owning session name, or undefined. The mapping wins; the hook env only fills the gap before it exists. */
export const classifyOwned = (
  record: OwnedCandidate,
  panes: ReadonlyMap<string, OwnedPane>,
  ppids: ReadonlyMap<number, number>,
): string | undefined => {
  for (const [name, { panePid, paneTty }] of panes) {
    if (record.pid !== undefined && isDescendant(record.pid, panePid, ppids)) return name;
    if (record.tty !== '' && record.tty === paneTty) return name;
  }
  return isOwnedName(record.nexusSession) ? record.nexusSession : undefined;
};

/** Owned records never resolve to a Terminal tab, even when only the hook env marks them. */
export const routeTarget = (record: OwnedCandidate, owned: string | undefined): ActionTarget => {
  const session = owned ?? (isOwnedName(record.nexusSession) ? record.nexusSession : undefined);
  return session ? { kind: 'owned', session } : { kind: 'terminal-tab', tty: record.tty };
};
