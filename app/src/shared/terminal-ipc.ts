/** Renderer -> main channels for the embedded terminal. STUB: red phase, nothing implemented. */
const notImplemented = (): never => {
  throw new Error('not implemented');
};

export const TERM_CH = {
  input: 'term:input',
  resize: 'term:resize',
  detach: 'term:detach',
  copy: 'term:copy',
} as const;

export const MAX_INPUT = 64 * 1024;
export const MAX_COPY = 1024 * 1024;

export const isInputPayload = (_v: unknown): _v is { data: string } => notImplemented();
export const isResizePayload = (_v: unknown): _v is { cols: number; rows: number } =>
  notImplemented();
export const isDetachPayload = (_v: unknown): boolean => notImplemented();
export const isCopyPayload = (_v: unknown): _v is { text: string } => notImplemented();

export interface TerminalSenderEvent {
  sender: { id: number };
  senderFrame: { url: string } | null;
}
export interface TerminalViewLike {
  webContents: { id: number; mainFrame: { url: string } };
}
export const isTerminalSender = (
  _event: TerminalSenderEvent,
  _view: TerminalViewLike | null,
  _terminalUrl: string,
): boolean => notImplemented();
