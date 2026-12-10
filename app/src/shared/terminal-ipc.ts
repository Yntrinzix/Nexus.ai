/** Renderer -> main channels for the embedded terminal. No spawn, kill or generic invoke exists. */
export const TERM_CH = {
  input: 'term:input',
  resize: 'term:resize',
  detach: 'term:detach',
  copy: 'term:copy',
} as const;

export const MAX_INPUT = 64 * 1024;
/** Terminal selections are short; a large clipboard write from the view is never legitimate. */
export const MAX_COPY = 100 * 1024;

/** A plain object with exactly the given own keys (rejects arrays, Maps, Dates, inherited props). */
const isExactObject = (v: unknown, keys: string[]): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
};

const inRange = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;

export const isInputPayload = (v: unknown): v is { data: string } =>
  isExactObject(v, ['data']) && typeof v.data === 'string' && v.data.length <= MAX_INPUT;

export const isResizePayload = (v: unknown): v is { cols: number; rows: number } =>
  isExactObject(v, ['cols', 'rows']) && inRange(v.cols, 10, 500) && inRange(v.rows, 2, 200);

export const isDetachPayload = (v: unknown): boolean => v === undefined;

export const isCopyPayload = (v: unknown): v is { text: string } =>
  isExactObject(v, ['text']) &&
  typeof v.text === 'string' &&
  v.text.length > 0 &&
  v.text.length <= MAX_COPY;

export interface TerminalSenderEvent {
  sender: { id: number };
  senderFrame: { url: string } | null;
}
export interface TerminalViewLike {
  webContents: { id: number; mainFrame: { url: string } };
}

export const isTerminalSender = (
  event: TerminalSenderEvent,
  view: TerminalViewLike | null,
  terminalUrl: string,
): boolean =>
  view !== null &&
  event.sender.id === view.webContents.id &&
  event.senderFrame !== null &&
  event.senderFrame === view.webContents.mainFrame &&
  event.senderFrame.url === terminalUrl;

/** Main -> renderer pushes. The renderer can answer only through TERM_CH. */
export const TERM_PUSH = {
  data: 'term:data',
  state: 'term:state',
  paste: 'term:paste',
} as const;

export interface TermState {
  attached: boolean;
  label: string;
}
