import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import type { NexusTermApi } from '../terminal-preload';

declare global {
  interface Window {
    nexusTerm: NexusTermApi;
  }
}

const api = window.nexusTerm;
const host = document.getElementById('term') as HTMLElement;
const IDLE = 'No session. Terminal menu: New Cortex Session… or New Copilot Session…';

const term = new Terminal({
  cursorBlink: true,
  scrollback: 10_000,
  fontFamily: 'Menlo, monospace',
  fontSize: 13,
  macOptionIsMeta: true,
  theme: { background: '#0a0a0a' },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open(host);

const sendSize = () => api.resize(term.cols, term.rows);
term.onData((data) => api.input(data));
term.onResize(sendSize);
new ResizeObserver(() => fit.fit()).observe(host);
fit.fit();

// Cmd combos belong to main (paste is confirmed there) and the app menu; never the pty.
term.attachCustomKeyEventHandler((event) => {
  if (event.type === 'keydown' && event.metaKey) {
    // Only a real, non-empty selection is ever sent; main rejects anything else.
    const selection = event.key === 'c' ? term.getSelection() : '';
    if (selection) api.copy(selection);
    if (event.key === 'd') api.detach();
  }
  return !event.metaKey;
});
// Menu or context-menu paste would bypass main's multi-line confirmation.
document.addEventListener(
  'paste',
  (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  },
  true,
);

api.onData((data) => term.write(data));
api.onPaste((text) => term.paste(text));
api.onState(({ attached, label }) => {
  term.reset();
  if (attached) {
    sendSize();
    term.focus();
  } else term.write(`${label || IDLE}\r\n`);
});
term.write(`${IDLE}\r\n`);
