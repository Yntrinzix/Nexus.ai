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

export type PasteDecision = { action: 'allow' | 'confirm'; text: string };
const BRACKETED_PASTE_MARKERS = new RegExp(`${String.fromCharCode(27)}\\[20[01]~`, 'g');

/** Strips bracketed-paste markers (a pasted \x1b[201~ could end the paste early); newlines need confirm. */
export const classifyPaste = (raw: string): PasteDecision => {
  const text = raw.replace(BRACKETED_PASTE_MARKERS, '');
  return { action: /[\r\n]/.test(text) ? 'confirm' : 'allow', text };
};
