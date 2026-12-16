/**
 * RED (QA-003): resumeOwned refreshes the pane mapping before it reports "opened", so the card is
 * already owned and labelled "resumed" when the renderer hears the reply.
 * Assumed: src/terminal/resume-settle.ts
 *   settleResume(outcome: 'running' | 'exited', refresh: () => Promise<void>): Promise<'opened' | 'failed'>
 */
/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';

const mods = import.meta.glob('./resume-settle.ts');
const importSeam = async (f?: () => Promise<unknown>) => {
  if (!f) throw new Error('RED: src/terminal/resume-settle.ts does not exist yet');
  return f();
};
const load = async () =>
  (await importSeam(mods['./resume-settle.ts'])) as {
    settleResume: (o: 'running' | 'exited', r: () => Promise<void>) => Promise<'opened' | 'failed'>;
  };

describe('AC12 QA-003: the pane map is fresh before "opened"', () => {
  it('AC12 QA-003: running -> refresh completes first, then "opened"', async () => {
    const order: string[] = [];
    const { settleResume } = await load();
    const reply = await settleResume('running', async () => {
      await new Promise((r) => setTimeout(r, 5));
      order.push('refreshed');
    });
    order.push(`reply:${reply}`);
    expect(order).toEqual(['refreshed', 'reply:opened']);
  });

  it('AC11 QA-003: exited -> "failed" (also refreshed)', async () => {
    let refreshed = 0;
    const { settleResume } = await load();
    expect(
      await settleResume('exited', async () => {
        refreshed++;
      }),
    ).toBe('failed');
    expect(refreshed).toBe(1);
  });

  it('AC12 QA-003: a refresh that throws does not turn a running resume into a failure', async () => {
    const { settleResume } = await load();
    expect(
      await settleResume('running', async () => {
        throw new Error('tmux list failed');
      }),
    ).toBe('opened');
  });
});
