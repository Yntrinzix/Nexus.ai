import { describe, expect, it } from 'vitest';
import type { RowView } from './board';
import type { Ledger, LineageEntry } from './lineage';
import {
  buildTree,
  groupOf,
  hideInactive,
  inactiveCounts,
  linkGroups,
  parseLinks,
  viewOf,
  workOf,
} from './tree';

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

  it('AC12: closed nodes record which live cards own them, and each card counts its own', () => {
    const graph = buildTree({ p: entry(), a: entry('p'), k: entry('a') }, [row('a'), row('z')]);
    expect(graph.nodes.find((n) => n.id === 'p')?.owners).toEqual(['a']);
    expect(inactiveCounts(graph)).toEqual(new Map([['a', 2]]));
  });

  it('AC13: hiding a card drops only closed nodes no other shown card still owns', () => {
    const ledger = { p: entry(), a: entry('p'), b: entry('p', 'branch'), k: entry('a') };
    const graph = buildTree(ledger, [row('a'), row('b')]);
    expect(ids(hideInactive(graph, new Set(['a'])))).toEqual(['a', 'b', 'p']);
    expect(ids(hideInactive(graph, new Set(['a', 'b'])))).toEqual(['a', 'b']);
    expect(hideInactive(graph, new Set())).toBe(graph);
  });

  it('AC14: live cards around a hidden closed parent are joined by a bridged edge', () => {
    const graph = buildTree({ g: entry(), p: entry('g'), c: entry('p', 'branch') }, [
      row('g'),
      row('c'),
    ]);
    const shown = hideInactive(graph, new Set(['g', 'c']));
    expect(ids(shown)).toEqual(['c', 'g']);
    expect(shown.edges).toEqual([
      { id: 'g>c', source: 'g', target: 'c', kind: 'branch', bridged: true },
    ]);
  });

  it('AC19: the pinned Overlord joins the tree only when it has a parent or children', () => {
    const overlord = row('o');
    expect(ids(buildTree({}, [row('a')], overlord))).toEqual(['a']);
    const branched = buildTree({ o: entry(), b: entry('o', 'branch') }, [row('b')], overlord);
    expect(ids(branched)).toEqual(['b', 'o']);
    expect(branched.nodes.find((n) => n.id === 'o')).toMatchObject({ live: true, overlord: true });
    const continued = buildTree({ p: entry(), o: entry('p') }, [], overlord);
    expect(ids(continued)).toEqual(['o', 'p']);
    expect(ids(buildTree({ o: entry(), b: entry('o') }, [], { ...overlord, gone: true }))).toEqual(
      [],
    );
  });

  it('AC21: node order follows first-seen time, not the board order, so the layout stays put', () => {
    const at = (since: number, parentId?: string) => ({ ...entry(parentId), since });
    const ledger = { old: at(1), mid: at(2), kid: at(3, 'old'), fresh: at(9) };
    const order = (rows: RowView[]) => buildTree(ledger, rows).nodes.map((n) => n.id);
    const first = order([row('fresh'), row('mid'), row('kid')]);
    expect(first).toEqual(['old', 'mid', 'kid', 'fresh']);
    expect(order([row('kid'), row('fresh'), row('mid')])).toEqual(first);
    const edges = (rows: RowView[]) => buildTree(ledger, rows).edges.map((e) => e.id);
    expect(edges([row('mid'), row('kid')])).toEqual(edges([row('kid'), row('mid')]));
  });
});

