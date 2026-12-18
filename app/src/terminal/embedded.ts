/**
 * Electron glue for the embedded terminal: a tmux-backed pty shown in a WebContentsView docked
 * beside the board. State and races live in controller.ts; this file only builds the view,
 * dialogs and IPC around it. The renderer can send input/resize/detach/copy for the one attached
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
import type { OwnedPanes } from '../core/owned';
import {
  isCopyPayload,
  isDetachPayload,
  isInputPayload,
  isResizePayload,
  isTerminalSender,
  TERM_CH,
} from '../shared/terminal-ipc';
import type { FocusResult } from './adapter';
import { createController, type WindowOps } from './controller';
import { type ApprovedEnvName, buildEnv } from './env';
import { createInsetApplier } from './inset';
import { ensureSocketDir, planLaunch } from './launch';
import { nodePtyFactory } from './node-pty-factory';
import { type OwnedLaunchRequest, resolveOwnedLaunch, withLaunchCode } from './owned-launch';
import { type OwnedSnapshot, refreshOwned } from './owned-refresh';
import { createPtySession } from './pty-session';
import { resolveResume, watchEarlyExit } from './resume';
import { settleResume } from './resume-settle';
import { isAgentCommand, resolveSpawn, resolveStarter } from './spawn-policy';
import { createAndAttach } from './start-attach';
import {
  attachArgv,
  baseArgs,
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

type Log = (event: string, detail?: Record<string, unknown>) => void;

export interface EmbeddedDeps {
  getWindow: () => BrowserWindow | null;
  log: Log;
  /** Fed after every refresh: nx-session -> panes, plus the process tree, the join keys for discovery. */
  onOwned: (snapshot: OwnedSnapshot) => void;
  /** The tmux session the visible terminal is showing, or null. */
  onActive?: (name: string | null) => void;
  /** Names approved in settings on top of the fixed allowlist. */
  approvedEnv: () => ApprovedEnvName[];
}

