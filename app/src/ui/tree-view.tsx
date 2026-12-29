import { graphlib, layout } from '@dagrejs/dagre';
import {
  Background,
  BaseEdge,
  ConnectionMode,
  type Edge,
  type EdgeProps,
  Handle,
  MiniMap,
  type Node,
  type NodeChangeset,
  type NodeProps,
  Position,
  ReactFlow,
  type ReactFlowInstance,
} from '@xyflow/react';
import { RotateCcw } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { flowClass, type Talking } from '../core/talking';
import {
  groupOf,
  hideInactive,
  inactiveCounts,
  linkGroups,
  type TreeGraph,
  type TreeMode,
  type TreeNode,
  viewOf,
} from '../core/tree';
import { AGENT_NAME, type RowModel } from '../view';
import { Button } from './components/ui/button';
import { SessionCard, type SessionCardProps } from './session-card';

export const TREE_EMPTY_TEXT = 'No sessions to draw yet';
const MODE_KEY = 'nexus.tree.mode';

const GROUP_KEY = 'nexus.tree.group';
const savedGrouped = () => globalThis.localStorage?.getItem(GROUP_KEY) !== 'off';
const savedMode = (): TreeMode =>
  globalThis.localStorage?.getItem(MODE_KEY) === 'linked' ? 'linked' : 'branches';

const CARD_W = 340;
/** Until React Flow measures a node, dagre lays it out at this size. */
const GUESS = { live: { width: CARD_W, height: 260 }, closed: { width: 232, height: 76 } };
/** Violet branch, amber handover, green link (the "done" green): same hues as the board's tones. */
export const EDGE_COLOUR = { branch: '#a78bfa', continue: '#f59e0b', link: '#34d399' } as const;
const DASH = '6 5';
const TALK_COLOUR = '#38bdf8';
const FIT = { padding: 0.12, maxZoom: 1 };
const REFIT_MS = 1500;

export type CardHandlers = Omit<SessionCardProps, 'model' | 'inactive' | 'pending'>;

interface NodeData extends Record<string, unknown> {
  node: TreeNode;
  model: RowModel | undefined;
  handlers: CardHandlers;
  inactive: SessionCardProps['inactive'];
  onOpen: (id: string) => void;
  /** Linked view: the card offers a dot to drag a new link from. */
  linking: boolean;
  /** Linked view: the centre of this card's hub, set by the layout. */
  hub?: { x: number; y: number };
}

type FlowNode = Node<NodeData>;

const sizeOf = (node: FlowNode) =>
  node.measured?.width && node.measured.height
    ? { width: node.measured.width, height: node.measured.height }
    : GUESS[node.data.node.live ? 'live' : 'closed'];

const GAP = 32;

/** Dagre positions at each node's measured size: family trees top-down, side by side. */
const layoutBranches = (nodes: readonly FlowNode[], graph: TreeGraph): FlowNode[] => {
  const g = new graphlib.Graph();
  g.setGraph({ rankdir: 'TB', nodesep: GAP, ranksep: 64, marginx: 16, marginy: 16 });
  g.setDefaultEdgeLabel(() => ({}));
  // A copy: dagre writes x/y onto the label, and unmeasured nodes share one GUESS size.
  for (const node of nodes) g.setNode(node.id, { ...sizeOf(node) });
  for (const edge of graph.edges) g.setEdge(edge.source, edge.target);
  layout(g);
  return nodes.map((node) => {
    const { x, y } = g.node(node.id);
    const { width, height } = sizeOf(node);
    return { ...node, position: { x: x - width / 2, y: y - height / 2 } };
  });
};

const GROUP_PAD = 16;
const GROUP_HEADER = 36;

const bandsOf = (nodes: readonly FlowNode[], groups: ReadonlyMap<string, string>) => {
  const bands = new Map<string, FlowNode[]>();
  for (const node of nodes) {
    const key = groups.get(node.id) ?? '';
    bands.set(key, [...(bands.get(key) ?? []), node]);
  }
  return bands;
};

