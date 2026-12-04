/**
 * The documents behind a session, grouped for the card's Documents popup. Pure; the reads live in
 * `../docs.ts`. A path appears once, in the first group that lists it.
 */

export type DocKind =
  | 'wrote'
  | 'read'
  | 'ticket'
  | 'named'
  | 'mentions'
  | 'handover'
  | 'linked'
  | 'repo';

export interface DocItem {
  path: string;
  kind: DocKind;
  /** When this session wrote or read it, if known. */
  at?: number;
}

export interface DocGroup {
  title: string;
  items: DocItem[];
}

export interface DocSources {
  touched: readonly { path: string; kind: 'wrote' | 'read'; at: number }[];
  ticket: readonly string[];
  /** `~/.ai` docs whose file name contains one of the session's ticket ids. */
  named?: readonly string[];
  /** `~/.ai` docs whose text mentions one of them. */
  mentions?: readonly string[];
  handover: readonly string[];
  /** Docs written by sessions Archangel linked to this one, one group each. */
  linked?: readonly { title: string; docs: readonly { path: string; at: number }[] }[];
  repo: readonly string[];
}

const GROUPS: { kind: DocKind; title: string }[] = [
  { kind: 'wrote', title: 'Written by this session' },
  { kind: 'read', title: 'Read by this session' },
  { kind: 'ticket', title: 'Ticket documents' },
  { kind: 'handover', title: 'Handover for this branch' },
  { kind: 'named', title: 'Named after the ticket' },
  { kind: 'mentions', title: 'Mentioning the ticket' },
  { kind: 'repo', title: 'Changed in the repo (uncommitted)' },
];

export const groupDocs = (sources: DocSources): DocGroup[] => {
  const seen = new Set<string>();
  const take = (items: DocItem[]) =>
    items.filter(
      (item) => item.path.endsWith('.md') && !seen.has(item.path) && seen.add(item.path),
    );
  const byKind: Record<DocKind, DocItem[]> = {
    wrote: take(sources.touched.filter((d) => d.kind === 'wrote').map((d) => ({ ...d }))),
    read: take(sources.touched.filter((d) => d.kind === 'read').map((d) => ({ ...d }))),
    ticket: take(sources.ticket.map((path) => ({ path, kind: 'ticket' as const }))),
    handover: take(sources.handover.map((path) => ({ path, kind: 'handover' as const }))),
    named: take((sources.named ?? []).map((path) => ({ path, kind: 'named' as const }))),
    mentions: take((sources.mentions ?? []).map((path) => ({ path, kind: 'mentions' as const }))),
    linked: [],
    repo: take(sources.repo.map((path) => ({ path, kind: 'repo' as const }))),
  };
  const linked = (sources.linked ?? []).flatMap(({ title, docs }) => {
    const items = take(docs.map((d) => ({ path: d.path, kind: 'linked' as const, at: d.at })));
    return items.length ? [{ title: `From linked: ${title}`, items }] : [];
  });
  return GROUPS.flatMap(({ kind, title }) => [
    ...(byKind[kind].length ? [{ title, items: byKind[kind] }] : []),
    ...(kind === 'mentions' ? linked : []),
  ]);
};

/** `docs: [~/.ai/docs/x.md, …]` from a progress.md frontmatter, with `~` expanded. */
export const progressDocs = (text: string, home: string): string[] => {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const list = /^docs:[ \t]*\[(.*)\][ \t]*$/m.exec(front)?.[1] ?? '';
  return list
    .split(',')
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter((item) => item.endsWith('.md'))
    .map((item) => (item.startsWith('~/') ? `${home}/${item.slice(2)}` : item))
    .filter((item) => item.startsWith('/') && !item.split('/').includes('..'));
};

/** Uncommitted `.md` files from `git status --porcelain` (deleted ones can't be opened). */
export const changedDocs = (porcelain: string, top: string): string[] =>
  porcelain.split('\n').flatMap((line) => {
    const status = line.slice(0, 2);
    const rest = line.slice(3).trim();
    const path = rest.includes(' -> ') ? (rest.split(' -> ')[1] ?? '') : rest;
    const clean = path.replace(/^"|"$/g, '');
    return clean.endsWith('.md') && !status.includes('D') && !clean.split('/').includes('..')
      ? [`${top}/${clean}`]
      : [];
  });

/** Handover file name for a repo and branch, exactly as harness/hooks/handover.py builds it. */
export const handoverName = (repo: string, branch: string) =>
  `${repo}--${branch.replace(/[^\w.-]/g, '_')}.md`;

export interface DocLink {
  path: string;
  name: string;
  /** Folder with the home directory shown as `~`. */
  folder: string;
  /** "wrote 4m ago" / "read 1h ago" for this session's own docs, else ''. */
  note: string;
}

export interface DocLinkGroup {
  title: string;
  links: DocLink[];
}

const ago = (ms: number) => {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
};

export const docLinks = (groups: readonly DocGroup[], home: string, now: number): DocLinkGroup[] =>
  groups.map(({ title, items }) => ({
    title,
    links: items.map(({ path, kind, at }) => {
      const slash = path.lastIndexOf('/');
      const folder = path.slice(0, slash);
      return {
        path,
        name: path.slice(slash + 1),
        folder:
          folder === home
            ? '~'
            : folder.startsWith(`${home}/`)
              ? `~${folder.slice(home.length)}`
              : folder,
        note:
          at !== undefined && (kind === 'wrote' || kind === 'read' || kind === 'linked')
            ? `${kind === 'linked' ? 'wrote' : kind} ${ago(now - at)}`
            : '',
      };
    }),
  }));

const TICKET_IN_TEXT = /\b([A-Za-z][A-Za-z0-9]*-\d+)\b/g;

/**
 * Ticket ids a session is about: its recorded ticket, plus any in its branch or title (your own
 * title counts, so renaming a card "MCS27-18" links it). Upper-cased, de-duplicated, at most 3.
 */
export const ticketIds = (sources: readonly string[]) =>
  [
    ...new Set(
      sources.flatMap((text) =>
        [...text.matchAll(TICKET_IN_TEXT)].map((m) => (m[1] ?? '').toUpperCase()),
      ),
    ),
  ]
    .filter((id) => /^[A-Z][A-Z0-9]*-\d+$/.test(id) && !/^(UTF|ISO|SHA|ES|NODE|TS)-\d+$/.test(id))
    .slice(0, 3);
