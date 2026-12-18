import { describe, expect, it } from 'vitest';
import {
  agentKind,
  copilotSessionId,
  findAgents,
  guessCortexConversation,
  mergeRecords,
  parseCortexConversation,
  parseLsof,
  parsePs,
  parseWorkspaceYaml,
  processRecord,
  resumeCommand,
} from './discover';
import type { SessionRecord } from './record';

const ID_A = '125ef8fc-afd7-487f-8a01-d9c8e09ab86c';
const ID_B = '6c7feba9-9358-4f3b-9969-46a328e09040';
const CORTEX = '/Users/a/.local/share/cortex/1.2.45+061229.2a20c0482251/cortex';

const ps = (rows: [number, number, string, string, string][]) =>
  rows
    .map(([pid, ppid, tty, lstart, command]) => `${pid} ${ppid} ${tty} ${lstart} ${command}`)
    .join('\n');

const T = 'Mon Nov 16 09:04:01 2026';

const record = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  agent: 'copilot',
  sessionId: ID_B,
  cwd: '/r',
  repo: 'r',
  branch: '',
  ticket: '',
  title: '',
  state: 'idle',
  waitingFor: '',
  tty: '/dev/ttys001',
  termSessionId: '',
  started: 0,
  updated: 0,
  ...overrides,
});

describe('parsePs', () => {
  it('parses LC_ALL=C rows and maps ?? to no tty', () => {
    const [proc, detached] = parsePs(
      ps([
        [17335, 16955, 'ttys001', 'Thu Nov 26 09:22:48 2026', 'copilot'],
        [60697, 60693, '??', T, '/Applications/Code Helper --flag'],
      ]),
    );
    expect(proc).toMatchObject({ pid: 17335, ppid: 16955, tty: 'ttys001', argv: ['copilot'] });
    expect(proc?.started).toBe(new Date(2026, 10, 26, 9, 22, 48).getTime());
    expect(detached?.tty).toBe('');
  });

  it('skips headers, blanks and unparseable start times', () => {
    expect(
      parsePs('  PID PPID TT STARTED COMMAND\n\n1 0 ?? Thu 26 Nov 09:22:48 2026 launchd'),
    ).toEqual([]);
  });
});

describe('agentKind', () => {
  it.each([
    [['copilot'], 'copilot'],
    [['cortex', 'Read and follow'], 'cortex'],
    [[CORTEX, '--resume', ID_A], 'cortex'],
    [['copilot', '-p', 'review'], null],
    [['cortex', '--print', 'x'], null],
    [['node', '/x/azmcp'], null],
    [['/usr/bin/python3', '/x/hooks/status.py'], null],
    [[], null],
  ])('%j → %s', (argv, kind) => expect(agentKind(argv)).toBe(kind));
});

describe('findAgents', () => {
  it('collapses launcher → binary → nested --resume to one session on the outer tab', () => {
    const agents = findAgents(
      parsePs(
        ps([
          [95741, 1, 'ttys008', T, 'login -pf a'],
          [96116, 95741, 'ttys008', T, 'cortex'],
          [96138, 96116, 'ttys008', T, CORTEX],
          [87759, 96138, 'ttys008', T, `${CORTEX} --resume ${ID_A}`],
          [87777, 87759, 'ttys008', T, `${CORTEX} --resume ${ID_A}`],
          [87800, 87777, '??', T, 'node /x/mcp-server'],
        ]),
      ),
    );
    expect(agents).toEqual([
      expect.objectContaining({ kind: 'cortex', pid: 87777, tty: '/dev/ttys008', resumeId: ID_A }),
    ]);
  });

  it('uses the outermost tty when a wrapper runs the agent on an inner pty', () => {
    const [agent] = findAgents(
      parsePs(
        ps([
          [10, 1, 'ttys017', T, 'kiro-cli-term'],
          [11, 10, 'ttys018', T, 'copilot'],
        ]),
      ),
    );
    expect(agent?.tty).toBe('/dev/ttys017');
  });

  it('reads --resume=<id> and ignores a malformed id', () => {
    const agents = findAgents(
      parsePs(
        ps([
          [20, 1, 'ttys002', T, `copilot --resume=${ID_B}`],
          [21, 1, 'ttys003', T, 'copilot --resume ../../etc'],
        ]),
      ),
    );
    expect(agents.map((agent) => agent.resumeId)).toEqual([ID_B, '']);
  });

  it('drops agents with no tty anywhere in the chain', () => {
    expect(findAgents(parsePs(ps([[30, 1, '??', T, 'copilot']])))).toEqual([]);
  });

  it('survives a parent cycle', () => {
    expect(
      findAgents(
        parsePs(
          ps([
            [40, 41, 'ttys004', T, 'copilot'],
            [41, 40, 'ttys005', T, 'zsh'],
          ]),
        ),
      ),
    ).toHaveLength(1);
  });
});

