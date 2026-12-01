import { describe, expect, it, vi } from 'vitest';
import { type CloseDeps, closeTerminalTab } from './close-tab';

/** pidsOn answers from a script of successive results; the last one repeats. */
const deps = (pidSequence: number[][], tab = 'closed') => {
  let call = 0;
  const signals: [number, string][] = [];
  const d: CloseDeps = {
    pidsOn: vi.fn(async () => pidSequence[Math.min(call++, pidSequence.length - 1)] ?? []),
    signal: vi.fn((pid: number, signal: NodeJS.Signals) => {
      signals.push([pid, signal]);
    }),
    closeEmpty: vi.fn(async () => tab),
    sleep: vi.fn(async () => {}),
  };
  return { d, signals };
};

describe('closeTerminalTab', () => {
  // Risk: a crafted tty reaches ps or osascript.
  it.each(['', '/dev/tty', 'ttys001', '/dev/ttys001; rm -rf', '/dev/../ttys001'])(
    'rejects %j without running anything',
    async (tty) => {
      const { d } = deps([[10]]);
      expect(await closeTerminalTab(tty, d)).toBe('error');
      expect(d.pidsOn).not.toHaveBeenCalled();
      expect(d.closeEmpty).not.toHaveBeenCalled();
    },
  );

  it('hangs up every process on the tty, then closes the emptied single-tab window', async () => {
    const { d, signals } = deps([[10, 11], []]);
    expect(await closeTerminalTab('/dev/ttys004', d)).toBe('closed');
    expect(d.pidsOn).toHaveBeenCalledWith('ttys004');
    expect(signals).toEqual([
      [10, 'SIGHUP'],
      [11, 'SIGHUP'],
    ]);
    expect(d.closeEmpty).toHaveBeenCalledWith('/dev/ttys004');
  });

  it('escalates to SIGTERM (never SIGKILL) when something ignores the hang-up', async () => {
    const hupIgnored = Array.from({ length: 8 }, () => [10]);
    const { d, signals } = deps([[10], ...hupIgnored, []]);
    expect(await closeTerminalTab('/dev/ttys004', d)).toBe('closed');
    expect(signals).toEqual([
      [10, 'SIGHUP'],
      [10, 'SIGTERM'],
    ]);
  });

  it('reports still-running and leaves the tab when processes survive SIGTERM', async () => {
    const { d, signals } = deps([[10]]);
    expect(await closeTerminalTab('/dev/ttys004', d)).toBe('still-running');
    expect(signals.map(([, signal]) => signal)).not.toContain('SIGKILL');
    expect(d.closeEmpty).not.toHaveBeenCalled();
  });

  it('reports still-running when Terminal says the tab is busy again', async () => {
    const { d } = deps([[10], []], 'busy');
    expect(await closeTerminalTab('/dev/ttys004', d)).toBe('still-running');
  });

  it('treats an already-exited process as fine', async () => {
    const { d } = deps([[10], []]);
    d.signal = vi.fn(() => {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });
    expect(await closeTerminalTab('/dev/ttys004', d)).toBe('closed');
  });

  it('with nothing attached, closes a leftover empty tab or reports not-found', async () => {
    expect(await closeTerminalTab('/dev/ttys004', deps([[]], 'closed').d)).toBe('closed');
    expect(await closeTerminalTab('/dev/ttys004', deps([[]], 'gone').d)).toBe('not-found');
  });

  it('turns a failing probe into error', async () => {
    const { d } = deps([[10]]);
    d.pidsOn = vi.fn(async () => {
      throw new Error('ps failed');
    });
    expect(await closeTerminalTab('/dev/ttys004', d)).toBe('error');
  });
});