const psTree = () =>
  new Promise<string>((resolve, reject) => {
    execFile(
      'ps',
      ['-axo', 'pid=,ppid='],
      { env: { LC_ALL: 'C', PATH: '/bin:/usr/bin' }, timeout: TMUX_TIMEOUT_MS },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });

export const createEmbeddedTerminal = (deps: EmbeddedDeps) => {
  const { log } = deps;
  let view: WebContentsView | null = null;
  let lastPanes: OwnedPanes = new Map();
  const inset = createInsetApplier({
    insert: (css) => {
      const board = deps.getWindow()?.webContents;
      if (!board) return Promise.reject(new Error('no board'));
      return board.insertCSS(css);
    },
    remove: (key) => deps.getWindow()?.webContents.removeInsertedCSS(key) ?? Promise.resolve(),
  });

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
    const found = resolveTmux({ exists: existsSync });
    return found.state === 'ready' ? found.path : null;
  };

  const window = () => {
    const win = deps.getWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  const notice = async (message: string, detail?: string) => {
    const win = window();
    const options = { type: 'info' as const, message, ...(detail ? { detail } : {}) };
    if (win) await dialog.showMessageBox(win, options);
    else await dialog.showMessageBox(options);
  };

  const refresh = async () => {
    const tmux = tmuxPath();
    const snapshot: OwnedSnapshot = tmux
      ? await refreshOwned({
          run,
          tmux,
          socket: SOCKET,
          socketExists: existsSync(SOCKET),
          ps: psTree,
        })
      : { panes: new Map(), parents: new Map() };
    lastPanes = snapshot.panes;
    deps.onOwned(snapshot);
  };

  const windowOps = (): WindowOps | null => {
    const win = window();
    if (!win || !view) return null;
    const v = view;
    return {
      size: () => win.getSize() as [number, number],
      contentSize: () => win.getContentSize() as [number, number],
      setSize: (w, h) => win.setSize(w, h),
      setMinSize: (w, h) => win.setMinimumSize(w, h),
      isVisible: () => win.isVisible(),
      addView: () => win.contentView.addChildView(v),
      removeView: () => win.contentView.removeChildView(v),
      setViewBounds: (b) => v.setBounds(b),
      setBoardInset: (w) =>
        void inset
          .apply(w)
          .catch((e: unknown) => log('terminal.inset-failed', { error: String(e) })),
      focusView: () => v.webContents.focus(),
    };
  };

  const controller = createController({
    win: windowOps,
    tmux: tmuxPath,
    run,
    socket: SOCKET,
    spawnAttach: (name, handlers) => {
      const tmux = tmuxPath();
      if (!tmux) throw new Error('tmux is not installed');
      return createPtySession({
        factory: nodePtyFactory,
        file: tmux,
        args: attachArgv(SOCKET, name),
        env: cleanEnv(name),
        cwd: homedir(),
        cols: 80,
        rows: 24,
        ...handlers,
      });
    },
    panes: () => lastPanes,
    push: (channel, payload) => {
      if (view && !view.webContents.isDestroyed()) view.webContents.send(channel, payload);
    },
    notice,
    confirmClose: async () => {
      const win = window();
      const options = {
        type: 'warning' as const,
        message: 'Close this terminal session?',
        detail: 'The agent running in it will be stopped and cannot be resumed from here.',
        buttons: ['Close Session', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      };
      const { response } = win
        ? await dialog.showMessageBox(win, options)
        : await dialog.showMessageBox(options);
      return response === 0;
    },
    confirmPaste: async ({ text, lines, stripped }) => {
      const win = window();
      const options = {
        type: 'warning' as const,
        message: `Paste ${lines} line${lines === 1 ? '' : 's'} into the terminal?`,
        detail: `${stripped ? 'Control characters were removed.\n\n' : ''}${text}`,
        buttons: ['Paste', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      };
      const { response } = win
        ? await dialog.showMessageBox(win, options)
        : await dialog.showMessageBox(options);
      return response === 0;
    },
    readClipboard: () => clipboard.readText(),
    writeClipboard: (text) => clipboard.writeText(text),
    log,
    refresh: () => void refresh(),
    ...(deps.onActive ? { onActive: deps.onActive } : {}),
  });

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

  /** Starts a detached tmux session for a resolved spawn, attaches it and shows the pane. */
  const startAndShow = async (
    tmux: string,
    spawn: {
      command: 'cortex' | 'copilot';
      cwd: string;
      launch?: string;
      env?: Record<string, string>;
    },
  ): Promise<{ status: 'opened'; name: string } | { status: 'error' }> => {
    const name = makeSessionName(randomBytes);
    let failure: { title: string; error: unknown } | null = null;
    const reply = await createAndAttach({
      create: async () => {
        try {
          await run(tmux, newSessionArgv({ socket: SOCKET, session: name, ...spawn }));
          for (const argv of optionCommands(SOCKET, name)) await run(tmux, argv);
        } catch (error) {
          failure = { title: 'Could not start the session', error };
          log('terminal.start-failed', { error: String(error) });
          throw error;
        }
      },
      attach: () => {
        try {
          controller.attach(name);
        } catch (error) {
          failure = { title: 'Could not attach to the session', error };
          log('terminal.attach-failed', { session: name, error: String(error) });
          throw error;
        }
      },
      // Never leave a session running without its hardening options or its attach.
      kill: async () => {
        await run(tmux, [...baseArgs(SOCKET), 'kill-session', '-t', name]);
      },
    });
    if (reply === 'error') {
      const f = failure as { title: string; error: unknown } | null;
      await notice(f?.title ?? 'Could not start the session', String(f?.error));
      return { status: 'error' };
    }
    controller.show({ widen: true });
    return { status: 'opened', name };
  };

  /** tmux's path when a window, tmux and a safe socket folder all exist; null lets callers fall back. */
  const usableTmux = (): string | null => {
    if (!window()) return null;
    const tmux = tmuxPath();
    if (!tmux) return null;
    const dir = ensureSocketDir(SOCKET_DIR, { lstatSync, mkdirSync }, process.getuid?.() ?? -1);
    if (!dir.ok) log('terminal.socket-dir-refused', { reason: dir.reason });
    return dir.ok ? tmux : null;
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
    await startAndShow(tmux, spawn);
  };

  /**
   * The global + Copilot / + Cortex buttons: the agent's home folder and no-prompt flag, no dialogs.
   * `unavailable` (no tmux, no safe socket folder, no window) lets the caller fall back to Terminal.
   */
  const startStarter = async (agent: string): Promise<'opened' | 'unavailable' | 'error'> => {
    const tmux = usableTmux();
    if (!tmux) return 'unavailable';
    const spawn = resolveStarter(agent, homedir(), { realpathSync, statSync });
    if (!spawn.ok) {
      log('terminal.starter-refused', { reason: spawn.reason });
      return 'unavailable';
    }
    return (await startAndShow(tmux, spawn)).status;
  };

  /**
   * Branch, Continue or Overlord: a validated structured request, never a shell string.
   * `unavailable` lets the caller use Terminal.app; a refused or failed start is an `error`.
   */
  const startWith = async (
    req: OwnedLaunchRequest,
    overlordPrompt: string,
  ): Promise<'opened' | 'unavailable' | 'error'> => {
    const tmux = usableTmux();
    if (!tmux) return 'unavailable';
    const spawn = resolveOwnedLaunch(
      req,
      { realpathSync, statSync },
      {
        home: homedir(),
        overlordPrompt,
      },
    );
    if (!spawn.ok) {
      log('terminal.launch-refused', { kind: req.kind, reason: spawn.reason });
      return 'error';
    }
    return (await startAndShow(tmux, withLaunchCode(spawn))).status;
  };

  /** A new session of the same agent in a folder, no flags. `unavailable` lets the caller use Terminal.app. */
  const startFresh = async (target: {
    agent: string;
    cwd: string;
  }): Promise<'opened' | 'unavailable' | 'error'> => {
    const tmux = usableTmux();
    if (!tmux) return 'unavailable';
    const spawn = resolveSpawn(target.agent, target.cwd, { realpathSync, statSync });
    if (!spawn.ok) {
      log('terminal.fresh-refused', { reason: spawn.reason });
      return 'error';
    }
    return (await startAndShow(tmux, spawn)).status;
  };

  /** True while tmux still has the session; false only on a definite "no such session / no server". */
  const sessionAlive = async (tmux: string, name: string) => {
    try {
      await run(tmux, [...baseArgs(SOCKET), 'has-session', '-t', name]);
      return true;
    } catch (error) {
      if ((error as { code?: unknown })?.code === 1) return false;
      throw error;
    }
  };

  /**
   * Resumes a closed session in a new tmux session. `unavailable` (no window, tmux or safe socket
   * folder) lets the caller use Terminal.app; `failed`: it did not start or exited within seconds.
   */
  const resume = async (target: {
    agent: string;
    cwd: string;
    id: string;
  }): Promise<'opened' | 'unavailable' | 'failed' | 'refused'> => {
    const tmux = usableTmux();
    if (!tmux) return 'unavailable';
    const spawn = resolveResume(
      target.agent,
      target.id,
      target.cwd,
      { realpathSync, statSync },
      homedir(),
    );
    if (!spawn.ok) {
      log('terminal.resume-refused', { reason: spawn.reason });
      return 'refused';
    }
    const started = await startAndShow(tmux, spawn);
    if (started.status === 'error') return 'failed';
    const outcome = await watchEarlyExit({
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      alive: () => sessionAlive(tmux, started.name),
    });
    if (outcome === 'exited') {
      log('terminal.resume-exited', { session: started.name, id: target.id });
    }
    return settleResume(outcome, refresh);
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
    await refresh();
    if (plan.kind === 'attach') {
      try {
        controller.attach(plan.session);
      } catch (error) {
        return log('terminal.attach-failed', { session: plan.session, error: String(error) });
      }
      controller.showIfRoom();
    }
  };

  const trusted = (event: Parameters<typeof isTerminalSender>[0]) => {
    const ok = isTerminalSender(event, view, TERMINAL_URL);
    if (!ok) log('term.rejected', { url: event.senderFrame?.url ?? null });
    return ok;
  };

  const registerIpc = () => {
    ipcMain.on(TERM_CH.input, (event, payload: unknown) => {
      if (trusted(event) && isInputPayload(payload)) controller.input(payload.data);
    });
    ipcMain.on(TERM_CH.resize, (event, payload: unknown) => {
      if (trusted(event) && isResizePayload(payload)) controller.resize(payload.cols, payload.rows);
    });
    ipcMain.on(TERM_CH.detach, (event, ...args: unknown[]) => {
      if (trusted(event) && args.length === 0 && isDetachPayload(args[0])) controller.detach();
    });
    ipcMain.on(TERM_CH.copy, (event, payload: unknown) => {
      if (trusted(event) && isCopyPayload(payload)) controller.copy(payload.text);
    });
  };

  const createView = (win: BrowserWindow) => {
    // The page's CSP is its meta tag (kept equal to terminalCsp() by a test); here only permissions.
    const part = electronSession.fromPartition(PARTITION);
    part.setPermissionRequestHandler((_c, _p, callback) => callback(false));
    part.setPermissionCheckHandler(() => false);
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
        void controller.paste();
      }
    });
    created.webContents.on('did-finish-load', controller.announce);
    void created.webContents.loadFile(TERMINAL_FILE);
    win.on('resize', controller.relayout);
    win.on('hide', controller.syncPty);
    win.on('show', controller.syncPty);
    // A reloaded board loses the inset stylesheet.
    win.webContents.on('did-finish-load', () => {
      inset.forget();
      controller.relayout();
    });
    return created;
  };

  const closeCurrent = async () => {
    const name = controller.current();
    if (!name) return void (await notice('No terminal session is attached'));
    await refresh();
    await controller.close(name);
  };

  return {
    registerIpc,
    /** Call once the board window exists. */
    attachTo: (win: BrowserWindow) => {
      view = createView(win);
    },
    launch,
    startStarter,
    startFresh,
    resume,
    startWith,
    /** True when the request would pass the launch's own validation (checked before any worktree exists). */
    validOwned: (req: OwnedLaunchRequest, overlordPrompt: string) =>
      resolveOwnedLaunch(req, { realpathSync, statSync }, { home: homedir(), overlordPrompt }).ok,
    /** Transfer's pre-flight: closing a Terminal tab is only safe when the resume can run. */
    ready: () => usableTmux() !== null,
    /** True when resuming this target would pass main's own checks: tmux, folder and id. */
    resumeReady: (target: { agent: string; cwd: string; id: string }) =>
      usableTmux() !== null &&
      resolveResume(target.agent, target.id, target.cwd, { realpathSync, statSync }, homedir()).ok,
    refresh,
    /** What the wake-up needs to talk to the same tmux server the terminal uses. */
    tmuxTools: () => ({ run, tmux: tmuxPath, socket: SOCKET }),
    /** Board card click: attach and show that session. Panes are re-read so a new session is known. */
    focus: async (name: string): Promise<FocusResult> => {
      await refresh();
      return controller.focus(name);
    },
    /** Board card ✕: the only confirmation is the one inside closeCard. */
    close: async (name: string) => {
      await refresh();
      return controller.close(name);
    },
    /** App quit: drop the attach client only; the tmux sessions keep running. */
    shutdown: controller.shutdown,
    menu: (): MenuItemConstructorOptions[] => [
      { label: 'Show/Hide Terminal', accelerator: 'Cmd+J', click: controller.toggle },
      { type: 'separator' },
      { label: 'New Cortex Session…', click: () => void newSession('cortex') },
      { label: 'New Copilot Session…', click: () => void newSession('copilot') },
      { type: 'separator' },
      { label: 'Detach Terminal', click: controller.detach },
      { label: 'Close Terminal Session…', click: () => void closeCurrent() },
    ],
  };
};
