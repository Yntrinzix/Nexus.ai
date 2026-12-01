/** Pure parsing of the brief files that `brief/run.py` writes; never throws on bad input (AC19). */

export const PROVIDERS = ['none', 'cortex', 'copilot'] as const;
export type Provider = (typeof PROVIDERS)[number];

export type SourceStatus = 'ok' | 'warn' | 'fail';

export interface BriefSource {
  name: string;
  status: SourceStatus;
  reason: string;
}

export interface BriefView {
  /** The brief's own date (its file name), YYYY-MM-DD. */
  date: string;
  /** Epoch ms: facts.generated_at, else the file's mtime. */
  generatedAt: number;
  /** Provider that summarised it, "Facts only" for none, '' when the footer is missing. */
  provider: string;
  sources: BriefSource[];
  /** Markdown without the Sources line and footer. */
  body: string;
  /** `<date>.brief.json` with deferred.json applied; null for older briefs, which show `body`. */
  sections: BriefSections | null;
}

/** `missing`: a weekday at/after 08:45 with no brief for today (AC16). */
export type BriefState = 'fresh' | 'stale' | 'missing';

export interface BriefPush {
  brief: BriefView | null;
  state: BriefState;
  /** The configured provider, null when config.json is missing or unreadable. */
  provider: Provider | null;
}

export const MISSING_TEXT = "Brief didn't run";

const BRIEF_NAME = /^(\d{4}-\d{2}-\d{2})\.md$/;
const DUE_MINUTES = 8 * 60 + 45;
const SOURCES_PREFIX = 'Sources: ';
const SOURCE_PART = /^(.+?) (✓|⚠|✗)(?: (.*))?$/;
const STATUS_OF: Record<string, SourceStatus> = { '✓': 'ok', '⚠': 'warn', '✗': 'fail' };

export const isProvider = (value: unknown): value is Provider =>
  PROVIDERS.some((provider) => provider === value);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJson = (raw: string | null): unknown => {
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
};

const pad = (value: number) => String(value).padStart(2, '0');

