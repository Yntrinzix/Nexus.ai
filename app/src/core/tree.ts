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
}

export interface TreeEdge {
  id: string;
  /** Parent. */
  source: string;
  /** Child. */
  target: string;
  kind: 'branch' | 'continue';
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

export const buildTree = (ledger: Ledger, rows: readonly RowView[]): TreeGraph => {
  const live = new Map(rows.filter((row) => !row.gone).map((row) => [row.id, row]));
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

  const include = new Set<string>();
  for (const id of live.keys()) {
    include.add(id);
    const ancestors = ledger[id] ? chainOf(ledger, id) : [];
    const direct = linkOf(id)?.parentId;
    if (direct && !ancestors.includes(direct))
      ancestors.unshift(direct, ...chainOf(ledger, direct));
    for (const ancestor of ancestors.slice(0, MAX_DEPTH)) include.add(ancestor);
    // Descendants, breadth first; its own visited set, so cycles end and order doesn't matter.
    const seen = new Set([id]);
    let frontier = [id];
    for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth++) {
      frontier = frontier.flatMap((parent) =>
        (children.get(parent) ?? []).filter((child) => {
          if (seen.has(child)) return false;
          seen.add(child);
          include.add(child);
          return true;
        }),
      );
    }
  }

  const nodes: TreeNode[] = [...include].map((id) => {
    const row = live.get(id);
    return {
      id,
      label: row?.label || labelOf(ledger, id),
      agent: row?.agent || ledger[id]?.agent || '',
      live: row !== undefined,
    };
  });
  const edges: TreeEdge[] = [];
  for (const id of include) {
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
