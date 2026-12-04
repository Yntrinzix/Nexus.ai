/** Pure, so the sandboxed preload bundle (via shared/ipc) stays free of Node. */
/** A session Archangel kept, so he can reopen it after its card is long gone. */
export interface SavedSession {
  id: string;
  title: string;
  agent: string;
  cwd: string;
  repo: string;
  /** Built by main from the session's record: `cd <cwd> && <agent> --resume <id>`. */
  command: string;
  savedAt: string;
}

export const MAX_SAVED = 500;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown) => (typeof value === 'string' ? value : '');

const parseEntry = (value: unknown): SavedSession | null => {
  if (!isObject(value)) return null;
  const entry = {
    id: text(value.id),
    title: text(value.title),
    agent: text(value.agent),
    cwd: text(value.cwd),
    repo: text(value.repo),
    command: text(value.command),
    savedAt: text(value.savedAt),
  };
  return entry.id && entry.command ? entry : null;
};

/** Bad entries are dropped, the rest survive; anything unreadable is an empty list. */
export const parseSaved = (raw: string): SavedSession[] => {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  return data.flatMap((value) => {
    const entry = parseEntry(value);
    if (!entry || seen.has(entry.id)) return [];
    seen.add(entry.id);
    return [entry];
  });
};

/** Newest first. Saving a session again replaces its entry and moves it to the top. */
export const upsertSaved = (list: readonly SavedSession[], entry: SavedSession) =>
  [entry, ...list.filter((saved) => saved.id !== entry.id)].slice(0, MAX_SAVED);

export const removeSaved = (list: readonly SavedSession[], id: string) =>
  list.filter((saved) => saved.id !== id);