export const localDate = (now: Date) =>
  `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

/** Today's brief if there is one, else the latest earlier one; future-dated files are ignored. */
export const latestBriefDate = (names: readonly string[], today: string): string | null =>
  names
    .flatMap((name) => BRIEF_NAME.exec(name)?.[1] ?? [])
    .filter((date) => date <= today)
    .sort()
    .at(-1) ?? null;

const factsSources = (value: unknown): BriefSource[] | null =>
  Array.isArray(value)
    ? value.flatMap((source) => {
        if (!isObject(source) || typeof source.name !== 'string') return [];
        const reason = typeof source.reason === 'string' ? source.reason : '';
        const status: SourceStatus = source.ok !== true ? 'fail' : reason ? 'warn' : 'ok';
        return [
          { name: source.name, status, reason: status === 'fail' ? reason || 'failed' : reason },
        ];
      })
    : null;

const lineSources = (line: string | undefined): BriefSource[] =>
  (line?.slice(SOURCES_PREFIX.length).split(' · ') ?? []).flatMap((part) => {
    const match = SOURCE_PART.exec(part.trim());
    if (!match?.[1] || !match[2]) return [];
    const status = STATUS_OF[match[2]] ?? 'fail';
    return [{ name: match[1], status, reason: match[3] ?? (status === 'fail' ? 'failed' : '') }];
  });

const footerProvider = (line: string | undefined) => {
  if (line?.startsWith('_Facts only')) return 'Facts only';
  return /^_Summarised by (.+?)_/.exec(line ?? '')?.[1] ?? '';
};

export const parseBrief = (input: {
  date: string;
  md: string;
  facts: string | null;
  mtime: number;
  sections?: BriefSections | null;
}): BriefView => {
  const lines = input.md.split('\n');
  const footerAt = lines.findLastIndex((line) => line.trim() !== '');
  const footer = lines[footerAt];
  const hasFooter = footer !== undefined && footer.startsWith('_') && footerProvider(footer) !== '';
  // The summariser writes the real one after the body, so a 'Sources:' line inside AI text never wins
  const sourcesLine = lines.findLast((line) => line.startsWith(SOURCES_PREFIX));
  const facts = parseJson(input.facts);
  const stamp =
    isObject(facts) && typeof facts.generated_at === 'string'
      ? Date.parse(facts.generated_at)
      : NaN;
  const body = lines
    .filter((line, index) => line !== sourcesLine && !(hasFooter && index === footerAt))
    .join('\n')
    .trim();
  return {
    date: input.date,
    generatedAt: Number.isFinite(stamp) ? stamp : input.mtime,
    provider: hasFooter ? footerProvider(footer) : '',
    sources: (isObject(facts) ? factsSources(facts.sources) : null) ?? lineSources(sourcesLine),
    body,
    sections: input.sections ?? null,
  };
};

/** Red only on a weekday at/after 08:45 local with no brief for today (AC16). */
export const briefState = (now: Date, latest: BriefView | null): BriefState => {
  if (latest?.date === localDate(now)) return 'fresh';
  const weekday = now.getDay() !== 0 && now.getDay() !== 6;
  return weekday && now.getHours() * 60 + now.getMinutes() >= DUE_MINUTES ? 'missing' : 'stale';
};

export const providerOf = (raw: string | null): Provider | null => {
  const config = parseJson(raw);
  return isObject(config) && isProvider(config.provider) ? config.provider : null;
};

/** config.json text with `provider` set and every other key kept (AC18); null when the existing file is malformed. */
export const withProvider = (raw: string | null, provider: Provider): string | null => {
  const config = raw === null ? {} : parseJson(raw);
  if (!isObject(config)) return null; // rewriting would silently drop repo_clients and ticket_sources
  return `${JSON.stringify({ ...config, provider }, null, 2)}\n`;
};

/** One line of `<date>.brief.json`, as brief/view.py writes it (AC60). */
export interface BriefItem {
  id: string;
  sig: string;
  client: string;
  ticket: string;
  text: string;
  url: string;
  age: number;
  /** Where the run put it; an Undefer restores it there (brief.json `section`). */
  section: 'needs' | 'inflight' | 'worth';
}

export interface BriefSections {
  needs: BriefItem[];
  inflight: BriefItem[];
  /** Mismatches that need judgement (AC66). */
  worth: BriefItem[];
  /** In-flight lines past the 5 shown (AC54). */
  more: number;
  deferred: BriefItem[];
}

export const DEFER_MODES = ['change', 'week', 'forever'] as const;
export type DeferMode = (typeof DEFER_MODES)[number];

const DEFER_ID = /^(pr|ticket|repo|worth):./s;
const DEFER_ID_MAX = 200;
const SIG = /^[0-9a-f]{6,40}$/;
const OPENABLE_URLS = [
  /^https:\/\/github\.com\/[^\s]+$/,
  /^https:\/\/[a-z0-9-]+\.atlassian\.net\/browse\/[A-Z][A-Z0-9]+-\d+$/,
];
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;
const WEEK_DAYS = 7;

/** Shape only: ids come from repo folder names (spaces, unicode) and are only ever JSON keys, never paths. */
export const isDeferId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length <= DEFER_ID_MAX &&
  DEFER_ID.test(value) &&
  ![...value].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });

export const isDeferMode = (value: unknown): value is DeferMode =>
  DEFER_MODES.some((mode) => mode === value);

export const isSig = (value: unknown): value is string =>
  typeof value === 'string' && SIG.test(value);

/** Only GitHub and Jira browse links reach the browser (AC64). */
export const isOpenableUrl = (value: unknown): value is string =>
  typeof value === 'string' && OPENABLE_URLS.some((pattern) => pattern.test(value));

const text = (value: unknown) => (typeof value === 'string' ? value : '');

const SECTIONS = ['needs', 'inflight', 'worth'] as const;

const itemsOf = (value: unknown): BriefItem[] =>
  Array.isArray(value)
    ? value.flatMap((entry) =>
        isObject(entry) && typeof entry.id === 'string' && typeof entry.text === 'string'
          ? [
              {
                id: entry.id,
                sig: text(entry.sig),
                client: text(entry.client),
                ticket: text(entry.ticket),
                text: entry.text,
                url: text(entry.url),
                age: typeof entry.age === 'number' && Number.isFinite(entry.age) ? entry.age : 0,
                section: SECTIONS.find((name) => name === entry.section) ?? ('needs' as const),
              },
            ]
          : [],
      )
    : [];

/** The sections of `<date>.brief.json`; null when it's missing or not an object (older briefs). */
export const parseSections = (raw: string | null): BriefSections | null => {
  const brief = parseJson(raw);
  if (!isObject(brief)) return null;
  return {
    needs: itemsOf(brief.needs),
    inflight: itemsOf(brief.inflight),
    worth: itemsOf(brief.worth),
    more: typeof brief.more === 'number' && brief.more > 0 ? Math.floor(brief.more) : 0,
    deferred: itemsOf(brief.deferred),
  };
};

/** A real calendar date in an until string, as Python's date.fromisoformat(until[:10]) accepts it. */
const untilDate = (value: unknown): string | null => {
  const match = typeof value === 'string' ? ISO_DATE.exec(value) : null;
  if (!match) return null;
  const [, year, month, day] = match.map(Number);
  const date = new Date(year ?? 0, (month ?? 0) - 1, day ?? 0);
  return date.getMonth() + 1 === month && date.getDate() === day ? localDate(date) : null;
};

/** Mirrors brief/view.py is_deferred: anything malformed hides nothing (AC61). */
export const isDeferred = (item: BriefItem, entry: unknown, now: Date): boolean => {
  if (!isObject(entry) || !isDeferMode(entry.mode)) return false;
  if (entry.mode === 'forever') return true;
  if (entry.mode === 'week') {
    const until = untilDate(entry.until);
    return until !== null && until > localDate(now);
  }
  return entry.sig === item.sig;
};

const deferredMap = (raw: string | null) => {
  const map = parseJson(raw);
  return isObject(map) ? map : {};
};

const byAge = (items: BriefItem[]) => [...items].sort((a, b) => b.age - a.age);

/**
 * Re-applies deferred.json live, so a Defer or Undefer shows without a rerun (AC63). A run-time deferred item that
 * is no longer hidden goes back to the section the run put it in, in the same oldest-first order.
 */
export const applyDeferrals = (
  sections: BriefSections,
  rawDeferred: string | null,
  now: Date,
): BriefSections => {
  const map = deferredMap(rawDeferred);
  const hidden = (item: BriefItem) =>
    isDeferred(item, Object.hasOwn(map, item.id) ? map[item.id] : undefined, now);
  const restored = sections.deferred.filter((item) => !hidden(item));
  const back = (name: BriefItem['section']) => restored.filter((item) => item.section === name);
  return {
    needs: byAge([...sections.needs.filter((item) => !hidden(item)), ...back('needs')]),
    inflight: byAge([...sections.inflight.filter((item) => !hidden(item)), ...back('inflight')]),
    worth: byAge([...sections.worth.filter((item) => !hidden(item)), ...back('worth')]),
    more: sections.more,
    deferred: [
      ...sections.needs.filter(hidden),
      ...sections.inflight.filter(hidden),
      ...sections.worth.filter(hidden),
      ...sections.deferred.filter(hidden),
    ],
  };
};

const plusDays = (now: Date, days: number) =>
  localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));

const deferralEntry = (mode: DeferMode, sig: string, now: Date) => {
  if (mode === 'change') return { mode, sig };
  if (mode === 'week') return { mode, until: plusDays(now, WEEK_DAYS) };
  return { mode };
};

const existingMap = (raw: string | null) => (raw === null ? {} : parseJson(raw));

const toJson = (map: Record<string, unknown>) => `${JSON.stringify(map, null, 1)}\n`;

/** deferred.json text with `id` deferred; null when the existing file is malformed, so it's never overwritten. */
export const withDeferral = (
  raw: string | null,
  id: string,
  mode: DeferMode,
  sig: string,
  now: Date,
): string | null => {
  const map = existingMap(raw);
  return isObject(map) ? toJson({ ...map, [id]: deferralEntry(mode, sig, now) }) : null;
};

/** deferred.json text without `id`; an unknown id leaves it as it was. Null when malformed. */
export const withoutDeferral = (raw: string | null, id: string): string | null => {
  const map = existingMap(raw);
  if (!isObject(map)) return null;
  return toJson(Object.fromEntries(Object.entries(map).filter(([key]) => key !== id)));
};
