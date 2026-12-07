import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { DismissKey } from './core/board';
import { STATES } from './core/record';
import { cleanTitle, isSessionId } from './shared/ipc';

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Settings {
  keepOnTop: boolean;
  notifyDetails: boolean;
  bounds?: Bounds;
  dismissed: Record<string, DismissKey>;
  /** Archangel's own card titles by session id; they win over whatever the agent wrote. */
  titles: Record<string, string>;
  /** Branches open in their own git worktree (bin/nexus-worktree); off opens them in the parent's folder. */
  worktreeForks: boolean;
}

export interface LoadedSettings {
  settings: Settings;
  /** No settings file existed (first launch). A corrupt file is not a first run. */
  firstRun: boolean;
}

export const defaultSettings = (): Settings => ({
  keepOnTop: false,
  notifyDetails: false,
  dismissed: {},
  titles: {},
  worktreeForks: true,
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const parseBounds = (value: unknown): Bounds | undefined => {
  if (!isObject(value)) return undefined;
  const { x, y, width, height } = value;
  return isFiniteNumber(x) &&
    isFiniteNumber(y) &&
    isFiniteNumber(width) &&
    isFiniteNumber(height) &&
    width > 0 &&
    height > 0
    ? { x, y, width, height }
    : undefined;
};

const parseDismissKey = (value: unknown): DismissKey | undefined => {
  if (!isObject(value)) return undefined;
  const { state, needsYouSince } = value;
  const knownState = STATES.find((known) => known === state);
  if (knownState === undefined) return undefined;
  if (needsYouSince !== null && !isFiniteNumber(needsYouSince)) return undefined;
  return { state: knownState, needsYouSince };
};

const parseDismissed = (value: unknown): Record<string, DismissKey> =>
  isObject(value)
    ? Object.fromEntries(
        Object.entries(value).flatMap(([id, raw]) => {
          const key = isSessionId(id) ? parseDismissKey(raw) : undefined;
          return key ? [[id, key]] : [];
        }),
      )
    : {};

const parseTitles = (value: unknown): Record<string, string> =>
  isObject(value)
    ? Object.fromEntries(
        Object.entries(value).flatMap(([id, raw]) => {
          const title = isSessionId(id) ? cleanTitle(raw) : null;
          return title ? [[id, title]] : [];
        }),
      )
    : {};

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Field-by-field validation: a bad field falls back to its default, the rest survive (AC17). */
export const parseSettings = (text: string): Settings => {
  const data = safeJson(text);
  if (!isObject(data)) return defaultSettings();
  const bounds = parseBounds(data.bounds);
  return {
    keepOnTop: data.keepOnTop === true,
    notifyDetails: data.notifyDetails === true,
    ...(bounds ? { bounds } : {}),
    dismissed: parseDismissed(data.dismissed),
    titles: parseTitles(data.titles),
    worktreeForks: data.worktreeForks !== false,
  };
};

const errorCode = (error: unknown) =>
  error instanceof Error && 'code' in error ? error.code : undefined;

export const readSettings = (file: string): LoadedSettings => {
  try {
    return { settings: parseSettings(readFileSync(file, 'utf8')), firstRun: false };
  } catch (error) {
    return { settings: defaultSettings(), firstRun: errorCode(error) === 'ENOENT' };
  }
};

/** tmp + rename in the same directory, so a crash never leaves half a file (AC17). */
export const writeSettings = (file: string, settings: Settings): void => {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
};

const MIN_VISIBLE_PX = 50;

const overlap = (a: Bounds, b: Bounds) => {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width >= MIN_VISIBLE_PX && height >= MIN_VISIBLE_PX;
};

/** Saved bounds only if a usable part is on some display's work area, else undefined → centred (AC18). */
export const visibleBounds = (
  bounds: Bounds | undefined,
  workAreas: readonly Bounds[],
): Bounds | undefined =>
  bounds && workAreas.some((area) => overlap(bounds, area)) ? bounds : undefined;
