import { describe, expect, it, vi } from 'vitest';
import { createDiscovery, type DiscoveryProbes } from './discovery';

const HOME = '/h';
const COPILOT_ID = '6c7feba9-9358-4f3b-9969-46a328e09040';
const OLD_ID = '11111111-1111-4111-8111-111111111111';
const NEW_ID = '22222222-2222-4222-8222-222222222222';
const T1 = 'Mon Nov 16 09:04:01 2026';
const T2 = 'Mon Nov 30 09:28:53 2026';

const conversation = (id: string, created: string) =>
  JSON.stringify({
    session_id: id,
    title: id.slice(0, 4),
    working_directory: '/r',
    created_at: created,
  });

const fakeProbes = (psText: string): DiscoveryProbes & { lsof: ReturnType<typeof vi.fn> } => {
  const files: Record<string, string> = {
    [`${HOME}/.copilot/session-state/${COPILOT_ID}/workspace.yaml`]:
      'name: |-\n  Fix it\ncwd: /r\n',
    [`${HOME}/.snowflake/cortex/conversations/${OLD_ID}.json`]: conversation(
      OLD_ID,
      new Date(2026, 10, 16, 9, 5).toISOString(),
    ),
    [`${HOME}/.snowflake/cortex/conversations/${NEW_ID}.json`]: conversation(
      NEW_ID,
      new Date(2026, 10, 30, 9, 29).toISOString(),
    ),
  };
  return {
    ps: async () => psText,
    lsof: vi.fn(async (pid: number) =>
      pid === 100
        ? `p100\nfcwd\nn/r\nf9\nn${HOME}/.copilot/session-state/${COPILOT_ID}/inuse.100.lock\n`
        : `p${pid}\nfcwd\nn/r\n`,
    ),
    readText: async (path) => files[path] ?? null,
    list: async () => [
      { name: `${OLD_ID}.json`, mtimeMs: 1 },
      { name: `${NEW_ID}.json`, mtimeMs: 1 },
    ],
  };
};

const PS = [
  `100 1 ttys001 ${T1} copilot`,
  `200 1 ttys002 ${T2} cortex`,
  `300 1 ttys003 ${T1} cortex`,
].join('\n');

describe('createDiscovery', () => {
  it('links Copilot exactly and gives each Cortex process its nearest conversation', async () => {
    const records = await createDiscovery({ home: HOME, probes: fakeProbes(PS) }).scan();
    const byPid = Object.fromEntries(records.map((record) => [record.pid, record]));
    expect(byPid[100]).toMatchObject({ sessionId: COPILOT_ID, title: 'Fix it', source: 'process' });
    expect(byPid[100]?.linkGuess).toBeUndefined();
    expect(byPid[300]).toMatchObject({ sessionId: OLD_ID, linkGuess: true });
    expect(byPid[200]).toMatchObject({ sessionId: NEW_ID, linkGuess: true });
  });

  it('caches exact links per pid and only re-probes unlinked processes', async () => {
    const probes = fakeProbes(`100 1 ttys001 ${T1} copilot\n400 1 ttys004 ${T1} copilot`);
    const discovery = createDiscovery({ home: HOME, probes });
    await discovery.scan();
    await discovery.scan();
    const calls = probes.lsof.mock.calls.map(([pid]) => pid);
    expect(calls.filter((pid) => pid === 100)).toHaveLength(1);
    expect(calls.filter((pid) => pid === 400)).toHaveLength(2);
  });

  it('uses --resume for Cortex even without a matching conversation file', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const records = await createDiscovery({
      home: HOME,
      probes: fakeProbes(`500 1 ttys005 ${T1} cortex --resume ${id}`),
    }).scan();
    expect(records[0]).toMatchObject({ sessionId: id, repo: 'r' });
    expect(records[0]?.linkGuess).toBeUndefined();
  });

  it('returns nothing when ps fails', async () => {
    expect(await createDiscovery({ home: HOME, probes: fakeProbes('') }).scan()).toEqual([]);
  });
});
