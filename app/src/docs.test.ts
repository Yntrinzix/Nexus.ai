import { describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from './core/record';
import { createDocs, type DocsProbes } from './docs';

const HOME = '/h';
const CODE = '/Apps/code';

const record = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  agent: 'cortex',
  sessionId: 's1',
  cwd: '/r/app',
  repo: 'app',
  branch: 'fix/MCS27-18-x',
  ticket: 'MCS27-18',
  title: '',
  state: 'idle',
  waitingFor: '',
  tty: '',
  termSessionId: '',
  started: 0,
  updated: 0,
  ...over,
});

const AREAS = ['Knowledge', 'Tickets', 'Forum'].map((area) => `/h/.ai/${area}`);

const probes = (
  files: string[],
  logs: Record<string, string> = {},
): DocsProbes & { launch: ReturnType<typeof vi.fn> } => {
  const exists = new Set([...files, CODE]);
  return {
    // ~/.copilot/knowledge is a symlink to ~/.ai/Knowledge, as on the real machine.
    realpath: async (path) => {
      const real = path.replace(/^\/h\/\.copilot\/knowledge(?=\/|$)/, '/h/.ai/Knowledge');
      return AREAS.includes(real) || exists.has(real) ? real : null;
    },
    mtime: async (path) => (path in logs ? 1 : null),
    git: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return '/r/app\n';
      if (args.includes('--git-common-dir')) return '/r/app/.git\n';
      if (args[0] === 'branch') return 'fix/MCS27-18-x\n';
      if (args[0] === 'status') return ' M README.md\n';
      return null;
    },
    readText: async (path) =>
      logs[path] ??
      (path.endsWith('/MCS27-18/progress.md')
        ? '---\ndocs: [~/.ai/Knowledge/zespri/estimate.md]\n---\n'
        : null),
    list: async (dir) => {
      if (dir === '/h/.ai/Tickets')
        return [
          { name: '_sessions', isDir: true },
          { name: 'Zespri', isDir: true },
        ];
      if (dir === '/h/.ai/Tickets/Zespri/MCS27-18')
        return ['progress.md', 'handover-app.md', 'handover-app.prev.md', 'raw.json'].map(
          (name) => ({ name, isDir: false }),
        );
      return [];
    },
    walk: async (dir) => files.filter((f) => f.startsWith(`${dir}/`)),
    exists: async (path) => exists.has(path),
    launch: vi.fn(async () => true),
  };
};

