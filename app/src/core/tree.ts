import type { RowView } from './board';
import { chainOf, type Ledger, labelOf } from './lineage';

/**
 * The Tree tab: every live session, plus its closed ancestors and closed descendants, joined by
 * branch and handover edges. Closed siblings and cousins stay out so dead sessions don't pile up.
 */

export interface TreeNode {
  id: string;
  label: string;
  agent: string;
  /** Live: open on the board now. Closed: only in the ledger, resumable from the node. */
  live: boolean;
  /** Live sessions only: the repo it works in, for grouping. */
  repo?: string;
  /** The pinned Overlord session, tagged on its card. */
  overlord?: boolean;
  /** Closed nodes only: the live sessions whose family pulled this one in. */
  owners?: string[];
}

export interface TreeEdge {
  id: string;
  /** Parent. */
  source: string;
  /** Child. */
  target: string;
  /** `link`: two sessions Archangel linked; drawn between them, never used for layout. */
  kind: 'branch' | 'continue' | 'link';
  /** Joins two shown nodes across hidden closed ones; drawn dashed. */
  bridged?: boolean;
}

export interface TreeGraph {
  nodes: TreeNode[];
  edges: TreeEdge[];
}

const MAX_DEPTH = 25;

/** links.json: `{ session: [linked sessions] }`, written symmetric by the family hook. */
export type Links = Readonly<Record<string, readonly string[]>>;

export const parseLinks = (text: string): Links => {
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>)
      .filter((pair): pair is [string, unknown[]] => Array.isArray(pair[1]))
      .map(([id, others]) => [id, others.filter((x): x is string => typeof x === 'string')]),
  );
};

export const isLink = (edge: TreeEdge) => edge.kind === 'link';

/** The Tree tab shows one relationship at a time: family lines, or links between sessions. */
export type TreeMode = 'branches' | 'linked';

/**
 * The graph one mode draws: every node either way, with only that mode's lines, so the layout is
 * shaped by family in Branches and by links in Linked.
 */
export const viewOf = (graph: TreeGraph, mode: TreeMode): TreeGraph => ({
  nodes: graph.nodes,
  edges: graph.edges.filter((edge) => isLink(edge) === (mode === 'linked')),
});

/**
 * Sessions joined by links, directly or through each other: each set gets one hub on the Linked
 * view. Sets come in node order, members too, so the layout stays put between pushes.
 */
export const linkGroups = (graph: TreeGraph): string[][] => {
  const near = new Map<string, string[]>();
  for (const edge of graph.edges.filter(isLink)) {
    near.set(edge.source, [...(near.get(edge.source) ?? []), edge.target]);
    near.set(edge.target, [...(near.get(edge.target) ?? []), edge.source]);
  }
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const { id } of graph.nodes) {
    if (seen.has(id) || !near.has(id)) continue;
    const members = new Set([id]);
    seen.add(id);
    for (let frontier = [id]; frontier.length > 0; )
      frontier = frontier.flatMap((at) =>
        (near.get(at) ?? []).filter((next) => {
          if (seen.has(next)) return false;
          seen.add(next);
          members.add(next);
          return true;
        }),
      );
    groups.push(graph.nodes.map((node) => node.id).filter((node) => members.has(node)));
  }
  return groups;
};

interface Link {
  parentId: string;
  kind: 'branch' | 'continue';
}

/**
 * `overlord` is the pinned Overlord row. It already has its own card on the board, so it joins
 * the tree only when it has a parent or children, and is drawn when another session reaches it.
 */
export const buildTree = (
  ledger: Ledger,
  rows: readonly RowView[],
  overlord: RowView | null = null,
  links: Links = {},
): TreeGraph => {
  const pinned = overlord && !overlord.gone ? overlord : null;
  const live = new Map(
    [...rows, ...(pinned ? [pinned] : [])].filter((row) => !row.gone).map((row) => [row.id, row]),
  );
  // A live row knows its parent before the ledger write lands; the ledger wins once it has one.
  const linkOf = (id: string): Link | undefined => {
    const entry = ledger[id];
    if (entry?.parentId && entry.parentId !== id)
      return { parentId: entry.parentId, kind: entry.kind === 'branch' ? 'branch' : 'continue' };
    const parent = live.get(id)?.parent;
    return parent && parent.id !== id ? { parentId: parent.id, kind: parent.kind } : undefined;
  };

  const ids = new Set([...live.keys(), ...Object.keys(ledger)]);
  const children = new Map<string, string[]>();
  for (const id of ids) {
    const link = linkOf(id);
    if (!link) continue;
    children.set(link.parentId, [...(children.get(link.parentId) ?? []), id]);
  }

  const roots = [...live.keys()].filter(
    (id) => id !== pinned?.id || linkOf(id) !== undefined || children.has(id),
  );
  const include = new Set<string>();
  const owners = new Map<string, Set<string>>();
  const own = (node: string, owner: string) => {
    include.add(node);
    if (!live.has(node)) owners.set(node, (owners.get(node) ?? new Set()).add(owner));
  };
  for (const id of roots) {
    include.add(id);
    const ancestors = ledger[id] ? chainOf(ledger, id) : [];
    const direct = linkOf(id)?.parentId;
    if (direct && !ancestors.includes(direct))
      ancestors.unshift(direct, ...chainOf(ledger, direct));
    for (const ancestor of ancestors.slice(0, MAX_DEPTH)) own(ancestor, id);
    // Descendants, breadth first; its own visited set, so cycles end and order doesn't matter.
    const seen = new Set([id]);
    let frontier = [id];
    for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth++) {
      frontier = frontier.flatMap((parent) =>
        (children.get(parent) ?? []).filter((child) => {
          if (seen.has(child)) return false;
          seen.add(child);
          own(child, id);
          return true;
        }),
      );
    }
  }

  // Oldest first by when Nexus first saw each session, so the layout never reshuffles when the
  // board's status sort does; a new session lands after the existing ones.
  const since = (id: string) => ledger[id]?.since ?? ledger[id]?.seen ?? Number.MAX_SAFE_INTEGER;
  const ordered = [...include].sort((a, b) => since(a) - since(b) || a.localeCompare(b));
  const nodes: TreeNode[] = ordered.map((id) => {
    const row = live.get(id);
    return {
      id,
      label: row?.label || labelOf(ledger, id),
      agent: row?.agent || ledger[id]?.agent || '',
      live: row !== undefined,
      ...(row && workOf(row) ? { repo: workOf(row) } : {}),
      ...(id === pinned?.id ? { overlord: true } : {}),
      ...(row ? {} : { owners: [...(owners.get(id) ?? [])].sort() }),
    };
  });
  const edges: TreeEdge[] = [];
  for (const id of ordered) {
    const link = linkOf(id);
    if (link && include.has(link.parentId))
      edges.push({
        id: `${link.parentId}>${id}`,
        source: link.parentId,
        target: id,
        kind: link.kind,
      });
  }
  // One edge per linked pair, only when both ends are already on the tree.
  const pairs = new Set<string>();
  for (const [a, others] of Object.entries(links))
    for (const b of others) {
      if (a === b || !include.has(a) || !include.has(b)) continue;
      const [source, target] = a < b ? [a, b] : [b, a];
      const id = `${source}~${target}`;
      if (pairs.has(id)) continue;
      pairs.add(id);
      edges.push({ id, source, target, kind: 'link' });
    }
  return { nodes, edges };
};

