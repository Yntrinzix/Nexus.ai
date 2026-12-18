import { describe, expect, it } from 'vitest';
import type { TreeGraph } from '../core/tree';
import {
  borderDistance,
  connectedPair,
  groupBoxes,
  handleToward,
  hubsOf,
  layoutTree,
  spokeEnd,
  spokeOwners,
  withTalking,
} from './tree-view';

const flow = (id: string) =>
  ({
    id,
    position: { x: 0, y: 0 },
    data: { node: { id, label: id, agent: 'cortex', live: false } },
  }) as unknown as Parameters<typeof layoutTree>[0][number];

const link = (a: string, b: string) => ({
  id: `${a}~${b}`,
  source: a,
  target: b,
  kind: 'link' as const,
});
const graphOf = (ids: string[], edges: TreeGraph['edges']): TreeGraph => ({
  nodes: ids.map((id) => ({ id, label: id, agent: 'cortex', live: true })),
  edges,
});
// Closed-node guess size, which unmeasured test nodes use.
const W = 232;
const H = 76;
type Placed = ReturnType<typeof layoutTree>;
const pos = (placed: Placed, id: string) =>
  (placed.find((p) => p.id === id) as Placed[number]).position;

const noOverlaps = (placed: Placed) => {
  for (let i = 0; i < placed.length; i++)
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i]?.position as { x: number; y: number };
      const b = placed[j]?.position as { x: number; y: number };
      expect(
        Math.abs(a.x - b.x) < W && Math.abs(a.y - b.y) < H,
        `${placed[i]?.id} vs ${placed[j]?.id}`,
      ).toBe(false);
    }
};

/** Each card's spoke length and angle from its hub, as drawn. */
const spokes = (placed: Placed, ids: string[]) => {
  const [hub] = hubsOf(placed, [ids]);
  if (!hub) throw new Error('no hub');
  return ids.map((id) => {
    const at = pos(placed, id);
    const end = spokeEnd(hub, { ...at, width: W, height: H });
    return {
      length: Math.hypot(end.x - hub.x, end.y - hub.y),
      angle: Math.atan2(at.y + H / 2 - hub.y, at.x + W / 2 - hub.x),
    };
  });
};

const equalAndEven = (ring: ReturnType<typeof spokes>) => {
  // Positions snap to whole pixels, so allow a pixel or so.
  for (const spoke of ring)
    expect(Math.abs(spoke.length - (ring[0]?.length as number))).toBeLessThan(1.5);
  const sorted = ring.map((spoke) => spoke.angle).sort((a, b) => a - b);
  sorted.forEach((angle, i) => {
    const next =
      i + 1 < sorted.length ? (sorted[i + 1] as number) : (sorted[0] as number) + 2 * Math.PI;
    expect(next - angle).toBeCloseTo((2 * Math.PI) / sorted.length, 1);
  });
};

