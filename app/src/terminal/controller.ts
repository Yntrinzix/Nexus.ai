/**
 * Visibility, layout and attach bookkeeping for the embedded terminal. Pure of Electron: every
 * window, dialog, clipboard and pty effect is injected, so the races (stale exits, user-resized
 * windows, confirmations) are unit-tested.
 */
import type { OwnedPanes } from '../core/owned';
import { MAX_INPUT, TERM_PUSH, type TermState } from '../shared/terminal-ipc';
import type { FocusResult } from './adapter';
import { type Bounds, layout } from './layout';
import { classifyPaste, type PtySession } from './pty-session';
import { closeCard, type TmuxRunner } from './tmux';

/** Below this the 40% terminal pane would be unusably narrow, so the window grows on show. */
export const WIDE_WIDTH = 1000;
export const WIDE_MIN = { width: 800, height: 240 };
export const NARROW_MIN = { width: 320, height: 240 };
/** Room for the bracketed-paste markers xterm adds around a confirmed paste. */
export const PASTE_LIMIT = MAX_INPUT - 64;
/** A confirmation must show the whole paste, so anything that cannot be reviewed is refused. */
export const CONFIRM_LIMIT = 4000;

export interface WindowOps {
  size: () => [number, number];
  contentSize: () => [number, number];
  setSize: (width: number, height: number) => void;
  setMinSize: (width: number, height: number) => void;
  isVisible: () => boolean;
  addView: () => void;
  removeView: () => void;
  setViewBounds: (bounds: Bounds) => void;
  setBoardInset: (width: number | null) => void;
  focusView: () => void;
}

export interface AttachHandlers {
  onData: (data: string) => void;
  onExit: (exitCode: number) => void;
}

export interface ControllerDeps {
  win: () => WindowOps | null;
  tmux: () => string | null;
  run: TmuxRunner;
  socket: string;
  spawnAttach: (name: string, handlers: AttachHandlers) => PtySession;
  /** Latest `list-panes` mapping; callers refresh it first when freshness matters. */
  panes: () => OwnedPanes;
  push: (channel: string, payload: unknown) => void;
  notice: (message: string, detail?: string) => Promise<void>;
  confirmClose: () => Promise<boolean>;
  confirmPaste: (o: { text: string; lines: number; stripped: boolean }) => Promise<boolean>;
  readClipboard: () => Promise<string> | string;
  writeClipboard: (text: string) => void;
  log: (event: string, detail?: Record<string, unknown>) => void;
  /** After attach or close: re-read panes so ownership follows the change. */
  refresh: () => void;
  /** The session shown in the visible terminal, or null; fires only when it changes. */
  onActive?: (name: string | null) => void;
}

export type CloseOutcome = 'closed' | 'cancelled' | 'gone';

interface Attached {
  name: string;
  pty: PtySession;
}

