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
  kind: 'branch' | 'continue';
  /** Joins two shown nodes across hidden closed ones; drawn dashed. */
  bridged?: boolean;
}

export interface TreeGraph {
  nodes: TreeNode[];
  edges: TreeEdge[];
}

const MAX_DEPTH = 25;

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
  const parentEdge = new Map(graph.edges.map((edge) => [edge.target, edge]));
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
  return { nodes: graph.nodes.filter((node) => shown.has(node.id)), edges };
};
