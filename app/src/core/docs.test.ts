import { describe, expect, it } from 'vitest';
import {
  changedDocs,
  docLinks,
  FAMILY_MAX,
  groupDocs,
  handoverName,
  parseMoves,
  progressDocs,
  redirect,
  ticketIds,
} from './docs';

describe('docs', () => {
  it('groups by source, newest own docs first, each path once, .md only', () => {
    const groups = groupDocs({
      touched: [
        { path: '/h/.ai/Knowledge/a.md', kind: 'wrote', at: 2 },
        { path: '/h/.ai/Tickets/Z/X-1/progress.md', kind: 'read', at: 1 },
      ],
      ticket: ['/h/.ai/Tickets/Z/X-1/progress.md', '/h/.ai/Tickets/Z/X-1/notes.md', '/h/x.txt'],
      handover: ['/h/.ai/Tickets/_sessions/r--main.md'],
      repo: ['/r/README.md'],
    });
    expect(groups.map((g) => [g.title, g.items.map((i) => i.path)])).toEqual([
      ['Written by this session', ['/h/.ai/Knowledge/a.md']],
      ['Read by this session', ['/h/.ai/Tickets/Z/X-1/progress.md']],
      ['Ticket documents', ['/h/.ai/Tickets/Z/X-1/notes.md']],
      ['Handover for this branch', ['/h/.ai/Tickets/_sessions/r--main.md']],
      ['Changed in the repo (uncommitted)', ['/r/README.md']],
    ]);
    expect(groupDocs({ touched: [], ticket: [], handover: [], repo: [] })).toEqual([]);
  });

  it('AC-C6: a "From linked" group per linked session, after this session\'s own docs', () => {
    const groups = groupDocs({
      touched: [{ path: '/h/.ai/Knowledge/mine.md', kind: 'wrote', at: 5 }],
      ticket: [],
      handover: [],
      linked: [
        {
          title: 'Sibling',
          docs: [
            { path: '/h/.ai/Knowledge/mine.md', at: 4 },
            { path: '/h/.ai/Knowledge/theirs.md', at: 3 },
          ],
        },
        { title: 'Empty', docs: [] },
      ],
      repo: ['/r/README.md'],
    });
    expect(groups.map((g) => [g.title, g.items.map((i) => i.path)])).toEqual([
      ['Written by this session', ['/h/.ai/Knowledge/mine.md']],
      ['From linked: Sibling', ['/h/.ai/Knowledge/theirs.md']],
      ['Changed in the repo (uncommitted)', ['/r/README.md']],
    ]);
    expect(docLinks(groups, '/h', 3 + 120_000)[1]?.links[0]?.note).toBe('wrote 2m ago');
  });

  it('reads linked docs from progress.md, expanding ~ and refusing escapes', () => {
    const text =
      '---\nid: X-1\ndocs: [~/.ai/docs/a.md, "/abs/b.md", ~/.ai/../etc/c.md, notes.txt]\n---\nbody';
    expect(progressDocs(text, '/h')).toEqual(['/h/.ai/docs/a.md', '/abs/b.md']);
    expect(progressDocs('no frontmatter', '/h')).toEqual([]);
  });

  it('lists uncommitted .md files, following renames and skipping deletions', () => {
    const porcelain =
      ' M README.md\n?? docs/new.md\nR  old.md -> docs/moved.md\n D gone.md\n M src/a.ts\n';
    expect(changedDocs(porcelain, '/r')).toEqual([
      '/r/README.md',
      '/r/docs/new.md',
      '/r/docs/moved.md',
    ]);
  });

  it('names handovers exactly like handover.py', () => {
    expect(handoverName('nexus', 'feat/nexus-discovery-restyle')).toBe(
      'nexus--feat_nexus-discovery-restyle.md',
    );
    expect(handoverName('ui', 'fix/MCS27 18:x')).toBe('ui--fix_MCS27_18_x.md');
  });

  it('shows names, ~ folders and when this session touched them', () => {
    const [group] = docLinks(
      [
        {
          title: 'T',
          items: [
            { path: '/h/.ai/Knowledge/a.md', kind: 'wrote', at: 0 },
            { path: '/r/README.md', kind: 'repo' },
          ],
        },
      ],
      '/h',
      5 * 60_000,
    );
    expect(group?.links).toEqual([
      {
        path: '/h/.ai/Knowledge/a.md',
        name: 'a.md',
        folder: '~/.ai/Knowledge',
        note: 'wrote 5m ago',
      },
      { path: '/r/README.md', name: 'README.md', folder: '/r', note: '' },
    ]);
  });

  it('takes ticket ids from the ticket, branch and title, upper-cased and de-duplicated', () => {
    expect(ticketIds(['', 'fix/mcs27-18-retest', 'MCS27-18 and MCS27-19 notes'])).toEqual([
      'MCS27-18',
      'MCS27-19',
    ]);
    expect(ticketIds(['Node upgrade', 'feat/nexus-discovery', 'UTF-8 cleanup'])).toEqual([]);
    expect(ticketIds(['A-1 B-2 C-3 D-4'])).toHaveLength(3);
  });
});