export const createController = (deps: ControllerDeps) => {
  let attached: Attached | null = null;
  let visible = false;
  /** Set only when show() grew the window; hide() undoes it only if the user hasn't resized since. */
  let widened: { from: number; to: number } | null = null;

  let reported: string | null = null;
  const reportActive = () => {
    const next = visible && attached ? attached.name : null;
    if (next === reported) return;
    reported = next;
    deps.onActive?.(next);
  };

  const syncPty = () => {
    attached?.pty.setVisible(visible && deps.win()?.isVisible() === true);
    reportActive();
  };

  const relayout = () => {
    const win = deps.win();
    if (!win) return;
    const [width, height] = win.contentSize();
    const l = layout(width, height, visible);
    if (l.terminal) win.setViewBounds(l.terminal);
    win.setBoardInset(l.terminal ? l.board.width : null);
  };

  const show = (o: { widen: boolean }) => {
    const win = deps.win();
    if (!win || visible) return;
    visible = true;
    const [width, height] = win.size();
    if (o.widen && width < WIDE_WIDTH) {
      widened = { from: width, to: WIDE_WIDTH };
      win.setMinSize(WIDE_MIN.width, WIDE_MIN.height);
      win.setSize(WIDE_WIDTH, height);
    }
    win.addView();
    relayout();
    syncPty();
    win.focusView();
  };

  const hide = () => {
    const win = deps.win();
    if (!win || !visible) return;
    visible = false;
    win.removeView();
    if (widened) {
      const [width, height] = win.size();
      if (width === widened.to) win.setSize(widened.from, height);
      win.setMinSize(NARROW_MIN.width, NARROW_MIN.height);
      widened = null;
    }
    relayout();
    syncPty();
  };

  const state = (s: TermState) => deps.push(TERM_PUSH.state, s);

  const detachCurrent = () => {
    const current = attached;
    attached = null;
    current?.pty.detach();
  };

  const attach = (name: string) => {
    detachCurrent();
    // A failed spawn leaves nothing attached, so the old session must stop reading as live.
    reportActive();
    let entry: Attached | null = null;
    const pty = deps.spawnAttach(name, {
      onData: (data) => deps.push(TERM_PUSH.data, data),
      onExit: (exitCode) => {
        deps.log('terminal.attach-exit', { session: name, exitCode });
        // A replaced or killed older attach must not clear the newer one.
        if (entry === null || attached !== entry) return;
        attached = null;
        reportActive();
        state({ attached: false, label: `Detached from ${name}.` });
      },
    });
    entry = { name, pty };
    attached = entry;
    state({ attached: true, label: name });
    syncPty();
    deps.log('terminal.attached', { session: name });
    deps.refresh();
  };

  const focus = (name: string): FocusResult => {
    if (!deps.panes().has(name)) return 'not-found';
    try {
      if (attached?.name !== name) attach(name);
    } catch (error) {
      deps.log('terminal.focus-failed', { session: name, error: String(error) });
      return 'error';
    }
    if (visible) deps.win()?.focusView();
    else show({ widen: true });
    return 'ok';
  };

  /** The one confirmation lives inside closeCard; callers must not ask again. */
  const close = async (name: string): Promise<CloseOutcome> => {
    const tmux = deps.tmux();
    if (!tmux || !deps.panes().has(name)) return 'gone';
    try {
      const killed = await closeCard({
        run: deps.run,
        tmux,
        socket: deps.socket,
        session: name,
        confirm: deps.confirmClose,
      });
      if (killed) deps.refresh();
      return killed ? 'closed' : 'cancelled';
    } catch (error) {
      deps.log('terminal.close-failed', { session: name, error: String(error) });
      await deps.notice('Could not close the session', String(error));
      return 'cancelled';
    }
  };

  const paste = async () => {
    if (!attached) return;
    const { action, text, stripped } = classifyPaste(await deps.readClipboard());
    if (!text) return;
    if (text.length > PASTE_LIMIT)
      return deps.notice('Paste is too large', 'Paste at most 60 KB at a time.');
    if (action === 'confirm') {
      if (text.length > CONFIRM_LIMIT)
        return deps.notice(
          'Paste is too long to review',
          'Pastes with several lines or control characters must be short enough to read in full.',
        );
      const lines = text.split(/\r\n|\r|\n/).length;
      if (!(await deps.confirmPaste({ text, lines, stripped: stripped === true }))) return;
    }
    // Re-check: the session may have changed while the dialog was open.
    if (attached) deps.push(TERM_PUSH.paste, text);
  };

  return {
    attach,
    focus,
    close,
    paste,
    show,
    hide,
    toggle: () => (visible ? hide() : show({ widen: true })),
    /** Launch auto-attach: show only when the window already has room; never resize it. */
    showIfRoom: () => {
      const win = deps.win();
      if (win && win.size()[0] >= WIDE_WIDTH) show({ widen: false });
    },
    detach: () => {
      detachCurrent();
      reportActive();
      state({ attached: false, label: 'Detached. The session is still running.' });
      hide();
    },
    shutdown: () => {
      detachCurrent();
      reportActive();
    },
    relayout,
    syncPty,
    input: (data: string) => attached?.pty.write(data),
    resize: (cols: number, rows: number) => attached?.pty.resize(cols, rows),
    copy: (text: string) => deps.writeClipboard(text),
    /** Re-announces the attach after the terminal page (re)loads. */
    announce: () => {
      if (attached) state({ attached: true, label: attached.name });
    },
    current: () => attached?.name ?? null,
    isVisible: () => visible,
  };
};
