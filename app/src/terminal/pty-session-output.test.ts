import { describe, expect, it, vi } from 'vitest';
import { createPtySession, type PtyLike } from './pty-session';

describe('pty-session output', () => {
  it('forwards pty data and exit to the given callbacks', () => {
    const handlers: { data?: (d: string) => void; exit?: (c: number) => void } = {};
    const pty: PtyLike = {
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      onData: (cb) => {
        handlers.data = cb;
      },
      onExit: (cb) => {
        handlers.exit = cb;
      },
    };
    const onData = vi.fn();
    const onExit = vi.fn();
    createPtySession({
      factory: () => pty,
      file: 't',
      args: [],
      env: {},
      cwd: '/',
      cols: 80,
      rows: 24,
      onData,
      onExit,
    });
    handlers.data?.('hi');
    handlers.exit?.(3);
    expect(onData).toHaveBeenCalledWith('hi');
    expect(onExit).toHaveBeenCalledWith(3);
  });
});
