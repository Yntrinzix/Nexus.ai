// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoveWorktreesReply, WorktreeVerdict } from '../shared/ipc';
import { TooltipProvider } from './components/ui/tooltip';
import { removeSummary, shortPath, WorktreesButton } from './worktrees-button';

const ROOT = '/u/Projects/Worktrees';
const v = (name: string, over: Partial<WorktreeVerdict> = {}): WorktreeVerdict => ({
  safe: true,
  path: `${ROOT}/${name}`,
  branch: `nexus/${name.split('/').at(-1)}`,
  nexus: true,
  reasons: [],
  ...over,
});
const SAFE = v('nexus/nexus/done');
const DIRTY = v('nexus/nexus/busy', {
  safe: false,
  reasons: ['2 uncommitted or untracked file(s)'],
});
const ENV = v('zespri/nexus/env', {
  safe: false,
  reasons: ['has .env file(s), never disposable: .env'],
});
const OWN = v('zespri/feat-own', { nexus: false, branch: 'feat/own' });

afterEach(cleanup);

const open = async (rows: WorktreeVerdict[], reply: RemoveWorktreesReply = 'cancelled') => {
  const onList = vi.fn(async () => rows);
  const onRemove = vi.fn(async (_paths: string[]) => reply);
  const onDone = vi.fn();
  render(
    <TooltipProvider>
      <WorktreesButton onList={onList} onRemove={onRemove} onDone={onDone} />
    </TooltipProvider>,
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Worktrees' }));
  });
  return { onList, onRemove, onDone };
};

const box = (name: string) =>
  screen.getByRole('checkbox', { name: `Select ${name}` }) as HTMLInputElement;

describe('WorktreesButton', () => {
  it('lists every worktree with its reasons when opened', async () => {
    const { onList } = await open([SAFE, DIRTY, OWN]);
    expect(onList).toHaveBeenCalledTimes(1);
    expect(screen.getByText('nexus/nexus/done')).toBeTruthy();
    expect(screen.getByText('2 uncommitted or untracked file(s)')).toBeTruthy();
    expect(screen.getByText('not Nexus')).toBeTruthy();
  });

  // Risk: an unsafe or hand-made worktree gets into the one-click batch.
  it('only safe Nexus worktrees can be ticked', async () => {
    await open([SAFE, DIRTY, OWN]);
    expect(box('nexus/nexus/done').disabled).toBe(false);
    expect(box('nexus/nexus/busy').disabled).toBe(true);
    expect(box('zespri/feat-own').disabled).toBe(true);
  });

  it('.env reasons are shown loudly', async () => {
    await open([ENV]);
    expect(screen.getByText(/never disposable/).className).toContain('text-red-400');
  });

  it('deletes the ticked ones, reports, and re-lists', async () => {
    const { onRemove, onDone, onList } = await open([SAFE, DIRTY], [{ ...SAFE, removed: true }]);
    fireEvent.click(box('nexus/nexus/done'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Delete 1 selected/ }));
    });
    expect(onRemove).toHaveBeenCalledWith([SAFE.path]);
    expect(onDone).toHaveBeenCalledWith('Deleted 1 worktree folder');
    expect(onList).toHaveBeenCalledTimes(2);
  });

  it('Delete selected is disabled until something is ticked', async () => {
    await open([SAFE]);
    const button = screen.getByRole('button', { name: /selected/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it('a safe worktree Nexus did not make gets its own Delete… button', async () => {
    const { onRemove } = await open([OWN]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    });
    expect(onRemove).toHaveBeenCalledWith([OWN.path]);
  });

  it('no Delete… for an unsafe foreign worktree', async () => {
    await open([{ ...OWN, safe: false, reasons: ['x'] }]);
    expect(screen.queryByRole('button', { name: 'Delete…' })).toBeNull();
  });

  it('shows an empty state', async () => {
    await open([]);
    expect(screen.getByText('No worktrees.')).toBeTruthy();
  });
});

describe('helpers', () => {
  it('shortPath drops everything up to Worktrees/', () => {
    expect(shortPath(`${ROOT}/nexus/nexus/x`)).toBe('nexus/nexus/x');
  });
  it.each([
    ['cancelled', null],
    ['invalid', 'Nothing deleted: delete a worktree Nexus didn’t make on its own'],
    [[{ ...SAFE, removed: false }], 'Nothing deleted: it isn’t safe any more, see the reasons'],
    [
      [
        { ...SAFE, removed: true },
        { ...SAFE, removed: true },
      ],
      'Deleted 2 worktree folders',
    ],
    [
      [
        { ...SAFE, removed: true },
        { ...DIRTY, removed: false },
      ],
      'Deleted 1 worktree folder; 1 kept, see the reasons',
    ],
  ] as const)('removeSummary(%j)', (reply, want) => {
    expect(removeSummary(reply as RemoveWorktreesReply)).toBe(want);
  });
});
