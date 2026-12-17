import { describe, expect, it, vi } from 'vitest';
import { parsePanes } from '../core/owned';
import { TERM_PUSH } from '../shared/terminal-ipc';
import {
  type AttachHandlers,
  CONFIRM_LIMIT,
  type ControllerDeps,
  createController,
  PASTE_LIMIT,
  WIDE_WIDTH,
} from './controller';
import type { PtySession } from './pty-session';

const SOCK = '/s/default.sock';
const A = 'nx-0123abcd';
const B = 'nx-89abcdef';

const setup = (over: Partial<ControllerDeps> = {}, startWidth = 420) => {
  const win = {
    w: startWidth,
    h: 560,
    visible: true,
    views: 0,
    min: [0, 0] as [number, number],
    inset: undefined as number | null | undefined,
    bounds: undefined as unknown,
  };
  const ops = {
    size: (): [number, number] => [win.w, win.h],
    contentSize: (): [number, number] => [win.w, win.h],
    setSize: vi.fn((w: number, h: number) => {
      win.w = w;
      win.h = h;
    }),
    setMinSize: vi.fn((w: number, h: number) => {
      win.min = [w, h];
    }),
    isVisible: () => win.visible,
    addView: vi.fn(() => {
      win.views += 1;
    }),
    removeView: vi.fn(() => {
      win.views -= 1;
    }),
    setViewBounds: vi.fn((b: unknown) => {
      win.bounds = b;
    }),
    setBoardInset: vi.fn((w: number | null) => {
      win.inset = w;
    }),
    focusView: vi.fn(),
  };
  const ptys: Array<{ name: string; handlers: AttachHandlers; pty: PtySession }> = [];
  const pushed: Array<[string, unknown]> = [];
  const deps: ControllerDeps = {
    win: () => ops,
    tmux: () => '/t',
    run: vi.fn(async () => ({ stdout: '' })),
    socket: SOCK,
    spawnAttach: (name, handlers) => {
      const pty: PtySession = {
        write: vi.fn(),
        resize: vi.fn(),
        setVisible: vi.fn(),
        detach: vi.fn(),
      };
      ptys.push({ name, handlers, pty });
      return pty;
    },
    panes: () => parsePanes(`${A} 500 /dev/ttys010\n${B} 600 /dev/ttys011`),
    push: (c, p) => {
      pushed.push([c, p]);
    },
    notice: vi.fn(async () => undefined),
    confirmClose: vi.fn(async () => true),
    confirmPaste: vi.fn(async () => true),
    readClipboard: () => 'ls',
    writeClipboard: vi.fn(),
    log: vi.fn(),
    refresh: vi.fn(),
    ...over,
  };
  return { c: createController(deps), deps, win, ops, ptys, pushed };
};

describe('QA-009 attach bookkeeping', () => {
  it('a stale exit from a replaced attach does not clear the newer one', () => {
    const { c, ptys, pushed } = setup();
    c.attach(A);
    c.attach(B);
    ptys[0]?.handlers.onExit(0);
    expect(c.current()).toBe(B);
    expect(pushed.filter(([ch]) => ch === TERM_PUSH.state).at(-1)?.[1]).toMatchObject({
      attached: true,
    });
    ptys[1]?.handlers.onExit(0);
    expect(c.current()).toBeNull();
  });

  it('attaching again kills only the previous attach client', () => {
    const { c, ptys } = setup();
    c.attach(A);
    c.attach(B);
    expect(ptys[0]?.pty.detach).toHaveBeenCalledTimes(1);
    expect(ptys[1]?.pty.detach).not.toHaveBeenCalled();
  });

  it('input and resize reach only the current attach', () => {
    const { c, ptys } = setup();
    c.attach(A);
    c.attach(B);
    c.input('x');
    c.resize(80, 24);
    expect(ptys[0]?.pty.write).not.toHaveBeenCalled();
    expect(ptys[1]?.pty.write).toHaveBeenCalledWith('x');
    expect(ptys[1]?.pty.resize).toHaveBeenCalledWith(80, 24);
  });
});