/** Each group laid out on its own and set side by side, leaving room for its box and label. */
const layoutGrouped = (
  nodes: readonly FlowNode[],
  graph: TreeGraph,
  bands: ReadonlyMap<string, FlowNode[]>,
  groups: ReadonlyMap<string, string>,
): FlowNode[] => {
  const placed = new Map<string, FlowNode>();
  let left = GROUP_PAD;
  for (const [key, members] of bands) {
    const edges = graph.edges.filter(
      (edge) => groups.get(edge.source) === key && groups.get(edge.target) === key,
    );
    const laid = layoutBranches(members, { nodes: graph.nodes, edges });
    const minX = Math.min(...laid.map((n) => n.position.x));
    const minY = Math.min(...laid.map((n) => n.position.y));
    for (const node of laid)
      placed.set(node.id, {
        ...node,
        position: {
          x: node.position.x - minX + left,
          y: node.position.y - minY + GROUP_PAD + GROUP_HEADER,
        },
      });
    left += Math.max(...laid.map((n) => n.position.x - minX + sizeOf(n).width)) + GAP * 3;
  }
  return nodes.map((node) => placed.get(node.id) ?? node);
};

/** One labelled box round each group's cards; none unless two or more groups are on show. */
export const groupBoxes = (nodes: readonly FlowNode[], groups: ReadonlyMap<string, string>) => {
  const bands = bandsOf(nodes, groups);
  if (bands.size < 2) return [];
  return [...bands].map(([label, members]) => {
    const x = Math.min(...members.map((n) => n.position.x)) - GROUP_PAD;
    const y = Math.min(...members.map((n) => n.position.y)) - GROUP_PAD - GROUP_HEADER;
    const right = Math.max(...members.map((n) => n.position.x + sizeOf(n).width)) + GROUP_PAD;
    const bottom = Math.max(...members.map((n) => n.position.y + sizeOf(n).height)) + GROUP_PAD;
    return { label, x, y, width: right - x, height: bottom - y, count: members.length };
  });
};

/** Distance from a w×h card's centre to its edge, heading out at `angle`. */
export const borderDistance = (width: number, height: number, angle: number) => {
  const cos = Math.abs(Math.cos(angle));
  const sin = Math.abs(Math.sin(angle));
  return Math.min(
    cos > 1e-9 ? width / 2 / cos : Number.POSITIVE_INFINITY,
    sin > 1e-9 ? height / 2 / sin : Number.POSITIVE_INFINITY,
  );
};

const SPOKE = 72;

/**
 * One linked set around a hub at (0, 0): evenly spaced angles, and each card pushed out so the
 * spoke from the hub to its edge has the same length. The spoke grows until no two cards touch.
 */
const ring = (sizes: readonly { width: number; height: number }[]) => {
  const n = sizes.length;
  // Pairs sit level; larger sets start at the top, so they read symmetric left to right.
  const start = n === 2 ? Math.PI : -Math.PI / 2;
  const angles = sizes.map((_, i) => start + (2 * Math.PI * i) / n);
  const place = (spoke: number) =>
    sizes.map((size, i) => {
      const angle = angles[i] as number;
      const out = spoke + borderDistance(size.width, size.height, angle);
      return {
        x: out * Math.cos(angle) - size.width / 2,
        y: out * Math.sin(angle) - size.height / 2,
        ...size,
      };
    });
  const clear = (boxes: ReturnType<typeof place>) =>
    boxes.every((a, i) =>
      boxes.every(
        (b, j) =>
          j <= i ||
          a.x + a.width + GAP <= b.x ||
          b.x + b.width + GAP <= a.x ||
          a.y + a.height + GAP <= b.y ||
          b.y + b.height + GAP <= a.y,
      ),
    );
  let spoke = SPOKE;
  let boxes = place(spoke);
  while (!clear(boxes) && spoke < 4000) {
    spoke += 8;
    boxes = place(spoke);
  }
  return boxes;
};