describe('moves and redirect', () => {
  const AI = '/h/.ai';
  const moves = parseMoves(
    JSON.stringify({
      moves: {
        'docs/MCS27-98': 'Knowledge/zespri/tickets/MCS27-98',
        'docs/MCS27-98/proof': 'Knowledge/zespri/tickets/MCS27-98/evidence',
        'Knowledge/projects/nexus': 'Knowledge/nexus',
        '../etc': 'Knowledge/x',
        'docs/a.md': '/etc/passwd',
      },
    }),
  );

  it('AC1: parses moves, dropping absolute or parent-escaping entries', () => {
    expect([...moves.keys()].sort()).toEqual([
      'Knowledge/projects/nexus',
      'docs/MCS27-98',
      'docs/MCS27-98/proof',
    ]);
    expect(parseMoves('not json').size).toBe(0);
    expect(parseMoves('{"moves": 3}').size).toBe(0);
  });

  it('AC2: redirects by the longest moved prefix; leaves unmoved and outside paths alone', () => {
    expect(redirect('/h/.ai/docs/MCS27-98/spec.md', moves, AI)).toBe(
      '/h/.ai/Knowledge/zespri/tickets/MCS27-98/spec.md',
    );
    expect(redirect('/h/.ai/docs/MCS27-98/proof/a.md', moves, AI)).toBe(
      '/h/.ai/Knowledge/zespri/tickets/MCS27-98/evidence/a.md',
    );
    expect(redirect('/h/.ai/Knowledge/projects/nexus', moves, AI)).toBe('/h/.ai/Knowledge/nexus');
    // A prefix only matches whole path segments.
    expect(redirect('/h/.ai/docs/MCS27-988/x.md', moves, AI)).toBe('/h/.ai/docs/MCS27-988/x.md');
    expect(redirect('/elsewhere/docs/MCS27-98/x.md', moves, AI)).toBe(
      '/elsewhere/docs/MCS27-98/x.md',
    );
  });
});

describe('family docs', () => {
  const base = { touched: [], ticket: [], handover: [], repo: [] };
  const own = '/h/.ai/Knowledge/own.md';

  it('AC3: a child sees its parent chain docs, closest ancestor wins, own docs not repeated', () => {
    const groups = groupDocs({
      ...base,
      touched: [{ path: own, kind: 'wrote', at: 1 }],
      parent: [
        { path: '/h/.ai/Knowledge/p.md', via: 'Parent' },
        { path: own, via: 'Parent' },
        { path: '/h/.ai/Knowledge/p.md', via: 'Grandparent' },
        { path: '/h/.ai/Knowledge/g.md', via: 'Grandparent' },
      ],
    });
    const parent = groups.find((g) => g.title === 'From the parent chain');
    expect(parent?.items.map((i) => [i.path, i.via])).toEqual([
      ['/h/.ai/Knowledge/p.md', 'Parent'],
      ['/h/.ai/Knowledge/g.md', 'Grandparent'],
    ]);
  });

  it('AC4: hides siblings with no overlap', () => {
    const groups = groupDocs({
      ...base,
      touched: [{ path: own, kind: 'wrote', at: 1 }],
      sibling: [{ path: '/h/.ai/Knowledge/theirs.md', via: 'Sib' }],
    });
    expect(groups.map((g) => g.title)).toEqual(['Written by this session']);
    expect(groups[0]?.items[0]?.also).toBeUndefined();
  });

  it('AC5: tags a shared file with the sibling, and lists a same-ticket sibling’s docs', () => {
    const groups = groupDocs({
      ...base,
      touched: [{ path: own, kind: 'wrote', at: 1 }],
      sibling: [
        { path: own, via: 'Sib A' },
        { path: own, via: 'Sib A' },
        { path: '/h/.ai/Knowledge/t.md', via: 'Sib B', sameTicket: true },
      ],
    });
    expect(groups[0]?.items[0]?.also).toEqual(['Sib A']);
    expect(
      groups.find((g) => g.title === 'Also used by a sibling')?.items.map((i) => i.path),
    ).toEqual(['/h/.ai/Knowledge/t.md']);
    const links = docLinks(groups, '/h', 10);
    expect(links[0]?.links[0]?.note).toBe('wrote just now · also used by: Sib A');
    expect(links[1]?.links[0]?.note).toBe('also used by: Sib B');
  });

  it('AC6: caps a deep parent chain', () => {
    const parent = Array.from({ length: FAMILY_MAX + 7 }, (_, i) => ({
      path: `/h/.ai/Knowledge/n${i}.md`,
      via: `P${i}`,
    }));
    const groups = groupDocs({ ...base, parent });
    expect(groups[0]?.items).toHaveLength(FAMILY_MAX);
    expect(groups[0]?.items[0]?.via).toBe('P0');
  });

  it('AC7: flags missing docs, and the link says so', () => {
    const gone = '/h/.ai/Knowledge/gone.md';
    const groups = groupDocs({
      ...base,
      touched: [{ path: gone, kind: 'read', at: 1 }],
      missing: new Set([gone]),
    });
    expect(groups[0]?.items[0]?.missing).toBe(true);
    const [link] = docLinks(groups, '/h', 1)[0]?.links ?? [];
    expect(link?.missing).toBe(true);
    expect(link?.note).toBe('read just now · moved or missing');
  });
});
