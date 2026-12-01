export const TERMINALS = ['terminal-app'] as const;
export type TerminalKind = (typeof TERMINALS)[number];

export interface Config {
  home: string;
  sessionsDir: string;
  /** Where `brief/run.py` writes `Briefs/` (AC15). */
  aiHome: string;
  terminal: TerminalKind;
  staleMs: number;
  reap: boolean;
  warnings: string[];
}

export interface ConfigEnv {
  NEXUS_HOME?: string | undefined;
  NEXUS_AI_HOME?: string | undefined;
  NEXUS_TERMINAL?: string | undefined;
  NEXUS_STALE_MIN?: string | undefined;
  NEXUS_REAP?: string | undefined;
  HOME?: string | undefined;
}

const DEFAULT_STALE_MIN = 30;
const MINUTE_MS = 60_000;
const REAP_OFF_VALUES = new Set(['0', 'false', 'off', 'no']);

const isTerminal = (value: string): value is TerminalKind =>
  TERMINALS.some((terminal) => terminal === value);

const parseStaleMinutes = (raw: string | undefined) => {
  const minutes = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(minutes) && minutes > 0
    ? minutes
    : DEFAULT_STALE_MIN;
};

const trimTrailingSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, '') : path);

/** Reads the four NEXUS_* env vars once at startup (AC35). Pure: the caller logs `warnings`. */
export const loadConfig = (env: ConfigEnv): Config => {
  const home = trimTrailingSlash(env.NEXUS_HOME?.trim() || `${env.HOME ?? ''}/.nexus`);
  const rawTerminal = env.NEXUS_TERMINAL?.trim() || 'terminal-app';
  const terminalKnown = isTerminal(rawTerminal);

  return {
    home,
    sessionsDir: `${home}/sessions`,
    aiHome: trimTrailingSlash(env.NEXUS_AI_HOME?.trim() || `${env.HOME ?? ''}/.ai`),
    terminal: terminalKnown ? rawTerminal : 'terminal-app',
    staleMs: parseStaleMinutes(env.NEXUS_STALE_MIN) * MINUTE_MS,
    // On by default since probe P1 passed; only an explicit off value turns reaping off.
    reap: !REAP_OFF_VALUES.has((env.NEXUS_REAP ?? '').trim().toLowerCase()),
    warnings: terminalKnown
      ? []
      : [`Unknown NEXUS_TERMINAL "${rawTerminal}", falling back to terminal-app`],
  };
};