describe('lsof and Copilot session', () => {
  it('finds the cwd and the session-state id', () => {
    const { cwd, files } = parseLsof(
      `p17335\nfcwd\nn/Users/a/repo\nftxt\nn/usr/bin/node\nf12\nn/Users/a/.copilot/session-state/${ID_B}/inuse.17335.lock\n`,
    );
    expect(cwd).toBe('/Users/a/repo');
    expect(copilotSessionId(files)).toBe(ID_B);
  });

  it('returns no id when nothing under session-state is open', () => {
    expect(copilotSessionId(['/Users/a/.copilot/session-state/not-an-id/x'])).toBe('');
  });
});

describe('parseWorkspaceYaml', () => {
  it('keeps the first line of a |- block (the [ \\t]* gotcha)', () => {
    const yaml = `id: ${ID_B}\ncwd: /Users/a/repo\nname: |-\n  Fix the login\n  redirect loop\nbranch: fix/login\ngit_root: /Users/a/repo\n`;
    expect(parseWorkspaceYaml(yaml)).toEqual({
      title: 'Fix the login\nredirect loop',
      cwd: '/Users/a/repo',
      branch: 'fix/login',
      gitRoot: '/Users/a/repo',
    });
  });

  it('reads plain and quoted scalars and ignores nested keys', () => {
    const yaml = "name: 'Check Chrome'\ncwd: /x\nwarning:\n  message: 'nested'\n";
    expect(parseWorkspaceYaml(yaml)).toMatchObject({
      title: 'Check Chrome',
      cwd: '/x',
      branch: '',
    });
  });
});

describe('Cortex conversations', () => {
  const header = (overrides: Record<string, unknown>) =>
    JSON.stringify({
      session_id: ID_A,
      title: 'Restyle',
      working_directory: '/r',
      git_root: '/r',
      git_branch: 'main',
      created_at: '2026-11-29T23:40:18.580Z',
      session_type: 'main',
      ...overrides,
    });

  it('parses a main conversation header', () => {
    expect(parseCortexConversation(header({}))).toMatchObject({
      id: ID_A,
      title: 'Restyle',
      cwd: '/r',
      branch: 'main',
      created: Date.parse('2026-11-29T23:40:18.580Z'),
    });
  });

  it.each([
    ['sub-agent title', header({ title: 'Chat for session: x' })],
    ['non-main type', header({ session_type: 'subagent' })],
    ['bad id', header({ session_id: '../x' })],
    ['bad json', '{'],
    ['not an object', 'null'],
  ])('rejects %s', (_name, input) => expect(parseCortexConversation(input)).toBeNull());

  const conv = (id: string, cwd: string, created: number) => ({
    id,
    title: id,
    cwd,
    branch: '',
    gitRoot: '',
    created,
  });

  it('guesses the nearest conversation in the same cwd created after start', () => {
    const conversations = [
      conv('late', '/r', 5000_000),
      conv('near', '/r', 1030_000),
      conv('before', '/r', 900_000),
      conv('other', '/x', 1000_000),
    ];
    expect(guessCortexConversation('/r', 1000_000, conversations, new Set())?.id).toBe('near');
    expect(guessCortexConversation('/r', 1000_000, conversations, new Set(['near']))?.id).toBe(
      'late',
    );
  });

  it('allows slack for a conversation created just before the process start', () => {
    expect(guessCortexConversation('/r', 1000_000, [conv('a', '/r', 950_000)], new Set())?.id).toBe(
      'a',
    );
  });

  it('has no guess without a cwd or candidates', () => {
    expect(guessCortexConversation('', 0, [conv('a', '', 0)], new Set())).toBeNull();
    expect(guessCortexConversation('/r', 0, [], new Set())).toBeNull();
  });
});

