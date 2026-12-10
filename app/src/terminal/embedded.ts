/**
 * Main-process side of the embedded terminal: a tmux-backed pty shown in a WebContentsView docked
 * beside the board. The renderer can only send input/resize/detach/copy for the one attached
 * session; spawning, folder choice, paste confirmation and closing all happen here.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  type BrowserWindow,
  clipboard,
  dialog,
  session as electronSession,
  ipcMain,
  type MenuItemConstructorOptions,
  WebContentsView,
} from 'electron';
import { type OwnedPane, parsePanes } from '../core/owned';
import {
  isCopyPayload,
  isDetachPayload,
  isInputPayload,
  isResizePayload,
  isTerminalSender,
  MAX_INPUT,
  TERM_CH,
  TERM_PUSH,
  type TermState,
} from '../shared/terminal-ipc';
import { terminalCsp } from './csp';
import { type ApprovedEnvName, buildEnv } from './env';
import { ensureSocketDir, planLaunch } from './launch';
import { layout } from './layout';
import { nodePtyFactory } from './node-pty-factory';
import { classifyPaste, createPtySession, type PtySession } from './pty-session';
import { isAgentCommand, resolveSpawn } from './spawn-policy';
import {
  attachArgv,
  baseArgs,
  closeCard,
  listPanesArgv,
  makeSessionName,
  newSessionArgv,
  optionCommands,
  resolveTmux,
  type TmuxRunner,
} from './tmux';

const TERMINAL_FILE = path.join(__dirname, 'terminal.html');
const TERMINAL_URL = pathToFileURL(TERMINAL_FILE).href;
const SOCKET_DIR = path.join(homedir(), 'Library', 'Application Support', 'Nexus', 'tmux');
const SOCKET = path.join(SOCKET_DIR, 'default.sock');
const PARTITION = 'nexus-terminal';
const TMUX_TIMEOUT_MS = 10_000;
/** Below this the 40% terminal pane would be unusably narrow, so the window grows on show. */
const WIDE_WIDTH = 1000;
const WIDE_MIN = { width: 800, height: 240 };
const NARROW_MIN = { width: 320, height: 240 };
/** Room for the bracketed-paste markers xterm adds around a confirmed paste. */
const PASTE_LIMIT = MAX_INPUT - 64;
const IDLE_STATE: TermState = { attached: false, label: '' };

type Log = (event: string, detail?: Record<string, unknown>) => void;

export interface EmbeddedDeps {
  getWindow: () => BrowserWindow | null;
  log: Log;
  /** Fed after every pane refresh: nx-session -> pane pid/tty, the join key for discovery. */
  onPanes: (panes: ReadonlyMap<string, OwnedPane>) => void;
  /** Names approved in settings on top of the fixed allowlist. */
  approvedEnv: () => ApprovedEnvName[];
}

interface Attached {
  name: string;
  pty: PtySession;
}