describe('AC2 active session reporting', () => {
  const active = () => {
    const onActive = vi.fn();
    return { onActive, ...setup({ onActive }) };
  };

  it('reports the attached session once shown, and null when hidden or detached', () => {
    const { c, onActive } = active();
    c.focus(A);
    expect(onActive).toHaveBeenLastCalledWith(A);
    c.hide();
    expect(onActive).toHaveBeenLastCalledWith(null);
    c.show({ widen: false });
    expect(onActive).toHaveBeenLastCalledWith(A);
    c.detach();
    expect(onActive).toHaveBeenLastCalledWith(null);
  });

  it('follows a switch between sessions and clears when the attach exits', () => {
    const { c, onActive, ptys } = active();
    c.focus(A);
    c.focus(B);
    expect(onActive).toHaveBeenLastCalledWith(B);
    ptys[1]?.handlers.onExit(0);
    expect(onActive).toHaveBeenLastCalledWith(null);
  });

  it('clears the old session when a re-attach fails to spawn', () => {
    let fail = false;
    const onActive = vi.fn();
    const base = setup({ onActive });
    const spawn = base.deps.spawnAttach;
    base.deps.spawnAttach = (name, handlers) => {
      if (fail) throw new Error('no pty');
      return spawn(name, handlers);
    };
    const c = createController(base.deps);
    c.focus(A);
    fail = true;
    expect(c.focus(B)).toBe('error');
    expect(onActive).toHaveBeenLastCalledWith(null);
  });

  it('does not repeat an unchanged value', () => {
    const { c, onActive } = active();
    c.focus(A);
    c.focus(A);
    c.hide();
    c.hide();
    expect(onActive.mock.calls.map(([v]) => v)).toEqual([A, null]);
  });
});

describe('QA-010 focus', () => {
  it('not in panes → not-found, nothing attached or shown', () => {
    const { c, ptys, ops } = setup();
    expect(c.focus('nx-00000000')).toBe('not-found');
    expect(ptys).toHaveLength(0);
    expect(ops.addView).not.toHaveBeenCalled();
  });
  it('a known but unattached session is attached and shown', () => {
    const { c, ptys, ops } = setup();
    expect(c.focus(A)).toBe('ok');
    expect(ptys.map((p) => p.name)).toEqual([A]);
    expect(ops.addView).toHaveBeenCalledTimes(1);
    expect(ops.setSize).toHaveBeenCalledWith(WIDE_WIDTH, 560);
  });
  it('the already attached session is not re-attached', () => {
    const { c, ptys } = setup();
    c.attach(A);
    expect(c.focus(A)).toBe('ok');
    expect(ptys).toHaveLength(1);
  });
  it('selecting a card while the terminal is already showing moves keyboard focus into it', () => {
    const { c, ops } = setup({}, 1200);
    c.focus(A);
    expect(ops.focusView).toHaveBeenCalledTimes(1);
    c.focus(B);
    expect(ops.focusView).toHaveBeenCalledTimes(2);
    c.focus(B);
    expect(ops.focusView).toHaveBeenCalledTimes(3);
  });
  it('a failing spawn reports error and leaves nothing attached', () => {
    const { c } = setup({
      spawnAttach: () => {
        throw new Error('spawn');
      },
    });
    expect(c.focus(A)).toBe('error');
    expect(c.current()).toBeNull();
  });
});