describe('createDocs', () => {
  const files = [
    '/h/.ai/Tickets/Zespri/MCS27-18/progress.md',
    '/h/.ai/Knowledge/zespri/estimate.md',
    '/h/.ai/Tickets/_sessions/app--fix_MCS27-18-x.md',
    '/r/app/README.md',
    '/h/.ai/Knowledge/k.md',
  ];

  it('gathers own, ticket, handover and repo docs', async () => {
    const docs = createDocs({ home: HOME, vscode: CODE, probes: probes(files) });
    const groups = await docs.list(
      record({ docs: [{ path: '/h/.ai/Knowledge/k.md', kind: 'wrote', at: 1 }] }),
    );
    expect(groups.map((g) => [g.title, g.items.map((i) => i.path)])).toEqual([
      ['Written by this session', ['/h/.ai/Knowledge/k.md']],
      [
        'Ticket documents',
        [
          '/h/.ai/Tickets/Zespri/MCS27-18/progress.md',
          '/h/.ai/Tickets/Zespri/MCS27-18/handover-app.md',
          '/h/.ai/Knowledge/zespri/estimate.md',
        ],
      ],
      ['Handover for this branch', ['/h/.ai/Tickets/_sessions/app--fix_MCS27-18-x.md']],
      ['Changed in the repo (uncommitted)', ['/r/app/README.md']],
    ]);
  });

  // Risk: the page asks VS Code to open an arbitrary file.
  it('opens only paths it listed for that session, ~/.ai docs inside the ~/.ai window', async () => {
    const p = probes(files);
    const docs = createDocs({ home: HOME, vscode: CODE, probes: p });
    expect(await docs.open('s1', '/h/.ai/Knowledge/zespri/estimate.md')).toBe('not-listed');
    await docs.list(record());
    expect(await docs.open('s1', '/etc/passwd')).toBe('not-listed');
    expect(await docs.open('other', '/h/.ai/Knowledge/zespri/estimate.md')).toBe('not-listed');
    expect(await docs.open('s1', '/h/.ai/Knowledge/zespri/estimate.md')).toBe('opened');
    expect(await docs.open('s1', '/r/app/README.md')).toBe('opened');
    expect(p.launch.mock.calls).toEqual([
      [CODE, ['/h/.ai', '/h/.ai/Knowledge/zespri/estimate.md']],
      [CODE, ['/r/app/README.md']],
    ]);
  });

  it('reports a file deleted since listing, or VS Code not installed', async () => {
    const present = new Set([...files, CODE]);
    const p = { ...probes(files), exists: async (path: string) => present.has(path) };
    const docs = createDocs({ home: HOME, vscode: CODE, probes: p });
    await docs.list(record());
    present.delete('/r/app/README.md');
    expect(await docs.open('s1', '/r/app/README.md')).toBe('missing');
    present.delete(CODE);
    expect(await docs.open('s1', '/h/.ai/Knowledge/zespri/estimate.md')).toBe('no-vscode');
  });

  it('finds docs named after, or mentioning, a ticket id taken from the title (no git, no ticket folder)', async () => {
    const knowledge = [
      '/h/.ai/harness/backups/old/mcs27-18-copy.md',
      '/h/.ai/Knowledge/projects/mcs27-18-prod-retest-fail-2026-11-26.md',
      '/h/.ai/Knowledge/sessions/triage.md',
      '/h/.ai/Knowledge/other.md',
    ];
    const p = probes(knowledge);
    const readText = async (path: string) =>
      path.endsWith('triage.md')
        ? 'Triage for MCS27-18 in PRD'
        : path.endsWith('other.md')
          ? 'unrelated'
          : null;
    const docs = createDocs({
      home: HOME,
      vscode: CODE,
      probes: { ...p, git: async () => null, readText, list: async () => [] },
    });
    const groups = await docs.list(
      record({ cwd: '/h/.copilot', ticket: '', branch: '', title: 'MCS27-18' }),
    );
    expect(groups.map((g) => [g.title, g.items.map((i) => i.path)])).toEqual([
      [
        'Named after the ticket',
        ['/h/.ai/Knowledge/projects/mcs27-18-prod-retest-fail-2026-11-26.md'],
      ],
      ['Mentioning the ticket', ['/h/.ai/Knowledge/sessions/triage.md']],
    ]);
    expect(await docs.open('s1', '/h/.ai/Knowledge/sessions/triage.md')).toBe('opened');
  });

  it('never looks for a ticket id that could escape the Tickets folder', async () => {
    const p = probes(files);
    const list = vi.fn(p.list);
    await createDocs({ home: HOME, vscode: CODE, probes: { ...p, list } }).list(
      record({ ticket: '../x', branch: 'main', title: '' }),
    );
    expect(list).not.toHaveBeenCalled();
  });
});

