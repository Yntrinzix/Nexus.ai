/** STUB: red phase. */
const notImplemented = (): never => {
  throw new Error('not implemented');
};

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
export const createPtySession = (_opts: {
  factory: PtyFactory;
  file: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  cols: number;
  rows: number;
}): PtySession => notImplemented();

export type PasteDecision = { action: 'allow' | 'confirm'; text: string };
export const classifyPaste = (_text: string): PasteDecision => notImplemented();
