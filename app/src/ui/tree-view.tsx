import { graphlib, layout } from '@dagrejs/dagre';
import {
  Background,
  type Edge,
  Handle,
  type Node,
  type NodeChangeset,
  type NodeProps,
  Position,
  ReactFlow,
} from '@xyflow/react';
import { RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { hideInactive, inactiveCounts, type TreeGraph, type TreeNode } from '../core/tree';
import { AGENT_NAME, type RowModel } from '../view';
import { Button } from './components/ui/button';
import { SessionCard, type SessionCardProps } from './session-card';

export const TREE_EMPTY_TEXT = 'No sessions to draw yet';

const CARD_W = 340;
/** Until React Flow measures a node, dagre lays it out at this size. */
const GUESS = { live: { width: CARD_W, height: 260 }, closed: { width: 232, height: 76 } };
/** Violet branch, amber handover: same hues as the board's tones. */
export const EDGE_COLOUR = { branch: '#a78bfa', continue: '#f59e0b' } as const;

export type CardHandlers = Omit<SessionCardProps, 'model' | 'inactive'>;

interface NodeData extends Record<string, unknown> {
  node: TreeNode;
  model: RowModel | undefined;
  handlers: CardHandlers;
  inactive: SessionCardProps['inactive'];
  onOpen: (id: string) => void;
}

type FlowNode = Node<NodeData>;

const sizeOf = (node: FlowNode) =>
  node.measured?.width && node.measured.height
    ? { width: node.measured.width, height: node.measured.height }
    : GUESS[node.data.node.live ? 'live' : 'closed'];

/** Top-down positions from dagre, at each node's measured size; separate trees sit side by side. */
export const layoutTree = (nodes: readonly FlowNode[], graph: TreeGraph): FlowNode[] => {
  const g = new graphlib.Graph();
  g.setGraph({ rankdir: 'TB', nodesep: 32, ranksep: 64, marginx: 16, marginy: 16 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const node of nodes) g.setNode(node.id, sizeOf(node));
  for (const edge of graph.edges) g.setEdge(edge.source, edge.target);
  layout(g);
  return nodes.map((node) => {
    const { x, y } = g.node(node.id);
    const { width, height } = sizeOf(node);
    return { ...node, position: { x: x - width / 2, y: y - height / 2 } };
  });
};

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
  const { node, model, handlers, inactive, onOpen } = data;
  return (
    <div data-node={node.id} data-live={node.live} className="cursor-default">
      <Handle type="target" position={Position.Top} className="!opacity-0" isConnectable={false} />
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
        type="source"
        position={Position.Bottom}
        className="!opacity-0"
        isConnectable={false}
      />
    </div>
  );
}

const nodeTypes = { session: SessionNode };

export function TreeView({
  graph,
  models,
  handlers,
  hidden,
  onToggleInactive,
  onOpen,
}: {
  graph: TreeGraph;
  /** The same card models the Sessions tab draws, by session id. */
  models: ReadonlyMap<string, RowModel>;
  handlers: CardHandlers;
  /** Live sessions whose closed family is hidden. */
  hidden: ReadonlySet<string>;
  onToggleInactive: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  const shown = useMemo(() => hideInactive(graph, hidden), [graph, hidden]);
  const counts = useMemo(() => inactiveCounts(graph), [graph]);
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
          },
          draggable: false,
          connectable: false,
          // React Flow sets pointer-events: none on nodes that aren't draggable or selectable,
          // which would leave the card's buttons and popovers dead.
          style: { pointerEvents: 'all' },
        };
      });
      return layoutTree(next, shown);
    });
  }, [shown, models, hidden, counts, stable]);

  const onNodesChange = (changes: NodeChangeset<FlowNode>) =>
    setNodes((current) => {
      const next = changes.applyTo(current);
      return changes.toArray().some((change) => change.type === 'dimensions')
        ? layoutTree(next, shown)
        : next;
    });

  if (graph.nodes.length === 0)
    return <p className="py-16 text-center text-sm text-muted-foreground">{TREE_EMPTY_TEXT}</p>;

  const edges: Edge[] = shown.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: 'smoothstep',
    style: {
      stroke: EDGE_COLOUR[edge.kind],
      strokeWidth: 2,
      ...(edge.bridged ? { strokeDasharray: '6 5' } : {}),
    },
    data: { kind: edge.kind, bridged: edge.bridged ?? false },
  }));

  return (
    <div className="tree relative h-[calc(100vh-12rem)] min-h-80 rounded-xl border border-border/60 [--xy-background-color:transparent] [color-scheme:dark]">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        fitView
        fitViewOptions={{ padding: 0.12, maxZoom: 1 }}
        minZoom={0.2}
        nodesConnectable={false}
        elementsSelectable={false}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={20} size={1} />
      </ReactFlow>
      <div className="absolute top-2 left-2 flex gap-3 rounded-md bg-card/80 px-2 py-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="h-0.5 w-4" style={{ background: EDGE_COLOUR.branch }} />
          Branch
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-0.5 w-4" style={{ background: EDGE_COLOUR.continue }} />
          Handover
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-0 w-4 border-t-2 border-dashed border-muted-foreground" />
          Hidden between
        </span>
      </div>
    </div>
  );
}