describe('link edges', () => {
  const linkIds = (graph: ReturnType<typeof buildTree>) =>
    graph.edges.filter((e) => e.kind === 'link').map((e) => e.id);

  it('one edge per linked pair, however links.json lists it', () => {
    const graph = buildTree({}, [row('a'), row('b')], null, { a: ['b'], b: ['a'] });
    expect(graph.edges).toEqual([{ id: 'a~b', source: 'a', target: 'b', kind: 'link' }]);
  });

  it('links never pull sessions onto the tree, and self-links are ignored', () => {
    const graph = buildTree({}, [row('a')], null, { a: ['a', 'gone'], gone: ['a'] });
    expect(ids(graph)).toEqual(['a']);
    expect(graph.edges).toEqual([]);
  });

  it('a link to a closed node already in a family is drawn', () => {
    const graph = buildTree({ p: entry(), c: entry('p') }, [row('c'), row('x')], null, {
      x: ['p'],
      p: ['x'],
    });
    expect(linkIds(graph)).toEqual(['p~x']);
  });

  it('hiding inactive drops links to hidden nodes and keeps the rest', () => {
    const graph = buildTree({ p: entry(), c: entry('p') }, [row('c'), row('x')], null, {
      x: ['p', 'c'],
    });
    expect(linkIds(graph).sort()).toEqual(['c~x', 'p~x']);
    const shown = hideInactive(graph, new Set(['c']));
    expect(linkIds(shown)).toEqual(['c~x']);
    expect(shown.edges.filter((e) => e.kind !== 'link')).toEqual([]);
  });

  it('a link edge never stands in as a parent edge when bridging', () => {
    const graph = buildTree(
      { g: entry(), p: entry('g'), c: entry('p') },
      [row('g'), row('c')],
      null,
      {
        g: ['c'],
      },
    );
    const shown = hideInactive(graph, new Set(['c', 'g']));
    expect(shown.edges.map((e) => [e.id, e.kind, e.bridged ?? false])).toEqual(
      expect.arrayContaining([
        ['g>c', 'continue', true],
        ['c~g', 'link', false],
      ]),
    );
  });

  it('viewOf: both views keep every node; each draws only its own lines', () => {
    const graph = buildTree(
      { p: entry(), b: entry('p', 'branch') },
      [row('p'), row('b'), row('x'), row('lone')],
      null,
      { x: ['p'] },
    );
    const branches = viewOf(graph, 'branches');
    expect(branches.nodes.map((n) => n.id).sort()).toEqual(['b', 'lone', 'p', 'x']);
    expect(branches.edges.map((e) => e.kind)).toEqual(['branch']);
    const linked = viewOf(graph, 'linked');
    expect(linked.nodes.map((n) => n.id).sort()).toEqual(['b', 'lone', 'p', 'x']);
    expect(linked.edges.map((e) => e.id)).toEqual(['p~x']);
  });

  it('linkGroups: sessions joined directly or through each other share one set, in node order', () => {
    const graph = buildTree(
      {},
      ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => row(id)),
      null,
      {
        c: ['a'],
        a: ['b'],
        e: ['d'],
      },
    );
    expect(linkGroups(graph)).toEqual([
      ['a', 'b', 'c'],
      ['d', 'e'],
    ]);
    expect(linkGroups(buildTree({}, [row('a')]))).toEqual([]);
  });

  it('parseLinks keeps only string lists', () => {
    expect(parseLinks('{"a":["b",1],"c":"d"}')).toEqual({ a: ['b'] });
    expect(parseLinks('[]')).toEqual({});
  });
});

describe('groupOf', () => {
  it('AC38: live sessions group by repo; a closed one joins its neighbour; strays get ""', () => {
    const graph = buildTree({ p: entry(), c: entry('p'), lone: entry() }, [
      row('c', { repo: 'zespri-ui' }),
      row('x', { repo: 'nexus' }),
    ]);
    const groups = groupOf(graph);
    expect(groups.get('c')).toBe('zespri-ui');
    expect(groups.get('p')).toBe('zespri-ui');
    expect(groups.get('x')).toBe('nexus');
  });

  it('AC38b: a session with no repo is in the "" group', () => {
    expect(groupOf(buildTree({}, [row('a')])).get('a')).toBe('');
  });
});

describe('workOf', () => {
  it('AC42: ticket wins, then a known project, then a non-hub repo, else nothing', () => {
    expect(workOf({ branch: 'feature/mcsbau-117-fix', repo: '.copilot' })).toBe('MCSBAU-117');
    expect(workOf({ label: 'Working on MCS27-12', repo: '.copilot' })).toBe('MCS27-12');
    expect(workOf({ label: 'Nexus (branch 2)', repo: '.copilot' })).toBe('nexus');
    expect(workOf({ label: 'misc', repo: 'billing' })).toBe('billing');
    expect(workOf({ label: 'misc', repo: '.copilot' })).toBe('');
  });
});