describe('QA-010 close', () => {
  it('not in panes → gone, never asks or runs tmux', async () => {
    const { c, deps } = setup();
    expect(await c.close('nx-00000000')).toBe('gone');
    expect(deps.confirmClose).not.toHaveBeenCalled();
    expect(deps.run).not.toHaveBeenCalled();
  });
  it('closes a session that is not attached, with exactly one confirmation', async () => {
    const { c, deps } = setup();
    expect(await c.close(B)).toBe('closed');
    expect(deps.confirmClose).toHaveBeenCalledTimes(1);
    const [, args] = vi.mocked(deps.run).mock.calls[0] as unknown as [string, string[]];
    expect(args).toEqual(expect.arrayContaining(['kill-session', '-t', B]));
    expect(deps.refresh).toHaveBeenCalled();
  });
  it('a cancelled confirmation kills nothing', async () => {
    const { c, deps } = setup({ confirmClose: vi.fn(async () => false) });
    expect(await c.close(A)).toBe('cancelled');
    expect(deps.run).not.toHaveBeenCalled();
  });
  it('a tmux failure is reported and counts as cancelled (the card stays)', async () => {
    const { c, deps } = setup({
      run: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    expect(await c.close(A)).toBe('cancelled');
    expect(deps.notice).toHaveBeenCalled();
  });
  it('closing while attached to another session leaves that attach alone', async () => {
    const { c, ptys } = setup();
    c.attach(A);
    await c.close(B);
    expect(c.current()).toBe(A);
    expect(ptys[0]?.pty.detach).not.toHaveBeenCalled();
  });
  it('the attached session exiting after its kill clears the attach', async () => {
    const { c, ptys } = setup();
    c.attach(A);
    await c.close(A);
    ptys[0]?.handlers.onExit(0);
    expect(c.current()).toBeNull();
  });
});

describe('QA-007 widening', () => {
  it('shows widen a narrow window; hide shrinks back when untouched', () => {
    const { c, win } = setup({}, 420);
    c.show({ widen: true });
    expect(win.w).toBe(WIDE_WIDTH);
    c.hide();
    expect(win.w).toBe(420);
    expect(win.min).toEqual([320, 240]);
  });
  it('hide leaves a window the user resized in the meantime alone', () => {
    const { c, win } = setup({}, 420);
    c.show({ widen: true });
    win.w = 1400;
    c.hide();
    expect(win.w).toBe(1400);
    expect(win.min).toEqual([320, 240]);
  });
  it('a window already wide is never resized', () => {
    const { c, ops } = setup({}, 1300);
    c.show({ widen: true });
    c.hide();
    expect(ops.setSize).not.toHaveBeenCalled();
  });
  it('launch auto-attach does not widen: narrow stays hidden, wide shows', () => {
    const narrow = setup({}, 420);
    narrow.c.showIfRoom();
    expect(narrow.ops.addView).not.toHaveBeenCalled();
    expect(narrow.ops.setSize).not.toHaveBeenCalled();
    const wide = setup({}, 1200);
    wide.c.showIfRoom();
    expect(wide.ops.addView).toHaveBeenCalledTimes(1);
    expect(wide.ops.setSize).not.toHaveBeenCalled();
  });
  it('visible layout is 60/40 and hidden clears the board inset', () => {
    const { c, win } = setup({}, 1000);
    c.show({ widen: true });
    expect(win.inset).toBe(600);
    expect(win.bounds).toEqual({ x: 600, y: 0, width: 400, height: 560 });
    c.hide();
    expect(win.inset).toBeNull();
  });
  it('show and hide are idempotent', () => {
    const { c, ops } = setup({}, 1000);
    c.show({ widen: true });
    c.show({ widen: true });
    expect(ops.addView).toHaveBeenCalledTimes(1);
    c.hide();
    c.hide();
    expect(ops.removeView).toHaveBeenCalledTimes(1);
  });
  it('pty output is paused while hidden or while the window is hidden', () => {
    const { c, ptys, win } = setup({}, 1000);
    c.attach(A);
    expect(ptys[0]?.pty.setVisible).toHaveBeenLastCalledWith(false);
    c.show({ widen: true });
    expect(ptys[0]?.pty.setVisible).toHaveBeenLastCalledWith(true);
    win.visible = false;
    c.syncPty();
    expect(ptys[0]?.pty.setVisible).toHaveBeenLastCalledWith(false);
  });
  it('detach hides the pane and kills only the attach client', () => {
    const { c, ptys, ops } = setup({}, 1000);
    c.attach(A);
    c.show({ widen: true });
    c.detach();
    expect(ptys[0]?.pty.detach).toHaveBeenCalledTimes(1);
    expect(ops.removeView).toHaveBeenCalledTimes(1);
    expect(c.current()).toBeNull();
  });
});

describe('QA-009 paste', () => {
  const withClip = (text: string, over: Partial<ControllerDeps> = {}) =>
    setup({ readClipboard: () => text, ...over });
  const pastes = (pushed: Array<[string, unknown]>) =>
    pushed.filter(([ch]) => ch === TERM_PUSH.paste).map(([, p]) => p);

  it('a single line goes straight through without a dialog', async () => {
    const { c, deps, pushed } = withClip('ls -la');
    c.attach(A);
    await c.paste();
    expect(deps.confirmPaste).not.toHaveBeenCalled();
    expect(pastes(pushed)).toEqual(['ls -la']);
  });
  it('exactly at the limit is allowed; one over is refused with a notice', async () => {
    const ok = withClip('a'.repeat(PASTE_LIMIT));
    ok.c.attach(A);
    await ok.c.paste();
    expect(pastes(ok.pushed)).toHaveLength(1);
    const over = withClip('a'.repeat(PASTE_LIMIT + 1));
    over.c.attach(A);
    await over.c.paste();
    expect(pastes(over.pushed)).toHaveLength(0);
    expect(over.deps.notice).toHaveBeenCalled();
  });
  it('a multi-line paste goes straight through without a dialog', async () => {
    const { c, deps, pushed } = withClip('echo a\necho b');
    c.attach(A);
    await c.paste();
    expect(deps.confirmPaste).not.toHaveBeenCalled();
    expect(pastes(pushed)).toEqual(['echo a\necho b']);
  });
  it('a reviewable-length paste with control characters is shown in full, not truncated', async () => {
    const text = `${'x'.repeat(CONFIRM_LIMIT - 2)}\x07z`;
    const { c, deps } = withClip(text);
    c.attach(A);
    await c.paste();
    expect(vi.mocked(deps.confirmPaste).mock.calls[0]?.[0].text).toBe(text.replace('\x07', ''));
  });
  it('a confirm-needing paste over the review limit is refused', async () => {
    const { c, deps, pushed } = withClip(`${'x'.repeat(CONFIRM_LIMIT)}\x07z`);
    c.attach(A);
    await c.paste();
    expect(deps.confirmPaste).not.toHaveBeenCalled();
    expect(deps.notice).toHaveBeenCalled();
    expect(pastes(pushed)).toHaveLength(0);
  });
  it('control characters are removed and force a confirm flagged as stripped', async () => {
    const { c, deps, pushed } = withClip('ab\x1b[31mc');
    c.attach(A);
    await c.paste();
    expect(deps.confirmPaste).toHaveBeenCalledWith(
      expect.objectContaining({ stripped: true, text: 'ab[31mc' }),
    );
    expect(pastes(pushed)).toEqual(['ab[31mc']);
  });
  it('nothing is pasted when the session detached during the confirmation', async () => {
    let release: (v: boolean) => void = () => undefined;
    const { c, pushed } = withClip('a\x07b', {
      confirmPaste: () => new Promise<boolean>((r) => (release = r)),
    });
    c.attach(A);
    const pending = c.paste();
    await new Promise((r) => setTimeout(r, 0));
    c.detach();
    release(true);
    await pending;
    expect(pastes(pushed)).toHaveLength(0);
  });
  it('no session, no paste', async () => {
    const { c, pushed } = withClip('ls');
    await c.paste();
    expect(pastes(pushed)).toHaveLength(0);
  });
});