describe('backfill from the session log', () => {
  const ID = '95080b16-e338-4860-b431-222ef96adb3b';
  const LOG = `/h/.copilot/session-state/${ID}/events.jsonl`;
  const start = (toolName: string, args: object, timestamp = '2026-12-01T00:00:00Z') =>
    JSON.stringify({
      type: 'tool.execution_start',
      timestamp,
      data: { toolName, arguments: args },
    });

  it('lists notes written before the hook watched, deduped through symlinks, notes only', async () => {
    const log = [
      start('create', { path: '/h/.ai/Knowledge/zespri/Zespri/email.md' }),
      start(
        'brain-knowledge_add',
        { category: 'project', name: 'node-22' },
        '2026-12-01T00:05:00Z',
      ),
      start('edit', { path: '/h/.copilot/knowledge/projects/node-22.md' }),
      start('view', { path: '/h/.copilot/skills/x/SKILL.md' }),
      start('create', { path: '/h/.ai/Knowledge/zespri/gone.md' }),
    ].join('\n');
    const files = [
      '/h/.ai/Knowledge/zespri/Zespri/email.md',
      '/h/.ai/Knowledge/projects/node-22.md',
      '/h/.copilot/skills/x/SKILL.md',
    ];
    const p = probes(files, { [LOG]: log });
    p.walk = async (dir) =>
      dir === '/h/.ai/Knowledge' ? ['/h/.ai/Knowledge/projects/node-22.md'] : [];
    const docs = createDocs({ home: HOME, probes: p, vscode: CODE });
    const groups = await docs.list(
      record({ agent: 'copilot', sessionId: ID, ticket: '', branch: '', cwd: '/h' }),
    );
    const list = groups.flatMap((group) => group.items);
    const wrote = list.filter((d) => d.kind === 'wrote').map((d) => d.path);
    expect(wrote.sort()).toEqual([
      '/h/.ai/Knowledge/projects/node-22.md',
      '/h/.ai/Knowledge/zespri/Zespri/email.md',
    ]);
    expect(list.some((d) => d.path.includes('SKILL.md') || d.path.includes('gone.md'))).toBe(false);
    // Backfilled docs can be opened like any listed doc.
    expect(await docs.open(ID, '/h/.ai/Knowledge/zespri/Zespri/email.md')).toBe('opened');
  });

  it('ignores logs for ids that are not session ids', async () => {
    const p = probes([], {
      '/h/.copilot/session-state/../x/events.jsonl': start('create', {
        path: '/h/.ai/Knowledge/zespri/a.md',
      }),
    });
    const docs = createDocs({ home: HOME, probes: p, vscode: CODE });
    const groups = await docs.list(
      record({ agent: 'copilot', sessionId: '../x', ticket: '', branch: '' }),
    );
    expect(
      groups.flatMap((group) => group.items).some((d) => d.path === '/h/.ai/Knowledge/zespri/a.md'),
    ).toBe(false);
  });
});

