/**
 * RED (QA-007): a session that was created but could not be attached is not left running.
 * Assumed: src/terminal/start-attach.ts
 *   createAndAttach(steps: { create(): Promise<void>; attach(): void; kill(): Promise<void> }):
 *     Promise<'opened' | 'error'>
 */
/// <reference types="vite/client" />
import { describe, expect, it, vi } from 'vitest';

type Steps = { create: () => Promise<void>; attach: () => void; kill: () => Promise<void> };
const mods = import.meta.glob('./start-attach.ts');
const importSeam = async (f?: () => Promise<unknown>) => {
  if (!f) throw new Error('RED: src/terminal/start-attach.ts does not exist yet');
  return f();
};
const load = async () =>
  (await importSeam(mods['./start-attach.ts'])) as {
    createAndAttach: (s: Steps) => Promise<'opened' | 'error'>;
  };

describe('AC1/AC6 QA-007: no orphan tmux session behind an error', () => {
  it('AC6 QA-007: create then attach -> opened, nothing killed', async () => {
    const kill = vi.fn(async () => {});
    const { createAndAttach } = await load();
    expect(await createAndAttach({ create: async () => {}, attach: () => {}, kill })).toBe(
      'opened',
    );
    expect(kill).not.toHaveBeenCalled();
  });

  it('AC1 QA-007: attach throws after create -> the session is killed and the reply is "error"', async () => {
    const kill = vi.fn(async () => {});
    const { createAndAttach } = await load();
    const reply = await createAndAttach({
      create: async () => {},
      attach: () => {
        throw new Error('no window');
      },
      kill,
    });
    expect(reply).toBe('error');
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('AC1 QA-007: a failing kill still ends in "error" (no throw) after an attach failure', async () => {
    const { createAndAttach } = await load();
    const reply = await createAndAttach({
      create: async () => {},
      attach: () => {
        throw new Error('x');
      },
      kill: async () => {
        throw new Error('tmux gone');
      },
    });
    expect(reply).toBe('error');
  });

  it('AC1 QA-007: create fails -> the half-made session is killed, attach never runs', async () => {
    const kill = vi.fn(async () => {});
    const attach = vi.fn();
    const { createAndAttach } = await load();
    const reply = await createAndAttach({
      create: async () => {
        throw new Error('options failed');
      },
      attach,
      kill,
    });
    expect(reply).toBe('error');
    expect(kill).toHaveBeenCalledTimes(1);
    expect(attach).not.toHaveBeenCalled();
  });
});