/** Linked sets left to right, each a ring of equal spokes round its hub; unlinked cards below. */
const layoutLinked = (nodes: readonly FlowNode[], graph: TreeGraph): FlowNode[] => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const at = new Map<string, { x: number; y: number }>();
  const hubOf = new Map<string, { x: number; y: number }>();
  let left = 16;
  let bottom = 16;
  for (const linked of linkGroups(graph)) {
    // A card can trail the graph by one push; lay out only the ones that exist yet.
    const group = linked.filter((id) => byId.has(id));
    if (group.length === 0) continue;
    const sizes = group.map((id) => sizeOf(byId.get(id) as FlowNode));
    const boxes =
      group.length === 1
        ? [{ x: 0, y: 0, ...(sizes[0] as { width: number; height: number }) }]
        : ring(sizes);
    const dx = left - Math.min(...boxes.map((box) => box.x));
    const dy = 16 - Math.min(...boxes.map((box) => box.y));
    group.forEach((id, i) => {
      const box = boxes[i] as { x: number; y: number };
      at.set(id, { x: Math.round(box.x + dx), y: Math.round(box.y + dy) });
      if (group.length > 1) hubOf.set(id, { x: Math.round(dx), y: Math.round(dy) });
    });
    left = Math.max(...boxes.map((box) => box.x + box.width)) + dx + GAP * 3;
    bottom = Math.max(bottom, Math.max(...boxes.map((box) => box.y + box.height)) + dy + GAP * 2);
  }
  const loose = nodes.filter((node) => !at.has(node.id));
  const cols = Math.max(3, Math.round(Math.sqrt(loose.length)));
  let rowTop = bottom;
  for (let start = 0; start < loose.length; start += cols) {
    const row = loose.slice(start, start + cols);
    let x = 16;
    for (const node of row) {
      at.set(node.id, { x, y: rowTop });
      x += sizeOf(node).width + GAP;
    }
    rowTop += Math.max(...row.map((node) => sizeOf(node).height)) + GAP;
  }
  return nodes.map((node) => {
    const hub = hubOf.get(node.id);
    const { hub: _old, ...data } = node.data;
    return {
      ...node,
      position: at.get(node.id) ?? { x: 16, y: 16 },
      data: hub ? { ...data, hub } : data,
    } as FlowNode;
  });
};

export const layoutTree = (
  nodes: readonly FlowNode[],
  graph: TreeGraph,
  mode: TreeMode = 'branches',
  groups?: ReadonlyMap<string, string>,
): FlowNode[] => {
  if (mode === 'linked') return layoutLinked(nodes, graph);
  const bands = groups ? bandsOf(nodes, groups) : undefined;
  return groups && bands && bands.size > 1
    ? layoutGrouped(nodes, graph, bands, groups)
    : layoutBranches(nodes, graph);
};

/** The hub of each linked set with two or more cards on show, where the layout put it. */
export const hubsOf = (nodes: readonly FlowNode[], groups: readonly string[][]) => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return groups.flatMap((group, i) => {
    const members = group.map((id) => byId.get(id)).filter((node) => node !== undefined);
    const hub = members[0]?.data.hub;
    // One card on its own has nothing to join; a hub would sit on top of it.
    if (members.length < 2 || !hub) return [];
    return [{ id: `hub:${i}`, members: group, ...hub }];
  });
};

/** Where a spoke from the hub meets a card's edge, on the line to the card's centre. */
export const spokeEnd = (
  hub: { x: number; y: number },
  card: { x: number; y: number; width: number; height: number },
) => {
  const cx = card.x + card.width / 2;
  const cy = card.y + card.height / 2;
  const angle = Math.atan2(cy - hub.y, cx - hub.x);
  const out = Math.hypot(cx - hub.x, cy - hub.y) - borderDistance(card.width, card.height, angle);
  return { x: hub.x + out * Math.cos(angle), y: hub.y + out * Math.sin(angle) };
};

/** A straight spoke drawn from its own endpoints, so it aims at the card's centre, not a handle. */
function SpokeEdge({
  id,
  data,
  style,
}: EdgeProps<Edge<{ from: { x: number; y: number }; to: { x: number; y: number } }>>) {
  if (!data) return null;
  return (
    <BaseEdge
      id={id}
      path={`M ${data.from.x},${data.from.y} L ${data.to.x},${data.to.y}`}
      style={style}
    />
  );
}

const edgeTypes = { spoke: SpokeEdge };

/** A line dragged from one card onto another asks to link them; hubs, itself and strangers don't count. */
export const connectedPair = (
  connection: { source: string; target: string },
  cards: ReadonlySet<string>,
): [string, string] | null =>
  connection.source !== connection.target &&
  cards.has(connection.source) &&
  cards.has(connection.target)
    ? [connection.source, connection.target]
    : null;

/** The cards whose spoke lines were deleted; talk and family lines are not links. */
export const spokeOwners = (deleted: readonly { id: string; source: string }[]) =>
  deleted.filter((edge) => edge.id.includes('~hub:')).map((edge) => edge.source);

/**
 * The card handle facing a point dx, dy away from the card's centre. Upward lines use `hub-top`,
 * a source handle: `top` only takes family lines coming in, and React Flow drops edges from it.
 */