describe('after a reorganisation (Knowledge/_meta/moves.json)', () => {
  const ID = '95080b16-e338-4860-b431-222ef96adb3b';
  const PARENT = '11111111-2222-4333-8444-555555555555';
  const MOVES = '/h/.ai/Knowledge/_meta/moves.json';
  const movesJson = JSON.stringify({
    moves: { 'docs/Zespri': 'Knowledge/zespri', 'Knowledge/projects/nexus': 'Knowledge/nexus' },
  });
  const created = (path: string) =>
    JSON.stringify({
      type: 'tool.execution_start',
      timestamp: '2026-12-01T00:00:00Z',
      data: { toolName: 'create', arguments: { path } },
    });

  it('AC8: lists an old log path at its new place, and flags a hook path that is gone', async () => {
    const LOG = `/h/.copilot/session-state/${ID}/events.jsonl`;
    const p = probes(['/h/.ai/Knowledge/zespri/email.md', MOVES], {
      [LOG]: created('/h/.ai/docs/Zespri/email.md'),
      [MOVES]: movesJson,
    });
    const docs = createDocs({ home: HOME, probes: p, vscode: CODE });
    const groups = await docs.list(
      record({
        agent: 'copilot',
        sessionId: ID,
        ticket: '',
        branch: '',
        cwd: '/h',
        docs: [{ path: '/h/.ai/Knowledge/deleted.md', kind: 'read', at: 1 }],
      }),
    );
    const items = groups.flatMap((g) => g.items);
    expect(items.find((i) => i.kind === 'wrote')?.path).toBe('/h/.ai/Knowledge/zespri/email.md');
    expect(items.find((i) => i.path === '/h/.ai/Knowledge/deleted.md')?.missing).toBe(true);
    expect(await docs.open(ID, '/h/.ai/Knowledge/deleted.md')).toBe('missing');
  });

  it('AC9: shows parent docs from a closed ancestor’s log, and redirects old progress.md links', async () => {
    const PLOG = `/h/.snowflake/cortex/conversations/${PARENT}.history.jsonl`;
    const p = probes(
      [
        '/h/.ai/Tickets/Zespri/MCS27-18/progress.md',
        '/h/.ai/Knowledge/nexus/plan.md',
        '/h/.ai/Knowledge/zespri/estimate.md',
        MOVES,
      ],
      { [PLOG]: '', [MOVES]: movesJson },
    );
    const read = p.readText;
    p.readText = async (path) =>
      path.endsWith('/MCS27-18/progress.md')
        ? '---\ndocs: [~/.ai/docs/Zespri/estimate.md]\n---\n'
        : read(path);
    const docs = createDocs({ home: HOME, probes: p, vscode: CODE });
    const groups = await docs.list(record(), {
      parents: [
        {
          sessionId: PARENT,
          agent: 'cortex',
          title: 'Nexus Enhancement',
          docs: [{ path: '/h/.ai/Knowledge/projects/nexus/plan.md', kind: 'wrote', at: 1 }],
        },
      ],
      siblings: [],
    });
    const byTitle = Object.fromEntries(groups.map((g) => [g.title, g.items]));
    expect(byTitle['From the parent chain']?.map((i) => [i.path, i.via])).toEqual([
      ['/h/.ai/Knowledge/nexus/plan.md', 'Nexus Enhancement'],
    ]);
    expect(byTitle['Ticket documents']?.map((i) => i.path)).toContain(
      '/h/.ai/Knowledge/zespri/estimate.md',
    );
  });

  it('AC-C6: lists docs written by live linked sessions only, never unlinked or closed ones', async () => {
    const ME = '11111111-1111-1111-1111-111111111111';
    const Y = '22222222-2222-2222-2222-222222222222';
    const GONE = '33333333-3333-3333-3333-333333333333';
    const Z = '44444444-4444-4444-4444-444444444444';
    const session = (id: string, title: string, path: string) =>
      JSON.stringify({
        sessionId: id,
        state: 'thinking',
        title,
        docs: [
          { path, kind: 'wrote', at: 1 },
          { path: `${path}.read.md`, kind: 'read', at: 2 },
        ],
      });
    const nexus: Record<string, string> = {
      '/n/links.json': JSON.stringify({ [ME]: [Y, GONE, '../etc'], [Z]: [] }),
      [`/n/sessions/${Y}.json`]: session(Y, 'Sibling', '/h/.ai/Knowledge/theirs.md'),
      [`/n/sessions/${Z}.json`]: session(Z, 'Unlinked', '/h/.ai/Knowledge/z.md'),
    };
    const base = probes([]);
    const p = { ...base, readText: async (path: string) => nexus[path] ?? base.readText(path) };
    const docs = createDocs({ home: HOME, nexusHome: '/n', vscode: CODE, probes: p });
    const groups = await docs.list(record({ sessionId: ME }));
    const linked = groups.filter((g) => g.title.startsWith('From linked'));
    expect(linked.map((g) => [g.title, g.items.map((i) => i.path)])).toEqual([
      ['From linked: Sibling', ['/h/.ai/Knowledge/theirs.md']],
    ]);
    expect(await docs.open(ME, '/h/.ai/Knowledge/theirs.md')).toBe('missing');
    expect(await docs.open(ME, '/h/.ai/Knowledge/z.md')).toBe('not-listed');
    // QA-011: a linked record naming a doc outside ~/.ai never lists it, so it can't be opened from here.
    nexus[`/n/sessions/${Y}.json`] = session(Y, 'Sibling', '/etc/secret.md');
    const outside = await docs.list(record({ sessionId: ME }));
    expect(outside.flatMap((g) => g.items).some((i) => i.path === '/etc/secret.md')).toBe(false);
    expect(await docs.open(ME, '/etc/secret.md')).toBe('not-listed');
    nexus['/n/links.json'] = 'not json';
    expect(
      (await docs.list(record({ sessionId: ME }))).some((g) => g.title.startsWith('From')),
    ).toBe(false);
  });
});

describe('linked sessions after a reorganisation', () => {
  const ME = '11111111-1111-1111-1111-111111111111';
  const Y = '22222222-2222-2222-2222-222222222222';
  const MOVES = '/h/.ai/Knowledge/_meta/moves.json';
  const run = async (moves: Record<string, string>, path: string) => {
    const files: Record<string, string> = {
      '/n/links.json': JSON.stringify({ [ME]: [Y] }),
      [`/n/sessions/${Y}.json`]: JSON.stringify({
        sessionId: Y,
        state: 'thinking',
        title: 'Sibling',
        docs: [{ path, kind: 'wrote', at: 1 }],
      }),
      [MOVES]: JSON.stringify({ moves }),
    };
    const base = probes([]);
    const p = { ...base, readText: async (f: string) => files[f] ?? base.readText(f) };
    const docs = createDocs({ home: HOME, nexusHome: '/n', vscode: CODE, probes: p });
    const groups = await docs.list(record({ sessionId: ME }));
    return groups.filter((g) => g.title.startsWith('From linked')).flatMap((g) => g.items);
  };

  it('AC-C6: a linked doc recorded under its old path shows at the moved path', async () => {
    const items = await run({ docs: 'Knowledge' }, '/h/.ai/docs/nexus/plan.md');
    expect(items.map((i) => i.path)).toEqual(['/h/.ai/Knowledge/nexus/plan.md']);
  });

  it('AC-C6: an unsafe move entry is ignored, so a linked doc stays inside ~/.ai', async () => {
    const items = await run({ 'Knowledge/x': '../../etc' }, '/h/.ai/Knowledge/x/secret.md');
    expect(items.map((i) => i.path)).toEqual(['/h/.ai/Knowledge/x/secret.md']);
  });
});

