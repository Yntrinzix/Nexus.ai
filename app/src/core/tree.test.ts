import { describe, expect, it } from 'vitest';
import type { RowView } from './board';
import type { Ledger, LineageEntry } from './lineage';
import { buildTree } from './tree';

const row = (id: string, over: Partial<RowView> = {}) =>
  ({ id, agent: 'cortex', label: `live-${id}`, gone: false, parent: null, ...over }) as RowView;

const entry = (parentId?: string, kind: 'branch' | 'continue' = 'continue'): LineageEntry => ({
  agent: 'cortex',
  title: '',
  cwd: '/r',
  ...(parentId ? { parentId, kind } : {}),
  seen: 1,
});

const ids = (graph: ReturnType<typeof buildTree>) => graph.nodes.map((n) => n.id).sort();
const liveOf = (graph: ReturnType<typeof buildTree>, id: string) =>
  graph.nodes.find((n) => n.id === id)?.live;

describe('buildTree', () => {
  it('AC1: a live session with no links is a lone node', () => {
    const graph = buildTree({}, [row('a')]);
    expect(graph.nodes).toEqual([{ id: 'a', label: 'live-a', agent: 'cortex', live: true }]);
    expect(graph.edges).toEqual([]);
  });

  it('AC2: a closed parent shows as an inactive node', () => {
    const graph = buildTree({ p: entry(), c: entry('p') }, [row('c')]);
    expect(ids(graph)).toEqual(['c', 'p']);
    expect(liveOf(graph, 'p')).toBe(false);
    expect(graph.edges).toEqual([{ id: 'p>c', source: 'p', target: 'c', kind: 'continue' }]);
  });

  it('AC3: closed grandparent and parent both chain up', () => {
    const graph = buildTree({ g: entry(), p: entry('g'), c: entry('p') }, [row('c')]);
    expect(ids(graph)).toEqual(['c', 'g', 'p']);
    expect(graph.edges.map((e) => e.id).sort()).toEqual(['g>p', 'p>c']);
  });

  it('AC4: live grandparent and child keep the closed parent between them', () => {
    const graph = buildTree({ g: entry(), p: entry('g'), c: entry('p') }, [row('g'), row('c')]);
    expect(liveOf(graph, 'g')).toBe(true);
    expect(liveOf(graph, 'p')).toBe(false);
    expect(liveOf(graph, 'c')).toBe(true);
    expect(graph.edges).toHaveLength(2);
  });

  it('AC5: branch and handover edges keep their kind', () => {
    const graph = buildTree({ p: entry(), b: entry('p', 'branch'), h: entry('p') }, [row('p')]);
    const kinds = Object.fromEntries(graph.edges.map((e) => [e.target, e.kind]));
    expect(kinds).toEqual({ b: 'branch', h: 'continue' });
  });

  it('AC6: a closed ancestor shared by two live children appears once', () => {
    const graph = buildTree({ p: entry(), a: entry('p'), b: entry('p', 'branch') }, [
      row('a'),
      row('b'),
    ]);
    expect(graph.nodes.filter((n) => n.id === 'p')).toHaveLength(1);
    expect(graph.edges).toHaveLength(2);
  });

  it('AC7: cycles, missing entries and long chains stay bounded', () => {
    const cycle: Ledger = { x: entry('y'), y: entry('x') };
    expect(ids(buildTree(cycle, [row('x')]))).toEqual(['x', 'y']);
    expect(ids(buildTree({ c: entry('missing') }, [row('c')]))).toEqual(['c', 'missing']);
    const long: Record<string, LineageEntry> = { n0: entry() };
    for (let i = 1; i <= 40; i++) long[`n${i}`] = entry(`n${i - 1}`);
    expect(buildTree(long, [row('n40')]).nodes.length).toBeLessThanOrEqual(26);
  });

  it('AC8: a live node shows its closed descendants at every depth', () => {
    const graph = buildTree({ r: entry(), c: entry('r'), gc: entry('c', 'branch') }, [row('r')]);
    expect(ids(graph)).toEqual(['c', 'gc', 'r']);
    expect(liveOf(graph, 'gc')).toBe(false);
  });

  it('AC9: a closed sibling of a live node stays hidden, and dead trees drop out', () => {
    const ledger = {
      p: entry(),
      a: entry('p'),
      s: entry('p'),
      dead: entry(),
      deadKid: entry('dead'),
    };
    expect(ids(buildTree(ledger, [row('a')]))).toEqual(['a', 'p']);
  });

  it('uses the live row parent before the ledger has the link, and treats gone rows as closed', () => {
    const parent = { id: 'p', label: 'P', open: false, kind: 'branch' as const };
    const graph = buildTree({}, [row('c', { parent }), row('z', { gone: true })]);
    expect(graph.edges).toEqual([{ id: 'p>c', source: 'p', target: 'c', kind: 'branch' }]);
    expect(ids(graph)).toEqual(['c', 'p']);
  });

  it('expands descendants of a node already added as an ancestor', () => {
    const ledger = { g: entry(), p: entry('g'), c: entry('p'), sib: entry('p', 'branch') };
    expect(ids(buildTree(ledger, [row('c'), row('g')]))).toEqual(['c', 'g', 'p', 'sib']);
  });
});
