import { contextBridge, ipcRenderer } from 'electron';
import { TERM_CH, TERM_PUSH, type TermState } from './shared/terminal-ipc';

// Sandboxed preload for the terminal view only; the board's API is not exposed here.
// Fire-and-forget sends: keystrokes must not pay for an invoke round trip.
const subscribe =
  <T>(channel: string) =>
  (callback: (push: T) => void) => {
    const listener = (_event: unknown, push: T) => callback(push);
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  };

const api = {
  input: (data: string) => ipcRenderer.send(TERM_CH.input, { data }),
  resize: (cols: number, rows: number) => ipcRenderer.send(TERM_CH.resize, { cols, rows }),
  detach: () => ipcRenderer.send(TERM_CH.detach),
  /** xterm's selection isn't a DOM selection, so the Edit menu's Copy can't see it. */
  copy: (text: string) => ipcRenderer.send(TERM_CH.copy, { text }),
  onData: subscribe<string>(TERM_PUSH.data),
  onState: subscribe<TermState>(TERM_PUSH.state),
  /** A paste main has already confirmed; the renderer hands it to xterm's bracketed paste. */
  onPaste: subscribe<string>(TERM_PUSH.paste),
};

contextBridge.exposeInMainWorld('nexusTerm', api);

export type NexusTermApi = typeof api;
