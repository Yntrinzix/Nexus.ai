import { isInputPayload, isResizePayload } from '../shared/terminal-ipc';

export interface PtyLike {
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: () => void;
  pause: () => void;
  resume: () => void;
  onData: (cb: (data: string) => void) => void;
  onExit: (cb: (exitCode: number) => void) => void;
}
export type PtyFactory = (opts: {
  file: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  cols: number;
  rows: number;
}) => PtyLike;
export interface PtySession {
  write: (data: unknown) => void;
  resize: (cols: unknown, rows: unknown) => void;
  setVisible: (visible: boolean) => void;
  /** Detach = kill only the attach pty. */
  detach: () => void;
}
export const createPtySession = (opts: {
  onData?: (data: string) => void;
  onExit?: (exitCode: number) => void;
  factory: PtyFactory;
  file: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  cols: number;
  rows: number;
}): PtySession => {
  const pty = opts.factory(opts);
  if (opts.onData) pty.onData(opts.onData);
  if (opts.onExit) pty.onExit(opts.onExit);
  return {
    write: (data) => {
      if (isInputPayload({ data })) pty.write(data as string);
    },
    resize: (cols, rows) => {
      if (isResizePayload({ cols, rows })) pty.resize(cols as number, rows as number);
    },
    setVisible: (visible) => (visible ? pty.resume() : pty.pause()),
    detach: () => pty.kill(),
  };
};

export type PasteDecision = { action: 'allow' | 'confirm'; text: string; stripped?: true };

const BRACKETED_PASTE_MARKERS = new RegExp(`${String.fromCharCode(27)}\\[20[01]~`, 'g');
// ESC, C0 (except tab, LF, CR), DEL and the 8-bit C1 range, which some terminals read as escapes.
const CONTROLS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
  'g',
);

/**
 * Strips bracketed-paste markers to a fixpoint (removing one can rebuild another), then every
 * other control character. Plain multi-line text goes straight through; removing any control
 * char, or a marker that needed a second pass, requires main-process confirmation.
 */
export const classifyPaste = (raw: string): PasteDecision => {
  let text = raw;
  let passes = 0;
  for (let next = text.replace(BRACKETED_PASTE_MARKERS, ''); next !== text; ) {
    text = next;
    passes += 1;
    next = text.replace(BRACKETED_PASTE_MARKERS, '');
  }
  const clean = text.replace(CONTROLS, '');
  const stripped = clean !== text || passes > 1;
  const confirm = stripped;
  return {
    action: confirm ? 'confirm' : 'allow',
    text: clean,
    ...(stripped ? { stripped: true as const } : {}),
  };
};