describe('layoutTree', () => {
  it('Branches lays family out top-down', () => {
    const placed = layoutTree(
      ['a', 'b'].map(flow),
      graphOf(['a', 'b'], [{ id: 'a>b', source: 'a', target: 'b', kind: 'branch' }]),
    );
    expect(pos(placed, 'b').y).toBeGreaterThan(pos(placed, 'a').y);
  });

  it('Linked: a triangle and a pair get equal spokes at even angles; loose cards go below', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'x', 'y'];
    const graph = graphOf(ids, [link('a', 'b'), link('b', 'c'), link('a', 'c'), link('d', 'e')]);
    const placed = layoutTree(ids.map(flow), graph, 'linked');
    noOverlaps(placed);
    equalAndEven(spokes(placed, ['a', 'b', 'c']));
    equalAndEven(spokes(placed, ['d', 'e']));
    expect(pos(placed, 'd').y).toBe(pos(placed, 'e').y);
    const lowest = Math.max(...['a', 'b', 'c', 'd', 'e'].map((id) => pos(placed, id).y));
    expect(pos(placed, 'x').y).toBeGreaterThan(lowest + H);
    expect(pos(placed, 'x').y).toBe(pos(placed, 'y').y);
    expect(
      hubsOf(placed, [
        ['a', 'b', 'c'],
        ['d', 'e'],
      ]).map((h) => h.id),
    ).toEqual(['hub:0', 'hub:1']);
  });

  it.each([2, 3, 4, 5, 6, 7, 8])(
    'Linked: a set of %i (star or chain) has equal spokes at even angles and no overlaps',
    (n) => {
      const ids = Array.from({ length: n }, (_, i) => `s${i}`);
      const star = ids.slice(1).map((id) => link('s0', id));
      const chain = ids.slice(1).map((id, i) => link(ids[i] as string, id));
      for (const edges of [star, chain]) {
        const placed = layoutTree(ids.map(flow), graphOf(ids, edges), 'linked');
        noOverlaps(placed);
        equalAndEven(spokes(placed, ids));
      }
    },
  );

  it('Linked: several sets sit side by side without touching, loose cards below all of them', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'x'];
    const graph = graphOf(ids, [
      link('a', 'b'),
      link('c', 'd'),
      link('d', 'e'),
      link('f', 'g'),
      link('f', 'h'),
      link('g', 'h'),
    ]);
    const placed = layoutTree(ids.map(flow), graph, 'linked');
    noOverlaps(placed);
    const lowest = Math.max(...ids.filter((id) => id !== 'x').map((id) => pos(placed, id).y));
    expect(pos(placed, 'x').y).toBeGreaterThan(lowest + H);
  });

  it('Linked: a linked session whose card is not built yet is skipped, not a crash', () => {
    const placed = layoutTree(
      ['a', 'b'].map(flow),
      graphOf(['a', 'b', 'late'], [link('a', 'late'), link('a', 'b')]),
      'linked',
    );
    expect(placed.map((p) => p.id)).toEqual(['a', 'b']);
    noOverlaps(placed);
    const lone = layoutTree(['a'].map(flow), graphOf(['a', 'late'], [link('a', 'late')]), 'linked');
    expect(lone[0]?.position.x).toBeGreaterThanOrEqual(0);
    expect(hubsOf(lone, [['a', 'late']])).toEqual([]);
  });

  it('Linked: no links at all means no hubs and a plain grid', () => {
    const ids = ['a', 'b', 'c', 'd'];
    const placed = layoutTree(ids.map(flow), graphOf(ids, []), 'linked');
    noOverlaps(placed);
    expect(hubsOf(placed, [])).toEqual([]);
  });

  it('hubsOf skips sets with fewer than two cards on show', () => {
    expect(hubsOf([], [['gone']])).toEqual([]);
    expect(hubsOf([flow('a')], [['a', 'late']])).toEqual([]);
  });

  it('borderDistance: half width sideways, half height up or down, the corner in between', () => {
    expect(borderDistance(200, 100, 0)).toBeCloseTo(100);
    expect(borderDistance(200, 100, Math.PI / 2)).toBeCloseTo(50);
    expect(borderDistance(200, 100, Math.atan2(50, 100))).toBeCloseTo(Math.hypot(100, 50));
  });

  it('spokeEnd stops at the card edge on the line to its centre', () => {
    expect(spokeEnd({ x: 0, y: 0 }, { x: 100, y: -50, width: 200, height: 100 })).toEqual({
      x: 100,
      y: 0,
    });
  });

  it('handleToward picks the card side that faces the hub', () => {
    expect(handleToward(-300, 10)).toBe('left');
    expect(handleToward(300, -10)).toBe('right');
    expect(handleToward(10, -300)).toBe('hub-top');
    expect(handleToward(-10, 300)).toBe('bottom');
  });
});

