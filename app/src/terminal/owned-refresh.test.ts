import { describe, expect, it, vi } from 'vitest';
import { classifyOwned } from '../core/owned';
import { refreshOwned } from './owned-refresh';
import type { TmuxRunner } from './tmux';

const base = { tmux: '/t', socket: '/s/default.sock', socketExists: true };
const PANES = 'nx-0123abcd 500 /dev/ttys010\nnx-0123abcd 510 /dev/ttys011\nmine 9 /dev/ttys001\n';
const PS = '  1  0\n500  1\n700 500\n820 510\n900 1\n';

describe('QA-004 refreshOwned', () => {
  it('fills panes and process parents together so records join to their session', async () => {
    const run: TmuxRunner = vi.fn(async () => ({ stdout: PANES }));
    const { panes, parents } = await refreshOwned({ ...base, run, ps: async () => PS });
    expect(classifyOwned({ pid: 700, tty: '' }, panes, parents)).toBe('nx-0123abcd');
    expect(classifyOwned({ pid: 820, tty: '' }, panes, parents)).toBe('nx-0123abcd');
    expect(classifyOwned({ pid: 900, tty: '' }, panes, parents)).toBeUndefined();
    expect(classifyOwned({ tty: '/dev/ttys011' }, panes, parents)).toBe('nx-0123abcd');
  });

  it('skips tmux and ps when there is no socket', async () => {
    const run = vi.fn();
    const ps = vi.fn();
    const snap = await refreshOwned({ ...base, socketExists: false, run, ps });
    expect(snap.panes.size).toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(ps).not.toHaveBeenCalled();
  });

  it('a dead tmux server empties panes without throwing', async () => {
    const run: TmuxRunner = async () => {
      throw Object.assign(new Error('x'), { stderr: 'no server running' });
    };
    expect((await refreshOwned({ ...base, run, ps: async () => PS })).panes.size).toBe(0);
  });

  it('a failing ps keeps the panes and empties parents', async () => {
    const run: TmuxRunner = async () => ({ stdout: PANES });
    const snap = await refreshOwned({
      ...base,
      run,
      ps: async () => {
        throw new Error('ps');
      },
    });
    expect(snap.panes.size).toBe(1);
    expect(snap.parents.size).toBe(0);
  });
});