/** Closed relatives each live card would show, keyed by the live session. */
export const inactiveCounts = (graph: TreeGraph) => {
  const counts = new Map<string, number>();
  for (const node of graph.nodes)
    for (const owner of node.owners ?? []) counts.set(owner, (counts.get(owner) ?? 0) + 1);
  return counts;
};

/**
 * Drops closed nodes whose every owner has hidden its inactive family. A child whose parent
 * went is joined to its nearest shown ancestor with a bridged edge, so related cards stay linked.
 */
export const hideInactive = (graph: TreeGraph, hidden: ReadonlySet<string>): TreeGraph => {
  if (hidden.size === 0) return graph;
  const shown = new Set(
    graph.nodes
      .filter((node) => node.live || (node.owners ?? []).some((owner) => !hidden.has(owner)))
      .map((node) => node.id),
  );
  const parentEdge = new Map(
    graph.edges.filter((edge) => !isLink(edge)).map((edge) => [edge.target, edge]),
  );
  const edges: TreeEdge[] = [];
  for (const id of shown) {
    const direct = parentEdge.get(id);
    if (!direct) continue;
    let up: TreeEdge | undefined = direct;
    let hops = 0;
    while (up && !shown.has(up.source) && hops < MAX_DEPTH) {
      up = parentEdge.get(up.source);
      hops++;
    }
    if (!up || !shown.has(up.source)) continue;
    edges.push(
      hops === 0
        ? direct
        : {
            id: `${up.source}>${id}`,
            source: up.source,
            target: id,
            kind: direct.kind,
            bridged: true,
          },
    );
  }
  for (const edge of graph.edges)
    if (isLink(edge) && shown.has(edge.source) && shown.has(edge.target)) edges.push(edge);
  return { nodes: graph.nodes.filter((node) => shown.has(node.id)), edges };
};

/**
 * The group each node is drawn in: a live session's work (ticket, project or repo), and a closed one takes its neighbour's.
 * Anything left over, or a session with no repo, is in the '' group.
 */
const TICKET = /\b(MCS(?:BAU)?\d*-\d+)\b/i;
const PROJECTS = ['nexus', 'qriousgpt', 'zespri', 'sigma', 'cortex'];

/**
 * What a session is working on: its ticket id, else a known project named in its branch, title or
 * repo, else its repo unless that is just a hub folder (a dot folder), else nothing.
 */
export const workOf = (row: {
  ticket?: string;
  branch?: string;
  label?: string;
  repo?: string;
}): string => {
  const text = [row.ticket, row.branch, row.label, row.repo].filter(Boolean).join(' ');
  const ticket = TICKET.exec(text);
  if (ticket) return (ticket[1] as string).toUpperCase();
  const lower = text.toLowerCase();
  const project = PROJECTS.find((name) => lower.includes(name));
  if (project) return project;
  return row.repo && !row.repo.startsWith('.') ? row.repo : '';
};

export const groupOf = (graph: TreeGraph): Map<string, string> => {
  const groups = new Map<string, string>();
  for (const node of graph.nodes) if (node.live) groups.set(node.id, node.repo ?? '');
  const near = new Map<string, string[]>();
  for (const { source, target } of graph.edges) {
    near.set(source, [...(near.get(source) ?? []), target]);
    near.set(target, [...(near.get(target) ?? []), source]);
  }
  let frontier = [...groups.keys()];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const id of frontier)
      for (const other of near.get(id) ?? [])
        if (!groups.has(other)) {
          groups.set(other, groups.get(id) as string);
          next.push(other);
        }
    frontier = next;
  }
  for (const node of graph.nodes) if (!groups.has(node.id)) groups.set(node.id, '');
  return groups;
};
