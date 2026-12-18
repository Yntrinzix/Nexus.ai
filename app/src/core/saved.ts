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
  /** Kept at the top of the list. */
  pinned?: boolean;
  /** Short labels Archangel gave it, searchable. */
  tags?: string[];
}

export const MAX_TAGS = 8;
export const TAG_MAX = 24;

/** One line, no control characters, at most TAG_MAX characters; '' when nothing is left. */
export const cleanTag = (raw: string) =>
  [...raw]
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TAG_MAX)
    .trim();

export const MAX_SAVED = 500;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown) => (typeof value === 'string' ? value : '');

const parseEntry = (value: unknown): SavedSession | null => {
  if (!isObject(value)) return null;
  const tags = Array.isArray(value.tags)
    ? [
        ...new Map(
          value.tags
            .map((tag) => cleanTag(text(tag)))
            .filter(Boolean)
            .map((tag) => [tag.toLowerCase(), tag] as const),
        ).values(),
      ].slice(0, MAX_TAGS)
    : [];
  const entry = {
    id: text(value.id),
    title: text(value.title),
    agent: text(value.agent),
    cwd: text(value.cwd),
    repo: text(value.repo),
    command: text(value.command),
    savedAt: text(value.savedAt),
    ...(value.pinned === true ? { pinned: true } : {}),
    ...(tags.length ? { tags } : {}),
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

/** Newest first. Saving a session again replaces its entry and moves it to the top, keeping its pin and tags. */
export const upsertSaved = (list: readonly SavedSession[], entry: SavedSession) => {
  const old = list.find((saved) => saved.id === entry.id);
  const kept: SavedSession = {
    ...entry,
    ...(old?.pinned ? { pinned: true } : {}),
    ...(old?.tags?.length ? { tags: old.tags } : {}),
  };
  return [kept, ...list.filter((saved) => saved.id !== entry.id)].slice(0, MAX_SAVED);
};

/** Pinned first; each group keeps its order. */
export const sortSaved = (list: readonly SavedSession[]) => [
  ...list.filter((saved) => saved.pinned),
  ...list.filter((saved) => !saved.pinned),
];

const edit = (
  list: readonly SavedSession[],
  id: string,
  change: (s: SavedSession) => SavedSession,
) => list.map((saved) => (saved.id === id ? change(saved) : saved));

export const setPinned = (list: readonly SavedSession[], id: string, pinned: boolean) =>
  edit(list, id, ({ pinned: _old, ...rest }) => (pinned ? { ...rest, pinned: true } : rest));

export const addTag = (list: readonly SavedSession[], id: string, raw: string) => {
  const tag = cleanTag(raw);
  return edit(list, id, (saved) => {
    const tags = saved.tags ?? [];
    if (!tag || tags.length >= MAX_TAGS || tags.some((t) => t.toLowerCase() === tag.toLowerCase()))
      return saved;
    return { ...saved, tags: [...tags, tag] };
  });
};

export const removeTag = (list: readonly SavedSession[], id: string, tag: string) =>
  edit(list, id, (saved) => ({
    ...saved,
    tags: (saved.tags ?? []).filter((t) => t.toLowerCase() !== tag.toLowerCase()),
  }));

export type SavedEdit =
  | { kind: 'pin'; pinned: boolean }
  | { kind: 'addTag'; tag: string }
  | { kind: 'removeTag'; tag: string };

/** The list after an edit from the window, or null when the entry or the edit isn't valid. */
export const applySavedEdit = (
  list: readonly SavedSession[],
  id: string,
  change: unknown,
): SavedSession[] | null => {
  if (!list.some((saved) => saved.id === id) || !isObject(change)) return null;
  if (change.kind === 'pin' && typeof change.pinned === 'boolean')
    return setPinned(list, id, change.pinned);
  if (change.kind === 'addTag' && typeof change.tag === 'string' && cleanTag(change.tag))
    return addTag(list, id, change.tag);
  if (change.kind === 'removeTag' && typeof change.tag === 'string')
    return removeTag(list, id, change.tag);
  return null;
};

export const removeSaved = (list: readonly SavedSession[], id: string) =>
  list.filter((saved) => saved.id !== id);