describe('QA hardening', () => {
  const MOVES = '/h/.ai/Knowledge/_meta/moves.json';
  const movesJson = JSON.stringify({ moves: { 'Knowledge/projects/nexus': 'Knowledge/nexus' } });

  it('AC10: lists Knowledge/<topic>/tickets/<ID>/ (nested too) as ticket documents', async () => {
    const files = [
      '/h/.ai/Knowledge/zespri/tickets/MCS27-18/plan.md',
      '/h/.ai/Knowledge/zespri/tickets/MCS27-18/proof/index.md',
    ];
    const p = probes(files);
    const list = p.list;
    p.list = async (dir) =>
      dir === '/h/.ai/Knowledge'
        ? [
            { name: 'zespri', isDir: true },
            { name: '_archive', isDir: true },
          ]
        : list(dir);
    const groups = await createDocs({ home: HOME, probes: p, vscode: CODE }).list(record());
    expect(groups.find((g) => g.title === 'Ticket documents')?.items.map((i) => i.path)).toEqual(
      expect.arrayContaining(files),
    );
  });

  it('AC11: redirects an old path recorded through the ~/.copilot/knowledge alias', async () => {
    const p = probes(['/h/.ai/Knowledge/nexus/plan.md', MOVES], { [MOVES]: movesJson });
    const groups = await createDocs({ home: HOME, probes: p, vscode: CODE }).list(
      record({
        ticket: '',
        branch: '',
        cwd: '',
        docs: [{ path: '/h/.copilot/knowledge/projects/nexus/plan.md', kind: 'wrote', at: 1 }],
      }),
    );
    expect(groups[0]?.items.map((i) => [i.path, i.missing])).toEqual([
      ['/h/.ai/Knowledge/nexus/plan.md', undefined],
    ]);
  });

  // Risk: a progress.md link asks VS Code to open an arbitrary file on the machine.
  it('AC12: keeps progress.md links inside the note areas', async () => {
    const p = probes(['/h/.ai/Tickets/Zespri/MCS27-18/progress.md', '/Users/x/secret.md']);
    const read = p.readText;
    p.readText = async (path) =>
      path.endsWith('/MCS27-18/progress.md')
        ? '---\ndocs: [/Users/x/secret.md, ~/.ai/Knowledge/../../x/secret.md]\n---\n'
        : read(path);
    const docs = createDocs({ home: HOME, probes: p, vscode: CODE });
    const groups = await docs.list(record());
    expect(groups.flatMap((g) => g.items).some((i) => i.path.includes('secret'))).toBe(false);
    expect(await docs.open('s1', '/Users/x/secret.md')).toBe('not-listed');
  });

  it('AC13: never flags a path that escapes ~/.ai as missing', async () => {
    const groups = await createDocs({ home: HOME, probes: probes([]), vscode: CODE }).list(
      record({
        ticket: '',
        branch: '',
        cwd: '',
        docs: [{ path: '/h/.ai/Knowledge/../../etc/x.md', kind: 'read', at: 1 }],
      }),
    );
    expect(groups).toEqual([]);
  });

  it('AC14: reads at most 12 family logs per popup', async () => {
    const p = probes([]);
    const mtime = vi.fn(async (_path: string): Promise<number | null> => null);
    p.mtime = mtime;
    const ids = Array.from(
      { length: 30 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    await createDocs({ home: HOME, probes: p, vscode: CODE }).list(record({ cwd: '' }), {
      parents: [],
      siblings: ids.map((sessionId) => ({ sessionId, agent: 'cortex', title: '' })),
    });
    const logReads = mtime.mock.calls.filter(([path]) => String(path).includes('conversations'));
    expect(logReads).toHaveLength(12);
  });
});
