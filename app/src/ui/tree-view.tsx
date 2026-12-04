import { graphlib, layout } from '@dagrejs/dagre';
import {
  Background,
  type Edge,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
} from '@xyflow/react';
import { RotateCcw } from 'lucide-react';
import type { TreeGraph, TreeNode } from '../core/tree';
import { AGENT_NAME, TONE_LABEL, type Tone } from '../view';
import { Button } from './components/ui/button';
import { TONE } from './lib/tones';
import { cn } from './lib/utils';

export const TREE_EMPTY_TEXT = 'No sessions to draw yet';

const NODE_W = 232;
const NODE_H = 76;
/** Violet branch, amber handover: same hues as the board's tones. */
export const EDGE_COLOUR = { branch: '#a78bfa', continue: '#f59e0b' } as const;

interface NodeData extends Record<string, unknown> {
  node: TreeNode;
  tone: Tone | undefined;
  onOpen: (id: string) => void;
}

/** Top-down positions from dagre; separate trees sit side by side. */
export const layoutTree = (graph: TreeGraph) => {
  const g = new graphlib.Graph();
  g.setGraph({ rankdir: 'TB', nodesep: 28, ranksep: 56, marginx: 16, marginy: 16 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const node of graph.nodes) g.setNode(node.id, { width: NODE_W, height: NODE_H });
  for (const edge of graph.edges) g.setEdge(edge.source, edge.target);
  layout(g);
  return new Map(
    graph.nodes.map((node) => {
      const { x, y } = g.node(node.id);
      return [node.id, { x: x - NODE_W / 2, y: y - NODE_H / 2 }];
    }),
  );
};

function SessionNode({ data }: NodeProps<Node<NodeData>>) {
  const { node, tone, onOpen } = data;
  const style = tone ? TONE[tone] : undefined;
  const agent = AGENT_NAME[node.agent] ?? (node.agent || 'Agent');
  return (
    <div
      data-node={node.id}
      data-live={node.live}
      className={cn(
        'flex h-[76px] w-[232px] flex-col justify-between rounded-lg border px-3 py-2 text-left text-sm',
        node.live
          ? cn('cursor-pointer border-border bg-card hover:bg-accent/40', style?.ring)
          : 'border-dashed border-border/60 bg-muted/30 text-muted-foreground opacity-70',
      )}
      title={node.live ? 'Click to focus its terminal' : 'Closed session'}
    >
      <Handle type="target" position={Position.Top} className="!opacity-0" isConnectable={false} />
      <span className="truncate font-medium">{node.label}</span>
      <div className="flex items-center gap-2 text-xs">
        {node.live && style && <span className={cn('size-2 rounded-full', style.dot)} />}
        <span className="truncate text-muted-foreground">
          {agent} · {node.live && tone ? TONE_LABEL[tone] : 'closed'}
        </span>
        {!node.live && (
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
        )}
      </div>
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
  tones,
  onFocus,
  onOpen,
}: {
  graph: TreeGraph;
  /** Board tone of each live session, so nodes match their cards. */
  tones: ReadonlyMap<string, Tone>;
  onFocus: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  if (graph.nodes.length === 0)
    return <p className="py-16 text-center text-sm text-muted-foreground">{TREE_EMPTY_TEXT}</p>;
  const positions = layoutTree(graph);
  const nodes: Node<NodeData>[] = graph.nodes.map((node) => ({
    id: node.id,
    type: 'session',
    position: positions.get(node.id) ?? { x: 0, y: 0 },
    data: { node, tone: tones.get(node.id), onOpen },
    draggable: false,
    connectable: false,
  }));
  const edges: Edge[] = graph.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: 'smoothstep',
    style: { stroke: EDGE_COLOUR[edge.kind], strokeWidth: 2 },
    data: { kind: edge.kind },
  }));

  return (
    <div className="tree relative h-[calc(100vh-12rem)] min-h-80 rounded-xl border border-border/60 [--xy-background-color:transparent] [color-scheme:dark]">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
        nodesConnectable={false}
        elementsSelectable={false}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_event, node) => {
          if ((node.data as NodeData).node.live) onFocus(node.id);
        }}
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
      </div>
    </div>
  );
}
