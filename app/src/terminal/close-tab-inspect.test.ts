/**
 * RED: what a Terminal.app tab holds besides the agent (AC10, AC14).
 * Assumed in ./close-tab:
 *   inspectTab(tty, agentPid, deps: { procsOn(tty: 'ttysNNN'): Promise<{pid, ppid, command}[]> })
 *     -> 'agent-only' | 'other' | 'unknown'
 * Allowed on the tty: login/shell processes, the agent (agentPid) and its descendants (its tools).
 */
import { describe, expect, it, vi } from 'vitest';
import * as closeTab from './close-tab';

interface Proc {
  pid: number;
  ppid: number;
  command: string;
}
const base: Proc[] = [
  { pid: 10, ppid: 1, command: 'login' },
  { pid: 11, ppid: 10, command: '-zsh' },
  { pid: 12, ppid: 11, command: 'cortex' },
];
const deps = (procs: Proc[] | Error) => ({
  procsOn: vi.fn(async (_tty: string) => {
    if (procs instanceof Error) throw procs;
    return procs;
  }),
});
const inspect = (tty: string, pid: number | undefined, d: ReturnType<typeof deps>) =>
  // biome-ignore lint/suspicious/noExplicitAny: inspectTab does not exist yet (red phase)
  (closeTab as any).inspectTab(tty, pid, d) as Promise<string>;

describe('inspectTab', () => {
  it('AC10: login, shell and the agent alone is agent-only', async () => {
    const d = deps(base);
    expect(await inspect('/dev/ttys004', 12, d)).toBe('agent-only');
    expect(d.procsOn).toHaveBeenCalledWith('ttys004');
  });

  it("AC10: the agent's own tool processes are part of the agent, not other content", async () => {
    const d = deps([
      ...base,
      { pid: 20, ppid: 12, command: 'node' },
      { pid: 21, ppid: 20, command: 'git' },
    ]);
    expect(await inspect('/dev/ttys004', 12, d)).toBe('agent-only');
  });

  it('AC10: an editor in the same tab is other content', async () => {
    const d = deps([...base, { pid: 30, ppid: 11, command: 'vim' }]);
    expect(await inspect('/dev/ttys004', 12, d)).toBe('other');
  });

  it('AC10: a background job started from the shell is other content', async () => {
    const d = deps([...base, { pid: 31, ppid: 11, command: 'sleep' }]);
    expect(await inspect('/dev/ttys004', 12, d)).toBe('other');
  });

  it('AC10: a second agent in the same tab is other content', async () => {
    const d = deps([...base, { pid: 32, ppid: 11, command: 'copilot' }]);
    expect(await inspect('/dev/ttys004', 12, d)).toBe('other');
  });

  it('AC14: unknown agent pid is unknown, never agent-only', async () => {
    expect(await inspect('/dev/ttys004', undefined, deps(base))).toBe('unknown');
  });

  it('AC14: an agent pid that is not on the tty is unknown', async () => {
    expect(await inspect('/dev/ttys004', 999, deps(base))).toBe('unknown');
  });

  it('AC14: an empty process list is unknown', async () => {
    expect(await inspect('/dev/ttys004', 12, deps([]))).toBe('unknown');
  });

  it('AC14: a failing ps is unknown, not a throw and not agent-only', async () => {
    expect(await inspect('/dev/ttys004', 12, deps(new Error('ps timed out')))).toBe('unknown');
  });

  it.each(['', '/dev/tty', 'ttys001', '/dev/ttys001; rm -rf', '/dev/../ttys001'])(
    'AC14: a bad tty %j is unknown and runs nothing',
    async (tty) => {
      const d = deps(base);
      expect(await inspect(tty, 12, d)).toBe('unknown');
      expect(d.procsOn).not.toHaveBeenCalled();
    },
  );
});
