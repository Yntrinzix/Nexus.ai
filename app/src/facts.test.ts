import { describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from './core/record';
import { createFacts, type FactsProbes } from './facts';

const NOW = new Date(2026, 10, 30, 12, 0).getTime();
const HOME = '/h';
const VERIFY = '/h/.local/bin/verify';

const record = (sessionId: string, cwd: string, ticket = ''): SessionRecord => ({
  agent: 'copilot',
  sessionId,
  cwd,
  repo: '',
  branch: '',
  ticket,
  title: '',
  state: 'idle',
  waitingFor: '',
  tty: '',
  termSessionId: '',
  started: 0,
  updated: 0,
});

const probes = (): FactsProbes & { run: ReturnType<typeof vi.fn> } => ({
  run: vi.fn(async (command: string, args: string[], cwd: string) => {
    if (cwd.startsWith('/plain')) return null;
    if (args[0] === 'rev-parse') return '/r/app\n';
    if (args[0] === 'status') return ' M a.ts\n?? b.ts\n';
    if (args[0] === 'rev-list') return '1\n';
    if (command === VERIFY) return 'verified: 2026-11-30 11:30 app abc exit 0 (x)\n';
    return null;
  }),
  readText: async (path) =>
    path === '/h/.ai/Tickets/Zespri/MCS27-18/progress.md'
      ? '---\nid: MCS27-18\nstate: in-progress\nnext: fix test\nupdated: 2026-11-29\n---\n'
      : null,
  listDirs: async () => ['Other', 'Zespri'],
});

describe('createFacts', () => {
  it('AC13: asks verify --which only when unverified, and records a missing check', async () => {
    for (const [which, expected] of [
      ['command: x\n', true],
      [null, false],
    ] as const) {
      const p = probes();
      p.run.mockImplementation(async (command: string, args: string[]) => {
        if (args[0] === 'rev-parse') return '/r/app\n';
        if (args[0] === 'status') return '';
        if (args[0] === 'rev-list') return '0\n';
        if (command === VERIFY && args[0] === '--status') return null;
        if (command === VERIFY && args[0] === '--which') return which;
        return null;
      });
      const facts = await createFacts({ home: HOME, verify: VERIFY, probes: p }).scan(
        [record('a', '/r/app')],
        NOW,
      );
      expect(facts.get('a')?.hasVerifyCheck).toBe(expected);
    }
    const p = probes();
    await createFacts({ home: HOME, verify: VERIFY, probes: p }).scan([record('a', '/r/app')], NOW);
    expect(p.run.mock.calls.some(([, args]) => args[0] === '--which')).toBe(false);
  });

  it('reads family alerts from NEXUS_HOME/alerts/<id>.json, only for safe session ids', async () => {
    const p = probes();
    const id = '0a1b2c3d-0000-4000-8000-00000000abcd';
    const readText = vi.fn(async (path: string) =>
      path === `/n/alerts/${id}.json` ? '{"links":[{"text":"Linked: X"}]}' : null,
    );
    const facts = await createFacts({
      home: HOME,
      nexusHome: '/n',
      verify: VERIFY,
      probes: { ...p, readText },
    }).scan([record(id, '/plain'), record('../../etc', '/plain')], NOW);
    expect(facts.get(id)?.alerts).toEqual([{ source: 'links', level: 'info', text: 'Linked: X' }]);
    expect(facts.get('../../etc')?.alerts).toBeUndefined();
    expect(readText.mock.calls.some(([path]) => String(path).includes('..'))).toBe(false);
  });

  it('reports git, verify and ticket facts per session', async () => {
    const p = probes();
    const facts = await createFacts({ home: HOME, verify: VERIFY, probes: p }).scan(
      [record('a', '/r/app/src', 'MCS27-18')],
      NOW,
    );
    expect(facts.get('a')).toEqual({
      uncommitted: 2,
      unpushed: 1,
      verifiedAt: new Date(2026, 10, 30, 11, 30).getTime(),
      inRepo: true,
      hasVerifyCheck: true,
      ticket: {
        id: 'MCS27-18',
        state: 'in-progress',
        next: 'fix test',
        blockedOn: '',
        updated: '2026-11-29',
        stale: false,
      },
      context: null,
    });
    expect(p.run).toHaveBeenCalledWith(VERIFY, ['--status'], '/r/app');
  });

  it('probes a shared checkout once for many sessions', async () => {
    const p = probes();
    await createFacts({ home: HOME, verify: VERIFY, probes: p }).scan(
      [record('a', '/r/app'), record('b', '/r/app')],
      NOW,
    );
    expect(p.run.mock.calls.filter(([, args]) => args[0] === 'status')).toHaveLength(1);
  });

  it('marks folders outside git as not a repo, and unknown tickets as null', async () => {
    const facts = await createFacts({ home: HOME, verify: VERIFY, probes: probes() }).scan(
      [record('a', '/plain/dir', 'NOPE-1'), record('b', '', '')],
      NOW,
    );
    expect(facts.get('a')).toEqual({
      uncommitted: null,
      unpushed: null,
      verifiedAt: null,
      inRepo: false,
      ticket: null,
      context: null,
    });
    expect(facts.has('b')).toBe(false);
  });

  it('reads Cortex context from its header and Copilot compactions from workspace.yaml', async () => {
    const cortexId = '125ef8fc-afd7-487f-8a01-d9c8e09ab86c';
    const copilotId = '6c7feba9-9358-4f3b-9969-46a328e09040';
    const p = probes();
    const files: Record<string, string> = {
      [`/h/.snowflake/cortex/conversations/${cortexId}.json`]: JSON.stringify({
        session_break_context_usage: { input_tokens: 720_000, context_window: 1_000_000 },
      }),
      [`/h/.copilot/session-state/${copilotId}/workspace.yaml`]: 'name: x\nsummary_count: 2\n',
    };
    const readText = async (path: string) => files[path] ?? (await p.readText(path));
    const cortex = { ...record(cortexId, '/r/app'), agent: 'cortex' };
    const copilot = record(copilotId, '/r/app');
    const facts = await createFacts({
      home: HOME,
      verify: VERIFY,
      probes: { ...p, readText },
    }).scan([cortex, copilot, record('proc-cortex-9', '/r/app')], NOW);
    expect(facts.get(cortexId)?.context).toEqual({
      kind: 'tokens',
      used: 720_000,
      window: 1_000_000,
      percent: 72,
    });
    expect(facts.get(copilotId)?.context).toEqual({ kind: 'compactions', count: 2 });
    expect(facts.get('proc-cortex-9')?.context).toBeNull();
  });

  it('never looks up a ticket id that could escape the Tickets folder', async () => {
    const p = probes();
    const readText = vi.fn(p.readText);
    await createFacts({ home: HOME, verify: VERIFY, probes: { ...p, readText } }).scan(
      [record('a', '/r/app', '../../etc')],
      NOW,
    );
    expect(readText).not.toHaveBeenCalled();
  });
});