describe('processRecord', () => {
  const agent = {
    kind: 'copilot' as const,
    pid: 17335,
    started: 5,
    tty: '/dev/ttys001',
    resumeId: '',
  };

  it('builds an idle, process-sourced record from a linked session', () => {
    const result = processRecord(
      agent,
      { id: ID_B, title: 'T', cwd: '/a/repo', branch: 'b', gitRoot: '/a/repo/', guess: false },
      '/ignored',
    );
    expect(result).toMatchObject({
      sessionId: ID_B,
      repo: 'repo',
      title: 'T',
      state: 'idle',
      source: 'process',
      pid: 17335,
      tty: '/dev/ttys001',
      updated: 5,
    });
    expect(result.linkGuess).toBeUndefined();
  });

  it('falls back to a pid id and the process cwd when unlinked', () => {
    expect(processRecord(agent, null, '/a/nexus')).toMatchObject({
      sessionId: 'proc-copilot-17335',
      repo: 'nexus',
      title: '',
    });
  });

  it('marks best guesses', () => {
    const linked = { id: ID_A, title: '', cwd: '/r', branch: '', gitRoot: '', guess: true };
    expect(processRecord({ ...agent, kind: 'cortex' }, linked, '').linkGuess).toBe(true);
  });
});

describe('mergeRecords', () => {
  it('lets the hook record win by id and by tab, and keeps the rest', () => {
    const hooked = [record({ sessionId: ID_B, tty: '/dev/ttys001' })];
    const discovered = [
      record({ sessionId: ID_B, tty: '/dev/ttys001', source: 'process' }),
      record({ sessionId: ID_A, tty: '/dev/ttys001', source: 'process' }),
      record({ sessionId: 'proc-cortex-9', tty: '/dev/ttys008', source: 'process' }),
    ];
    expect(mergeRecords(hooked, discovered, new Set()).map((r) => r.sessionId)).toEqual([
      ID_B,
      'proc-cortex-9',
    ]);
  });

  it('does not let a gone hook record hide a live process in the same tab', () => {
    const hooked = [record({ sessionId: 'old', tty: '/dev/ttys001' })];
    const discovered = [record({ sessionId: ID_A, tty: '/dev/ttys001', source: 'process' })];
    expect(mergeRecords(hooked, discovered, new Set(['old']))).toHaveLength(2);
  });

  it('AC21: a process for a hooked pid is that session, even with no tab and a different guessed id', () => {
    const hooked = [record({ agent: 'cortex', sessionId: ID_B, tty: '', pid: 100 })];
    const discovered = [
      record({
        agent: 'cortex',
        sessionId: 'proc-cortex-100',
        tty: '/dev/ttys030',
        pid: 100,
        source: 'process',
      }),
    ];
    const merged = mergeRecords(hooked, discovered, new Set());
    expect(merged.map((r) => r.sessionId)).toEqual([ID_B]);
    expect(merged[0]).toMatchObject({ running: true, tty: '/dev/ttys030' });
  });

  it('AC21: the same pid under another agent, or a gone hook record, is not folded in', () => {
    const discovered = [
      record({ agent: 'cortex', sessionId: 'proc-cortex-100', pid: 100, tty: '/dev/ttys9' }),
    ];
    const other = [record({ agent: 'copilot', sessionId: ID_B, tty: '', pid: 100 })];
    expect(mergeRecords(other, discovered, new Set())).toHaveLength(2);
    const gone = [record({ agent: 'cortex', sessionId: ID_B, tty: '', pid: 100 })];
    expect(mergeRecords(gone, discovered, new Set([ID_B]))).toHaveLength(2);
  });

  it('AC20: a hooked session with a running process is marked running and takes its real tab', () => {
    const hooked = [
      record({ sessionId: ID_B, tty: '/dev/ttys002' }),
      record({ sessionId: ID_A, tty: '/dev/ttys004' }),
    ];
    const discovered = [record({ sessionId: ID_B, tty: '/dev/ttys003', source: 'process' })];
    const [b, a] = mergeRecords(hooked, discovered, new Set());
    expect(b).toMatchObject({ sessionId: ID_B, running: true, tty: '/dev/ttys003' });
    expect(a?.running).toBeUndefined();
    expect(a?.tty).toBe('/dev/ttys004');
  });

  it('AC20: the corrected tab frees the old one for the process actually in it', () => {
    const hooked = [record({ sessionId: ID_B, tty: '/dev/ttys002' })];
    const discovered = [
      record({ sessionId: ID_B, tty: '/dev/ttys003', source: 'process' }),
      record({ sessionId: 'proc-copilot-7', tty: '/dev/ttys002', source: 'process' }),
    ];
    expect(mergeRecords(hooked, discovered, new Set()).map((r) => r.sessionId)).toEqual([
      ID_B,
      'proc-copilot-7',
    ]);
  });
});

describe('resumeCommand', () => {
  it.each([
    ['copilot', `copilot --resume=${ID_B}`],
    ['cortex', `cortex --resume ${ID_B}`],
    ['kiro', ''],
  ])('%s', (agent, command) => expect(resumeCommand(agent, ID_B)).toBe(command));
});