describe('withTalking', () => {
  const nodes = new Map([
    ['p', 1],
    ['c', 1],
    ['z', 1],
  ]);
  const family = [{ id: 'p>c', source: 'p', target: 'c' }];
  const style = { stroke: 'x' };

  it('AC19: a family line between talkers moves, in the sender direction', () => {
    const [edge] = withTalking(family, [{ from: 'c', to: 'p', at: 1 }], nodes, style);
    expect(edge).toMatchObject({ id: 'p>c', className: 'talk-rev', style });
  });

  it('AC20: talkers with no line get a temporary one from sender to receiver', () => {
    const out = withTalking(family, [{ from: 'z', to: 'p', at: 1 }], nodes, style);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ source: 'z', target: 'p', className: 'talk-fwd' });
  });

  it('AC20: a talker not on show adds nothing', () => {
    expect(withTalking(family, [{ from: 'gone', to: 'p', at: 1 }], nodes, style)).toEqual(family);
  });
});

describe('drawing and deleting links', () => {
  const cards = new Set(['a', 'b']);

  it('AC27: a line dragged between two different cards becomes a link request', () => {
    expect(connectedPair({ source: 'a', target: 'b' }, cards)).toEqual(['a', 'b']);
  });

  it('AC28: a drop on itself, on a hub, or on nothing asks for nothing', () => {
    expect(connectedPair({ source: 'a', target: 'a' }, cards)).toBeNull();
    expect(connectedPair({ source: 'a', target: 'hub:0' }, cards)).toBeNull();
    expect(connectedPair({ source: 'a', target: 'zzz' }, cards)).toBeNull();
  });

  it('AC29: deleting a spoke unlinks the card on it; talk lines and branch lines are not links', () => {
    const edges = [
      { id: 'a~hub:0', source: 'a', target: 'hub:0' },
      { id: 'talk:a~b', source: 'a', target: 'b' },
      { id: 'b-c', source: 'b', target: 'c' },
    ];
    expect(spokeOwners(edges)).toEqual(['a']);
  });
});

describe('grouping by repo', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const graph = graphOf(ids, [{ id: 'a>b', source: 'a', target: 'b', kind: 'branch' as const }]);
  const nodes = ids.map(flow);
  const groups = new Map([
    ['a', 'ui'],
    ['b', 'ui'],
    ['c', 'api'],
    ['d', 'api'],
  ]);
  const range = (placed: ReturnType<typeof layoutTree>, of: string[]) => {
    const picked = placed.filter((n) => of.includes(n.id));
    return [
      Math.min(...picked.map((n) => n.position.x)),
      Math.max(...picked.map((n) => n.position.x + W)),
    ] as const;
  };

  it('AC39: each group gets its own column band, so bands never overlap', () => {
    const placed = layoutTree(nodes, graph, 'branches', groups);
    const [uiLeft, uiRight] = range(placed, ['a', 'b']);
    const [apiLeft, apiRight] = range(placed, ['c', 'd']);
    expect(uiRight <= apiLeft || apiRight <= uiLeft).toBe(true);
  });

  it('AC40: one box per group, enclosing every member, labelled with the group', () => {
    const placed = layoutTree(nodes, graph, 'branches', groups);
    const boxes = groupBoxes(placed, groups);
    expect(boxes.map((b) => b.label).sort()).toEqual(['api', 'ui']);
    for (const box of boxes)
      for (const n of placed.filter((p) => groups.get(p.id) === box.label)) {
        expect(n.position.x).toBeGreaterThanOrEqual(box.x);
        expect(n.position.x + W).toBeLessThanOrEqual(box.x + box.width);
        expect(n.position.y).toBeGreaterThanOrEqual(box.y);
      }
  });

  it('AC41: a single group, or none, lays out exactly as before and draws no box', () => {
    const plain = layoutTree(nodes, graph, 'branches');
    const one = new Map(ids.map((id) => [id, 'ui']));
    expect(layoutTree(nodes, graph, 'branches', one)).toEqual(plain);
    expect(groupBoxes(plain, one)).toEqual([]);
    expect(groupBoxes(plain, new Map())).toEqual([]);
  });
});