export const createEmbeddedTerminal = (deps: EmbeddedDeps) => {
  const { log } = deps;
  let view: WebContentsView | null = null;
  let visible = false;
  let attached: Attached | null = null;
  let boardCss: string | null = null;
  let widened: { width: number } | null = null;

  const parentEnv = (): Record<string, string | undefined> => ({
    ...process.env,
    // A GUI launch has no TERM or locale; tmux needs both to draw UTF-8.
    TERM: 'xterm-256color',
    LANG: process.env.LANG || 'en_US.UTF-8',
    HOME: process.env.HOME || homedir(),
  });
  const cleanEnv = (sessionName: string) =>
    buildEnv(parentEnv(), deps.approvedEnv(), sessionName).env;

  const run: TmuxRunner = (file, args) => {
    // The server inherits this env, so it must be the clean one; identity is per session via -e.
    const { NEXUS_SESSION: _omit, ...env } = cleanEnv('nx-00000000');
    return new Promise((resolve, reject) => {
      execFile(
        file,
        args,
        { env, timeout: TMUX_TIMEOUT_MS, encoding: 'utf8' },
        (error, stdout, stderr) =>
          error ? reject(Object.assign(error, { stderr })) : resolve({ stdout }),
      );
    });
  };

  const tmuxPath = (): string | null => {
    const found = resolveTmux({ exists: existsSync, pathEnv: process.env.PATH ?? '' });
    return found.state === 'ready' ? found.path : null;
  };

  const window = () => {
    const win = deps.getWindow();
    return win && !win.isDestroyed() ? win : null;
  };
  const push = (channel: string, payload: unknown) => {
    if (view && !view.webContents.isDestroyed()) view.webContents.send(channel, payload);
  };

  const notice = async (message: string, detail?: string) => {
    const win = window();
    const options = { type: 'info' as const, message, ...(detail ? { detail } : {}) };
    if (win) await dialog.showMessageBox(win, options);
    else await dialog.showMessageBox(options);
  };

  // --- layout -----------------------------------------------------------------------------

  const syncPtyVisibility = () =>
    attached?.pty.setVisible(visible && window()?.isVisible() === true);

  const applyBoardInset = async (boardWidth: number | null) => {
    const board = window()?.webContents;
    if (!board) return;
    const previous = boardCss;
    boardCss = null;
    if (previous) await board.removeInsertedCSS(previous).catch(() => undefined);
    // The board page keeps its own CSP, preload and window; only its layout width shrinks.
    if (boardWidth !== null)
      boardCss = await board.insertCSS(`html{width:${boardWidth}px;overflow:hidden}`);
  };

  const applyLayout = () => {
    const win = window();
    if (!win || !view) return;
    const [width = 0, height = 0] = win.getContentSize();
    const l = layout(width, height, visible);
    if (l.terminal) view.setBounds(l.terminal);
    void applyBoardInset(l.terminal ? l.board.width : null);
  };

  const setVisible = (next: boolean) => {
    const win = window();
    if (!win || !view || visible === next) return;
    visible = next;
    if (next) {
      const [width = 0, height = 0] = win.getSize();
      if (width < WIDE_WIDTH) {
        widened = { width };
        win.setMinimumSize(WIDE_MIN.width, WIDE_MIN.height);
        win.setSize(WIDE_WIDTH, height);
      }
      win.contentView.addChildView(view);
    } else {
      win.contentView.removeChildView(view);
      if (widened) {
        const [, height = 0] = win.getSize();
        win.setMinimumSize(NARROW_MIN.width, NARROW_MIN.height);
        win.setSize(widened.width, height);
        widened = null;
      }
    }
    applyLayout();
    syncPtyVisibility();
    if (next) view.webContents.focus();
  };

  // --- session ----------------------------------------------------------------------------

  const detachCurrent = () => {
    const current = attached;
    attached = null;
    current?.pty.detach();
    return current;
  };

  const attachSession = (name: string) => {
    const tmux = tmuxPath();
    if (!tmux) return;
    detachCurrent();
    let entry: Attached | null = null;
    const pty = createPtySession({
      factory: nodePtyFactory,
      file: tmux,
      args: attachArgv(SOCKET, name),
      env: cleanEnv(name),
      cwd: homedir(),
      cols: 80,
      rows: 24,
      onData: (data) => push(TERM_PUSH.data, data),
      onExit: (exitCode) => {
        log('terminal.attach-exit', { session: name, exitCode });
        // A replaced or killed older attach must not clear the newer one.
        if (entry === null || attached !== entry) return;
        attached = null;
        push(TERM_PUSH.state, {
          attached: false,
          label: `Detached from ${name}.`,
        } satisfies TermState);
      },
    });
    entry = { name, pty };
    attached = entry;
    push(TERM_PUSH.state, { attached: true, label: name } satisfies TermState);
    syncPtyVisibility();
    log('terminal.attached', { session: name });
    void refreshPanes();
  };

  const refreshPanes = async () => {
    const tmux = tmuxPath();
    if (!tmux || !existsSync(SOCKET)) return deps.onPanes(new Map());
    try {
      deps.onPanes(parsePanes((await run(tmux, listPanesArgv(SOCKET))).stdout));
    } catch {
      deps.onPanes(new Map());
    }
  };

  const ensureReady = async (): Promise<string | null> => {
    const tmux = tmuxPath();
    if (!tmux) {
      await notice('tmux is not installed', 'Install it with: brew install tmux');
      return null;
    }
    const dir = ensureSocketDir(SOCKET_DIR, { lstatSync, mkdirSync }, process.getuid?.() ?? -1);
    if (!dir.ok) {
      log('terminal.socket-dir-refused', { reason: dir.reason });
      await notice('Nexus cannot use its tmux socket folder', dir.reason);
      return null;
    }
    return tmux;
  };

  const newSession = async (agent: string) => {
    const win = window();
    if (!win || !isAgentCommand(agent)) return;
    const tmux = await ensureReady();
    if (!tmux) return;
    const picked = await dialog.showOpenDialog(win, {
      title: `Folder for the new ${agent === 'cortex' ? 'Cortex' : 'Copilot'} session`,
      defaultPath: path.join(homedir(), 'Projects'),
      properties: ['openDirectory'],
    });
    if (picked.canceled) return;
    const spawn = resolveSpawn(agent, picked.filePaths[0], { realpathSync, statSync });
    if (!spawn.ok) return void (await notice('Cannot start there', spawn.reason));

    const name = makeSessionName(randomBytes);
    try {
      await run(
        tmux,
        newSessionArgv({ socket: SOCKET, session: name, cwd: spawn.cwd, command: spawn.command }),
      );
      for (const argv of optionCommands(SOCKET, name)) await run(tmux, argv);
    } catch (error) {
      log('terminal.start-failed', { error: String(error) });
      // Never leave a session running without its hardening options.
      await run(tmux, [...baseArgs(SOCKET), 'kill-session', '-t', name]).catch(() => undefined);
      return void (await notice('Could not start the session', String(error)));
    }
    attachSession(name);
    setVisible(true);
  };

  const closeSession = async () => {
    const win = window();
    const current = attached;
    const tmux = tmuxPath();
    if (!win || !current || !tmux) return void (await notice('No terminal session is attached'));
    const killed = await closeCard({
      run,
      tmux,
      socket: SOCKET,
      session: current.name,
      confirm: async () => {
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          message: 'Close this terminal session?',
          detail: 'The agent running in it will be stopped and cannot be resumed from here.',
          buttons: ['Close Session', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
        });
        return response === 0;
      },
    }).catch(async (error: unknown) => {
      log('terminal.close-failed', { error: String(error) });
      await notice('Could not close the session', String(error));
      return false;
    });
    if (killed) void refreshPanes();
  };

  const detach = () => {
    detachCurrent();
    push(TERM_PUSH.state, { ...IDLE_STATE, label: 'Detached. The session is still running.' });
    setVisible(false);
  };

  /** Launch: reattach to the most recently active surviving session, if any. */
  const launch = async () => {
    const tmux = tmuxPath();
    if (!tmux) return log('terminal.tmux-missing');
    const dir = ensureSocketDir(SOCKET_DIR, { lstatSync, mkdirSync }, process.getuid?.() ?? -1);
    if (!dir.ok) return log('terminal.socket-dir-refused', { reason: dir.reason });
    const plan = await planLaunch({
      run,
      tmux,
      socket: SOCKET,
      socketExists: existsSync(SOCKET),
      unlink: unlinkSync,
    });
    if (plan.kind === 'error') return log('terminal.launch-failed', { reason: plan.reason });
    if (plan.kind === 'attach') {
      attachSession(plan.session);
      setVisible(true);
    }
  };

  // --- paste ------------------------------------------------------------------------------

  const pasteFromClipboard = async () => {
    const win = window();
    if (!win || !attached) return;
    const { action, text } = classifyPaste(await clipboard.readText());
    if (!text) return;
    if (text.length > PASTE_LIMIT)
      return void (await notice('Paste is too large', 'Paste at most 60 KB at a time.'));
    if (action === 'confirm') {
      const lines = text.split(/\r\n|\r|\n/).length;
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        message: `Paste ${lines} lines into the terminal?`,
        detail: text.length > 400 ? `${text.slice(0, 400)}…` : text,
        buttons: ['Paste', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      });
      if (response !== 0) return;
    }
    push(TERM_PUSH.paste, text);
  };

  // --- wiring -----------------------------------------------------------------------------

  const trusted = (event: Parameters<typeof isTerminalSender>[0]) => {
    const ok = isTerminalSender(event, view, TERMINAL_URL);
    if (!ok) log('term.rejected', { url: event.senderFrame?.url ?? null });
    return ok;
  };

  const registerIpc = () => {
    ipcMain.on(TERM_CH.input, (event, payload: unknown) => {
      if (trusted(event) && isInputPayload(payload)) attached?.pty.write(payload.data);
    });
    ipcMain.on(TERM_CH.resize, (event, payload: unknown) => {
      if (trusted(event) && isResizePayload(payload))
        attached?.pty.resize(payload.cols, payload.rows);
    });
    ipcMain.on(TERM_CH.detach, (event, ...args: unknown[]) => {
      if (trusted(event) && args.length === 0 && isDetachPayload(args[0])) detach();
    });
    ipcMain.on(TERM_CH.copy, (event, payload: unknown) => {
      if (trusted(event) && isCopyPayload(payload)) clipboard.writeText(payload.text);
    });
  };

  const createView = (win: BrowserWindow) => {
    const part = electronSession.fromPartition(PARTITION);
    part.setPermissionRequestHandler((_c, _p, callback) => callback(false));
    part.setPermissionCheckHandler(() => false);
    part.webRequest.onHeadersReceived((details, callback) =>
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [terminalCsp()],
        },
      }),
    );
    const created = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'terminal-preload.js'),
        partition: PARTITION,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    created.setBackgroundColor('#0a0a0a');
    created.webContents.on('before-input-event', (event, input) => {
      if (
        input.type === 'keyDown' &&
        input.meta &&
        !input.shift &&
        !input.alt &&
        !input.control &&
        input.key.toLowerCase() === 'v'
      ) {
        event.preventDefault();
        void pasteFromClipboard();
      }
    });
    created.webContents.on('did-finish-load', () => {
      if (attached) push(TERM_PUSH.state, { attached: true, label: attached.name });
    });
    void created.webContents.loadFile(TERMINAL_FILE);
    win.on('resize', applyLayout);
    win.on('hide', syncPtyVisibility);
    win.on('show', syncPtyVisibility);
    // A reloaded board loses the inset CSS.
    win.webContents.on('did-finish-load', () => {
      boardCss = null;
      if (visible) applyLayout();
    });
    return created;
  };

  return {
    registerIpc,
    /** Call once the board window exists. */
    attachTo: (win: BrowserWindow) => {
      view = createView(win);
    },
    launch,
    refreshPanes,
    /** App quit: drop the attach client only; the tmux sessions keep running. */
    shutdown: () => {
      detachCurrent();
    },
    menu: (): MenuItemConstructorOptions[] => [
      { label: 'Show/Hide Terminal', accelerator: 'Cmd+J', click: () => setVisible(!visible) },
      { type: 'separator' },
      { label: 'New Cortex Session…', click: () => void newSession('cortex') },
      { label: 'New Copilot Session…', click: () => void newSession('copilot') },
      { type: 'separator' },
      { label: 'Detach Terminal', click: detach },
      { label: 'Close Terminal Session…', click: () => void closeSession() },
    ],
  };
};