export const handleToward = (dx: number, dy: number) =>
  Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : dy < 0 ? 'hub-top' : 'bottom';

const HUB = 14;

/**
 * Branches view: a family line between two talking sessions moves; talking sessions with no line
 * between them get a temporary one, drawn only while they talk.
 */
export const withTalking = (
  edges: readonly Edge[],
  talking: readonly Talking[],
  nodes: ReadonlyMap<string, unknown>,
  style: Record<string, string | number>,
): Edge[] => {
  const out = [...edges];
  for (const t of talking) {
    if (!nodes.has(t.from) || !nodes.has(t.to)) continue;
    const i = out.findIndex(
      (e) =>
        (e.source === t.from && e.target === t.to) || (e.source === t.to && e.target === t.from),
    );
    const found = out[i];
    if (found) {
      out[i] = { ...found, style, className: flowClass(found.source, t.from), zIndex: 10 };
    } else {
      out.push({
        id: `talk:${t.from}~${t.to}`,
        source: t.from,
        sourceHandle: 'bottom',
        target: t.to,
        type: 'smoothstep',
        style,
        className: 'talk-fwd',
        zIndex: 10,
      });
    }
  }
  return out;
};

function HubNode() {
  return (
    <div
      className="rounded-full border-2 bg-card"
      style={{ width: HUB, height: HUB, borderColor: EDGE_COLOUR.link }}
      title="Linked sessions"
    >
      <Handle
        id="hub"
        type="target"
        position={Position.Top}
        className="!top-1/2 !left-1/2 !opacity-0"
        isConnectable={false}
      />
    </div>
  );
}

function ClosedNode({ node, onOpen }: { node: TreeNode; onOpen: (id: string) => void }) {
  const agent = AGENT_NAME[node.agent] ?? (node.agent || 'Agent');
  return (
    <div
      className="flex h-[76px] w-[232px] flex-col justify-between rounded-lg border border-dashed border-border/60 bg-muted/30 px-3 py-2 text-left text-sm text-muted-foreground opacity-70"
      title="Closed session"
    >
      <span className="truncate font-medium">{node.label}</span>
      <div className="flex items-center gap-2 text-xs">
        <span className="truncate">{agent} · closed</span>
        <Button
          size="sm"
          variant="secondary"
          className="nodrag ml-auto h-6 gap-1 px-2 text-xs"
          onClick={(event) => {
            event.stopPropagation();
            onOpen(node.id);
          }}
        >
          <RotateCcw className="size-3" />
          Resume
        </Button>
      </div>
    </div>
  );
}

function SessionNode({ data }: NodeProps<FlowNode>) {
  const { node, model, handlers, inactive, onOpen, linking } = data;
  return (
    <div data-node={node.id} data-live={node.live} className="cursor-default">
      <Handle
        id="top"
        type="target"
        position={Position.Top}
        className="!opacity-0"
        isConnectable={false}
      />
      {/* Hub lines leave the side facing the hub, so they never cross a card's face. */}
      {(
        [
          ['left', Position.Left],
          ['right', Position.Right],
          ['hub-top', Position.Top],
        ] as const
      ).map(([id, position]) => (
        <Handle
          key={id}
          id={id}
          type="source"
          position={position}
          className="!opacity-0"
          isConnectable={false}
        />
      ))}
      {model ? (
        // One-line titles keep tree cards compact; the full title is on hover.
        <div
          className="nodrag relative [&_.title]:line-clamp-1 [&_.title]:min-h-0 [&_.title]:break-all"
          style={{ width: CARD_W }}
        >
          {node.overlord && (
            <span className="overlord-tag absolute -top-2.5 left-3 z-10 rounded-full border border-sky-500/40 bg-card px-2 text-[10px] font-medium text-sky-300">
              Overlord
            </span>
          )}
          <SessionCard model={model} {...handlers} inactive={inactive} />
        </div>
      ) : (
        <ClosedNode node={node} onOpen={onOpen} />
      )}
      <Handle
        id="bottom"
        type="source"
        position={Position.Bottom}
        className="!opacity-0"
        isConnectable={false}
      />
      {linking && (
        <Handle
          id="connect"
          type="source"
          position={Position.Right}
          className="link-dot"
          title="Drag onto another card to link them"
        />
      )}
    </div>
  );
}

/** A steady hue per label, so each group keeps its colour from run to run. */
export const hueOf = (label: string) => {
  let hash = 0;
  for (const char of label) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return label ? hash : 215;
};

