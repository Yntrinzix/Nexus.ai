import { describe, expect, it } from 'vitest';
import { changedDocs, docLinks, groupDocs, handoverName, progressDocs, ticketIds } from './docs';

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
