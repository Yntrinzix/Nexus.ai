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