function GroupNode({ data }: NodeProps<Node<{ label: string; count: number }>>) {
  const hue = hueOf(data.label);
  const tone = (alpha: number, light = 62) => `hsl(${hue} 70% ${light}% / ${alpha})`;
  return (
    <div
      className="group-box pointer-events-none h-full w-full rounded-3xl"
      style={{
        background: `linear-gradient(180deg, ${tone(0.1)} 0%, ${tone(0.03)} 60%, ${tone(0.015)} 100%)`,
        border: `1px solid ${tone(0.22)}`,
        boxShadow: `inset 0 1px 0 ${tone(0.18, 80)}, 0 0 40px -12px ${tone(0.25)}`,
      }}
    >
      <span
        className="absolute top-3 left-4 flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold tracking-wide"
        style={{ background: tone(0.14), color: tone(1, 78), border: `1px solid ${tone(0.25)}` }}
      >
        <span
          className="size-2 rounded-full"
          style={{ background: tone(1), boxShadow: `0 0 8px ${tone(0.8)}` }}
        />
        {data.label}
        <span style={{ color: tone(0.7, 78) }}>{data.count}</span>
      </span>
    </div>
  );
}

const nodeTypes = { session: SessionNode, hub: HubNode, group: GroupNode };

export function TreeView({
  graph,
  models,
  handlers,
  hidden,
  talking = [],
  onToggleInactive,
  onOpen,
  onLink,
  onUnlink,
}: {
  graph: TreeGraph;
  /** The same card models the Sessions tab draws, by session id. */
  models: ReadonlyMap<string, RowModel>;
  handlers: CardHandlers;
  /** Live sessions whose closed family is hidden. */
  hidden: ReadonlySet<string>;
  /** Pairs in a live thread: their line moves, from the last sender to the receiver. */
  talking?: readonly Talking[] | undefined;
  onToggleInactive: (id: string) => void;
  onOpen: (id: string) => void;
  /** Linked view: a line was dragged from the first card onto the second. */
  onLink: (a: string, b: string) => void;
  /** Linked view: this card's line was deleted, so all its links go. */
  onUnlink: (id: string) => void;
}) {
  const [mode, setMode] = useState<TreeMode>(savedMode);
  const shown = useMemo(() => viewOf(hideInactive(graph, hidden), mode), [graph, hidden, mode]);
  const counts = useMemo(() => inactiveCounts(graph), [graph]);
  const [grouped, setGrouped] = useState(savedGrouped);
  // Branches view only: boxes by ticket or project, so Zespri and QriousGPT work don't share one tangle.
  const groups = useMemo(
    () => (grouped && mode === 'branches' ? groupOf(shown) : undefined),
    [grouped, mode, shown],
  );
  // fitView runs before cards report their real size; refit as sizes land, but only just after
  // a view opens, so a later push never pulls the canvas away from where Archangel panned it.
  const flow = useRef<ReactFlowInstance<FlowNode> | null>(null);
  const openedAt = useRef(Date.now());
  const fitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refit = () => {
    if (Date.now() - openedAt.current > REFIT_MS) return;
    clearTimeout(fitTimer.current);
    fitTimer.current = setTimeout(() => void flow.current?.fitView(FIT), 50);
  };
  useEffect(() => () => clearTimeout(fitTimer.current), []);
  const pick = (next: TreeMode) => {
    openedAt.current = Date.now();
    setMode(next);
    globalThis.localStorage?.setItem(MODE_KEY, next);
  };
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  // App rebuilds its callbacks every render; nodes keep stable wrappers that call the latest ones.
  const latest = useRef({ handlers, onOpen, onToggleInactive });
  latest.current = { handlers, onOpen, onToggleInactive };
  const stable = useMemo(
    () => ({
      handlers: Object.fromEntries(
        Object.keys(latest.current.handlers).map((key) => [
          key,
          (...args: unknown[]) =>
            (latest.current.handlers[key as keyof CardHandlers] as (...a: unknown[]) => unknown)(
              ...args,
            ),
        ]),
      ) as unknown as CardHandlers,
      onOpen: (id: string) => latest.current.onOpen(id),
      onToggle: (id: string) => latest.current.onToggleInactive(id),
    }),
    [],
  );

  useEffect(() => {
    setNodes((previous) => {
      const measured = new Map(previous.map((node) => [node.id, node.measured]));
      const next: FlowNode[] = shown.nodes.map((node) => {
        const size = measured.get(node.id);
        return {
          id: node.id,
          type: 'session',
          position: { x: 0, y: 0 },
          ...(size ? { measured: size } : {}),
          data: {
            node,
            // A live node whose card isn't on the board (dismissed) still draws, as a closed one.
            model: node.live ? models.get(node.id) : undefined,
            handlers: stable.handlers,
            inactive: {
              hidden: hidden.has(node.id),
              count: counts.get(node.id) ?? 0,
              onToggle: stable.onToggle,
            },
            onOpen: stable.onOpen,
            linking: mode === 'linked',
          },
          draggable: false,
          connectable: mode === 'linked',
          selectable: false,
          deletable: false,
          // React Flow sets pointer-events: none on nodes that aren't draggable or selectable,
          // which would leave the card's buttons and popovers dead.
          style: { pointerEvents: 'all' },
        };
      });
      return layoutTree(next, shown, mode, groups);
    });
  }, [shown, models, hidden, counts, stable, mode, groups]);

  const onNodesChange = (changes: NodeChangeset<FlowNode>) =>
    setNodes((current) => {
      const next = changes.applyTo(current);
      if (!changes.toArray().some((change) => change.type === 'dimensions')) return next;
      refit();
      return layoutTree(next, shown, mode, groups);
    });

  const boxes = useMemo(() => (groups ? groupBoxes(nodes, groups) : []), [nodes, groups]);
  const boxNodes = useMemo(
    () =>
      boxes.map(
        (box): Node => ({
          id: `group:${box.label}`,
          type: 'group',
          position: { x: box.x, y: box.y },
          width: box.width,
          height: box.height,
          measured: { width: box.width, height: box.height },
          data: { label: box.label || 'Other', count: box.count },
          zIndex: -1,
          draggable: false,
          connectable: false,
          selectable: false,
          deletable: false,
        }),
      ),
    [boxes],
  );

  const hubs = useMemo(
    () => (mode === 'linked' ? hubsOf(nodes, linkGroups(shown)) : []),
    [mode, nodes, shown],
  );
  // Fixed size and a declared centre handle, so React Flow can draw hub lines without measuring
  // the dot first; memoised so the dot keeps its identity until the layout really moves.
  const hubNodes = useMemo(
    () =>
      hubs.map(
        (hub): Node => ({
          id: hub.id,
          type: 'hub',
          position: { x: hub.x - HUB / 2, y: hub.y - HUB / 2 },
          width: HUB,
          height: HUB,
          measured: { width: HUB, height: HUB },
          handles: [
            {
              id: 'hub',
              type: 'target',
              position: Position.Top,
              x: HUB / 2,
              y: HUB / 2,
              width: 1,
              height: 1,
            },
          ],
          data: {},
          draggable: false,
          connectable: false,
          selectable: false,
        }),
      ),
    [hubs],
  );

  if (graph.nodes.length === 0)
    return <p className="py-16 text-center text-sm text-muted-foreground">{TREE_EMPTY_TEXT}</p>;

  const style = (kind: keyof typeof EDGE_COLOUR, dashed: boolean) => ({
    stroke: EDGE_COLOUR[kind],
    strokeWidth: 2,
    ...(dashed ? { strokeDasharray: DASH } : {}),
  });
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const talkStyle = { stroke: TALK_COLOUR, strokeWidth: 2.5, strokeDasharray: DASH };
  const talkOf = new Map<string, 'sent' | 'got'>();
  for (const t of talking) {
    if (byId.has(t.from)) talkOf.set(t.from, 'sent');
    if (byId.has(t.to)) talkOf.set(t.to, 'got');
  }
  const baseEdges: Edge[] =
    mode === 'linked'
      ? hubs.flatMap((hub) =>
          hub.members.flatMap((id) => {
            const card = byId.get(id);
            if (!card) return [];
            const size = sizeOf(card);
            const box = { ...card.position, ...size };
            const side = handleToward(
              hub.x - (box.x + size.width / 2),
              hub.y - (box.y + size.height / 2),
            );
            return [
              {
                id: `${id}~${hub.id}`,
                source: id,
                sourceHandle: side,
                target: hub.id,
                targetHandle: 'hub',
                type: 'spoke',
                style: talkOf.has(id) ? talkStyle : style('link', true),
                // Spokes are drawn hub to card, so the sender's own runs back toward the hub.
                ...(talkOf.has(id)
                  ? { className: talkOf.get(id) === 'sent' ? 'talk-rev' : 'talk-fwd' }
                  : {}),
                data: {
                  kind: 'link',
                  bridged: false,
                  from: { x: hub.x, y: hub.y },
                  to: spokeEnd(hub, box),
                },
              },
            ];
          }),
        )
      : shown.edges.map((edge) => ({
          id: edge.id,
          source: edge.source,
          sourceHandle: 'bottom',
          target: edge.target,
          type: 'smoothstep',
          style: style(edge.kind, edge.bridged ?? false),
          data: { kind: edge.kind, bridged: edge.bridged ?? false },
        }));
  const edges = mode === 'linked' ? baseEdges : withTalking(baseEdges, talking, byId, talkStyle);

  return (
    <div className="tree relative h-[calc(100vh-12rem)] min-h-80 rounded-xl border border-border/60 [--xy-background-color:transparent] [color-scheme:dark]">
      <ReactFlow
        // Each view has its own layout, so a switch remounts and fits it afresh.
        key={mode}
        // Hubs ride along as nodes; onNodesChange only ever applies to the session cards.
        nodes={[
          ...(boxNodes as unknown as FlowNode[]),
          ...nodes,
          ...(hubNodes as unknown as FlowNode[]),
        ]}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onInit={(instance) => {
          flow.current = instance;
        }}
        fitView
        fitViewOptions={FIT}
        minZoom={0.2}
        nodesConnectable={mode === 'linked'}
        onConnect={(connection) => {
          const pair = connectedPair(connection, new Set(nodes.map((node) => node.id)));
          if (pair) onLink(...pair);
        }}
        onEdgesDelete={(deleted) => {
          for (const id of new Set(spokeOwners(deleted))) onUnlink(id);
        }}
        // Hub lines end on the hub's handle from a card's source handle; loose mode joins them.
        connectionMode={ConnectionMode.Loose}
        // Only Linked-view lines are selectable, so Backspace can delete a link.
        elementsSelectable={mode === 'linked'}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={20} size={1} />
        <MiniMap
          pannable
          zoomable
          className="!bg-card/80 rounded-md border border-border/60"
          maskColor="rgb(0 0 0 / 0.5)"
          nodeColor="var(--color-muted-foreground)"
          nodeBorderRadius={6}
          style={{ width: 140, height: 90 }}
        />
      </ReactFlow>
      <div className="absolute top-2 left-2 flex items-center gap-2 rounded-md bg-card/80 px-2 py-1 text-xs text-muted-foreground">
        <EdgeToggle
          label="Branches"
          pressed={mode === 'branches'}
          onClick={() => pick('branches')}
          title="Family tree: branch (violet) and handover (amber) lines; dashed where closed sessions are hidden"
        >
          <span className="h-0.5 w-2" style={{ background: EDGE_COLOUR.branch }} />
          <span className="h-0.5 w-2" style={{ background: EDGE_COLOUR.continue }} />
        </EdgeToggle>
        <EdgeToggle
          label="Linked"
          pressed={mode === 'linked'}
          onClick={() => pick('linked')}
          title="Every session, laid out by its links (dashed green)"
        >
          <span
            className="h-0 w-4 border-t-2 border-dashed"
            style={{ borderColor: EDGE_COLOUR.link }}
          />
        </EdgeToggle>
        {mode === 'branches' && (
          <EdgeToggle
            label="Group by work"
            pressed={grouped}
            onClick={() => {
              openedAt.current = Date.now();
              setGrouped(!grouped);
              globalThis.localStorage?.setItem(GROUP_KEY, grouped ? 'off' : 'on');
            }}
            title="Draw a labelled box round each ticket, project or repo"
          >
            <span className="h-2 w-3 rounded-sm border border-dashed border-current" />
          </EdgeToggle>
        )}
      </div>
    </div>
  );
}

function EdgeToggle({
  label,
  pressed,
  onClick,
  title,
  children,
}: {
  label: string;
  pressed: boolean;
  onClick: () => void;
  title: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      title={title}
      onClick={onClick}
      className={`flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-opacity hover:bg-muted/60 ${pressed ? 'text-foreground' : 'opacity-40'}`}
    >
      <span className="flex items-center">{children}</span>
      {label}
    </button>
  );
}
