import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { appendFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  Notification,
  nativeImage,
  powerMonitor,
  screen,
  session,
  shell,
  Tray,
} from 'electron';
import {
  clearDeferral,
  createBriefWatcher,
  defaultLaunchctl,
  readBrief,
  runNow,
  setDeferral,
  setProvider,
} from './brief';
import { type DismissKey, derive, effectiveState, expireDismissals } from './core/board';
import { localDate } from './core/brief';
import { loadConfig } from './core/config';
import { mergeRecords } from './core/discover';
import { docLinks } from './core/docs';
import { type SessionFacts, unsavedWarning } from './core/facts';
import {
  branchesOf,
  chainOf,
  type Ledger,
  parseLedger,
  prune,
  remember,
  sameLedger,
} from './core/lineage';
import { classifyOwned, type OwnedPanes, panesKey, routeTarget } from './core/owned';
import type { SessionRecord } from './core/record';
import { applyResumed, expiredDead } from './core/resumed';
import { type SavedSession, upsertSaved } from './core/saved';
import { readSaved, writeSaved } from './core/saved-file';
import { NotifyScheduler } from './core/scheduler';
import { talkingOf } from './core/talking';
import { buildTree, type Links, parseLinks } from './core/tree';
import { createDiscovery } from './discovery';
import { createDocs, type Family, type FamilyMember } from './docs';
import { createFacts } from './facts';
import {
  defaultSettings,
  readSettings,
  type Settings,
  visibleBounds,
  writeSettings,
} from './settings';
import {
  AUTOMATION_SETTINGS_URL,
  type BoardPush,
  badgeText,
  CH,
  cleanTitle,
  createIpcHandlers,
  isSessionId,
  isTrustedSender,
  notificationContent,
  type SettingKey,
  type SettingsView,
  trayTitle,
} from './shared/ipc';
import { createAdapter } from './terminal/adapter';
import { closeTerminalTab, defaultProcsOn, defaultTtyOf, inspectTab } from './terminal/close-tab';
import { resumeCommandIn } from './terminal/commands';
import { createEmbeddedTerminal } from './terminal/embedded';
import { startForkWatch } from './terminal/fork-watch';
import { openTerminalWindow, overlordCommand, overlordPrompt } from './terminal/open-window';
import type { OwnedLaunchRequest } from './terminal/owned-launch';
import { startOwnedChecked } from './terminal/owned-start';
import { createWakeWatch, nodeWakeStore } from './terminal/wake-watch';
import {
  listWorktrees,
  offerCleanup,
  removeWorktrees,
  type Verdict,
} from './terminal/worktree-cleanup';
import { AGENT_NAME } from './view';
import { createWatcher, type WatcherUpdate } from './watcher';

/** A launch whose hook hasn't claimed its code within this long is treated as failed (AC71). */
const OVERLORD_LAUNCH_PENDING_MS = 30_000;
const DUE_TICK_MS = 500;
// Often enough that "thinking 12s" counts visibly; a push is a few KB.
const AGE_TICK_MS = 5_000;
const DISCOVERY_MS = 30_000;
const BOUNDS_DEBOUNCE_MS = 500;
const DEFAULT_SIZE = { width: 420, height: 560 };
const INDEX_FILE = path.join(__dirname, 'index.html');
const INDEX_URL = pathToFileURL(INDEX_FILE).href;
const HELP_FILE = path.join(__dirname, 'help.html');

const log = (event: string, detail: Record<string, unknown> = {}) => {
  const line = `${new Date().toISOString()} ${event} ${JSON.stringify(detail)}\n`;
  process.stderr.write(line);
  const dir = app.getPath('logs');
  void mkdir(dir, { recursive: true })
    .then(() => appendFile(path.join(dir, 'main.log'), line))
    .catch(() => {});
};

const config = loadConfig(process.env);
const adapter = createAdapter(config.terminal);
const scheduler = new NotifyScheduler();
const notifications = new Map<string, Notification>();
const notifying = new Set<string>();
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

let win: BrowserWindow | null = null;
/** tmux session -> panes and the process tree, refreshed by the embedded terminal. */
let ownedPanes: OwnedPanes = new Map();
let processParents: ReadonlyMap<number, number> = new Map();
/** The tmux session the Nexus terminal is showing, or null when it is hidden or detached. */
let activeSession: string | null = null;
const embedded = createEmbeddedTerminal({
  getWindow: () => win,
  log,
  onOwned: ({ panes, parents }) => {
    const changed = panesKey(panes) !== panesKey(ownedPanes);
    ownedPanes = panes;
    processParents = parents;
    if (!changed) return;
    log('terminal.panes', { count: panes.size });
    render();
  },
  onActive: (name) => {
    activeSession = name;
    render();
  },
  // Approved env names come from settings once that UI exists.
  approvedEnv: () => [],
});
let helpWin: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayMenu: Menu | null = null;
let isQuitting = false;
let settings: Settings = defaultSettings();
let firstRun = false;
let records = new Map<string, SessionRecord>();
let hooked: SessionRecord[] = [];
/** When Nexus resumed each session here. Memory only: after a restart the badge is gone. */
const resumedAt = new Map<string, number>();
let discovered: SessionRecord[] = [];
let discoveredOnce = false;
let facts: ReadonlyMap<string, SessionFacts> = new Map();
let ledger: Ledger = {};
const ledgerFile = () => path.join(config.home, 'lineage.json');
const savedFile = path.join(config.home, 'saved-sessions.json');
const sessionDocs = createDocs({ nexusHome: config.home });

/** Ancestors and siblings from the lineage ledger, for the Documents popup. Cousins never count. */
const familyOf = (record: SessionRecord): Family => {
  const member = (id: string): FamilyMember => {
    const live = records.get(id);
    const entry = ledger[id];
    return {
      sessionId: id,
      agent: live?.agent ?? entry?.agent ?? '',
      title: live?.title || entry?.title || '',
      ...(live?.docs ? { docs: live.docs } : {}),
    };
  };
  const parentId = record.previousSessionId ?? ledger[record.sessionId]?.parentId;
  const parents = parentId ? [parentId, ...chainOf(ledger, parentId)] : [];
  const siblings = parentId
    ? Object.entries(ledger)
        .filter(([id, entry]) => entry.parentId === parentId && id !== record.sessionId)
        .map(([id]) => id)
    : [];
  return { parents: parents.map(member), siblings: siblings.map(member) };
};
const HANDOVER_SCRIPT = path.join(homedir(), '.ai', 'harness', 'hooks', 'handover.py');
const FORK_SCRIPT = path.join(homedir(), '.nexus', 'bin', 'nexus-fork');
const WORKTREE_SCRIPT = path.join(homedir(), '.nexus', 'bin', 'nexus-worktree');
const WORKTREE_ROOT = process.env.NEXUS_WORKTREES || path.join(homedir(), 'Projects', 'Worktrees');

const runWorktree = (args: string[]) =>
  new Promise<string>((resolve) => {
    if (!existsSync(WORKTREE_SCRIPT)) return resolve('');
    // Exit 1 means "unsafe"; the JSON on stdout says why, so it is read either way.
    execFile('python3', [WORKTREE_SCRIPT, ...args], { timeout: 180_000 }, (_error, stdout) =>
      resolve(String(stdout)),
    );
  });

/** cwds of running sessions, optionally leaving one out (the tab being closed). */
const liveCwds = (except?: string) =>
  [...records.values()]
    .filter((r) => r.sessionId !== except && r.state !== 'done' && !goneIds.has(r.sessionId))
    .map((r) => r.cwd);

const worktreeDialog = async (options: Electron.MessageBoxOptions) =>
  win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
let goneIds: ReadonlySet<string> = new Set();
let seeded = false;
let resumeScan = false;
let timers: NodeJS.Timeout[] = [];
let flushBounds = () => {};
let stopWatcher = () => {};
let stopBrief = () => {};
let stopFork = () => {};
let stopWake = () => {};
let stopTalk = () => {};
const briefWatcher = createBriefWatcher({
  aiHome: config.aiHome,
  onUpdate: (push) => win?.webContents.send(CH.brief, push),
});
/** Liveness sweep + process scan now, instead of waiting up to 30 s. */
let rescan = () => {};

const settingsView = (): SettingsView => ({
  keepOnTop: settings.keepOnTop,
  notifyDetails: settings.notifyDetails,
  firstRun,
});

const saveSettings = () => {
  try {
    writeSettings(settingsFile(), settings);
  } catch (error) {
    log('settings.write-failed', { error: String(error) });
  }
};

const snapshot = () =>
  derive([...records.values()], Date.now(), {
    staleMs: config.staleMs,
    dismissed: settings.dismissed,
    goneIds,
    facts,
    lineage: ledger,
    ownedIds: new Set(
      [...records.values()].filter((r) => routeOf(r).kind === 'owned').map((r) => r.sessionId),
    ),
    activeIds: new Set(
      [...records.values()]
        .filter((r) => {
          const target = routeOf(r);
          return target.kind === 'owned' && target.session === activeSession;
        })
        .map((r) => r.sessionId),
    ),
  });

const showWindow = () => {
  win?.show();
  win?.focus();
};

// Static page, no preload and no IPC: it can't reach the board's handlers.
const showHelp = () => {
  if (helpWin && !helpWin.isDestroyed()) {
    helpWin.show();
    helpWin.focus();
    return;
  }
  helpWin = new BrowserWindow({
    width: 760,
    height: 820,
    minWidth: 420,
    minHeight: 320,
    title: 'Nexus Help',
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  helpWin.once('ready-to-show', () => helpWin?.show());
  helpWin.on('closed', () => {
    helpWin = null;
  });
  void helpWin.loadFile(HELP_FILE);
};

const toggleSetting = (key: SettingKey, value: boolean) => {
  settings = { ...settings, [key]: value };
  if (key === 'keepOnTop') win?.setAlwaysOnTop(value, 'floating');
  saveSettings();
  buildMenus();
  render();
};

const buildMenus = () => {
  const keepOnTop: MenuItemConstructorOptions = {
    label: 'Keep on Top',
    type: 'checkbox',
    checked: settings.keepOnTop,
    click: (item) => toggleSetting('keepOnTop', item.checked),
  };
  const notifyDetails: MenuItemConstructorOptions = {
    label: 'Show Details in Notifications',
    type: 'checkbox',
    checked: settings.notifyDetails,
    click: (item) => toggleSetting('notifyDetails', item.checked),
  };
  const worktreeForks: MenuItemConstructorOptions = {
    label: 'Open Branches in a Worktree',
    type: 'checkbox',
    checked: settings.worktreeForks,
    click: (item) => {
      settings = { ...settings, worktreeForks: item.checked };
      saveSettings();
      buildMenus();
    },
  };
  const devTools: MenuItemConstructorOptions[] = app.isPackaged
    ? []
    : [{ label: 'View', submenu: [{ role: 'toggleDevTools' }, { role: 'reload' }] }];

  // The tray can sit behind the notch (T0), so the app menu must reach everything on its own.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { label: 'Show Nexus', accelerator: 'Cmd+0', click: showWindow },
          keepOnTop,
          notifyDetails,
          worktreeForks,
          { type: 'separator' },
          { role: 'hide' },
          { role: 'quit' },
        ],
      },
      { role: 'fileMenu' },
      { role: 'editMenu' },
      { label: 'Terminal', submenu: embedded.menu() },
      ...devTools,
      { role: 'windowMenu' },
      {
        role: 'help',
        submenu: [{ label: 'Nexus Help', accelerator: 'Cmd+?', click: showHelp }],
      },
    ]),
  );
  trayMenu = Menu.buildFromTemplate([
    { label: 'Show Nexus', click: showWindow },
    { label: 'Nexus Help', click: showHelp },
    keepOnTop,
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
};

const render = () => {
  const { rows, needsYouCount, overlord } = snapshot();
  tray?.setTitle(trayTitle(needsYouCount), { fontType: 'monospacedDigit' });
  app.dock?.setBadge(badgeText(needsYouCount));
  const push: BoardPush = {
    rows,
    needsYouCount,
    overlord,
    permission: adapter.permission,
    settings: settingsView(),
    tree: buildTree(ledger, rows, overlord, currentLinks()),
    talking: currentTalking(),
  };
  win?.webContents.send(CH.sessions, push);
};

// Ours to close: macOS also emits 'close' when a banner slides into Notification Centre,
// so only this path drops the reference. Dropping it early lets the object be GC'd and the
// later Notification Centre click is lost.
const closing = new WeakSet<Notification>();

const closeNotification = (id: string, reason: string) => {
  const notification = notifications.get(id);
  if (!notification) return;
  closing.add(notification);
  notifications.delete(id);
  notification.close();
  log('notification.closing', { id, reason });
};

const routeOf = (record: SessionRecord) =>
  routeTarget(record, classifyOwned(record, ownedPanes, processParents));

const ownedFocus = (session: string) => embedded.focus(session);
const ownedClose = (session: string) => embedded.close(session);

const isFrontmost = async (record: SessionRecord) => {
  if (adapter.permission !== 'granted' || !record.tty) return false;
  return (await adapter.selectedTty()) === record.tty;
};

const onNotificationClick = async (id: string) => {
  const record = records.get(id);
  const gone = goneIds.has(id);
  log('notification.click', { id, hasRecord: Boolean(record), gone, tty: record?.tty ?? null });
  const target = record && routeOf(record);
  if (target?.kind === 'owned') {
    const owned = await ownedFocus(target.session);
    log('notification.focus', { id, result: owned });
    return showWindow();
  }
  if (!record || gone || !record.tty) return showWindow();
  const result = await adapter.focus(record.tty);
  log('notification.focus', { id, result });
  if (result !== 'ok') showWindow();
  render();
};

// `scheduler.due` is one-shot per entry into needs-you; the in-flight set also stops a quick
// re-entry from stacking a second delivery while the frontmost check is still awaiting.
const notify = async (id: string) => {
  if (notifying.has(id)) return;
  notifying.add(id);
  try {
    await deliver(id);
  } finally {
    notifying.delete(id);
  }
};

const deliver = async (id: string) => {
  const record = records.get(id);
  if (!record || !Notification.isSupported() || (await isFrontmost(record))) return;
  // Re-check: the session may have left needs-you during the frontmost check.
  if (records.get(id)?.state !== 'needs-you' || goneIds.has(id)) return;
  closeNotification(id, 'replaced');
  const notification = new Notification(notificationContent(record, settings.notifyDetails));
  notification.on('click', () => void onNotificationClick(id));
  notification.on('close', () =>
    log('notification.close', {
      id,
      byUs: closing.has(notification),
      retained: notifications.get(id) === notification,
    }),
  );
  notification.on('failed', (_event, error) => log('notification.failed', { error }));
  notifications.set(id, notification);
  notification.show();
  log('notification.show', { id });
};

const observe = (initial: boolean) => {
  const now = Date.now();
  scheduler.observe(
    [...records.values()].map((record) => ({
      id: record.sessionId,
      state: effectiveState(record, now, config.staleMs),
      needsYouSince: record.needsYouSince,
      gone: goneIds.has(record.sessionId),
    })),
    now,
    { initial },
  );
  for (const id of scheduler.closeIds()) closeNotification(id, 'left-needs-you');
};

/** Open threads with a message in the last 30s; unreadable thread files count as quiet. */
const currentTalking = () => {
  const dir = path.join(config.home, 'threads');
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => /^t-[0-9a-f]{6}\.json$/.test(n));
  } catch {
    return [];
  }
  const parsed = names.flatMap((n): unknown[] => {
    try {
      return [JSON.parse(readFileSync(path.join(dir, n), 'utf8'))];
    } catch {
      return [];
    }
  });
  return talkingOf(parsed, Date.now());
};

const linksFile = () => path.join(config.home, 'links.json');
let links: { mtimeMs: number; table: Links } = { mtimeMs: -1, table: {} };

/** Re-read links.json only when it changed; a missing or bad file means no links. */
const currentLinks = (): Links => {
  try {
    const { mtimeMs } = statSync(linksFile());
    if (mtimeMs !== links.mtimeMs)
      links = { mtimeMs, table: parseLinks(readFileSync(linksFile(), 'utf8')) };
  } catch {
    links = { mtimeMs: -1, table: {} };
  }
  return links.table;
};

const loadLedger = () => {
  try {
    ledger = parseLedger(readFileSync(ledgerFile(), 'utf8'));
  } catch {
    ledger = {};
  }
};

/** Private, atomic, and only when an entry really changed (not just its last-seen time). */
const saveLedger = (next: Ledger) => {
  const changed = !sameLedger(ledger, next);
  ledger = next;
  if (!changed) return;
  const tmp = `${ledgerFile()}.tmp`;
  void writeFile(tmp, JSON.stringify(prune(next)), { mode: 0o600 })
    .then(() => rename(tmp, ledgerFile()))
    .catch((error: unknown) => log('lineage.write-failed', { error: String(error) }));
};

/** Archangel's own titles win, so search, sort, dialogs, the ledger and "(cont.)" all use them. */
const withTitles = (list: SessionRecord[]) =>
  list.map((record) => {
    const title = settings.titles[record.sessionId];
    return title ? { ...record, title, customTitle: true } : record;
  });

const MAX_TITLES = 500;

const renameSession = (id: string, title: string) => {
  const { [id]: _old, ...rest } = settings.titles;
  const titles = title ? { ...rest, [id]: title } : rest;
  // Keep the newest names; a very old renamed session just falls back to its automatic title.
  const kept = Object.fromEntries(Object.entries(titles).slice(-MAX_TITLES));
  settings = { ...settings, titles: kept };
  saveSettings();
  applyRecords();
  render();
};

const applyRecords = () => {
  const merged = withTitles(mergeRecords(hooked, discovered, goneIds)).map((record) =>
    applyResumed(record, resumedAt.get(record.sessionId)),
  );
  records = new Map(merged.map((record) => [record.sessionId, record]));
  const now = Date.now();
  saveLedger(merged.reduce((next, record) => remember(next, record, now), ledger));
  for (const id of notifications.keys())
    if (!records.has(id)) closeNotification(id, 'session-removed');
};

const onDiscovered = (next: SessionRecord[]) => {
  discovered = next;
  discoveredOnce = true;
  applyRecords();
  // Before the first hook scan, a push would show every session as state unknown.
  if (seeded) render();
};

/** AC11: a dead record that has sat still for two weeks moves to Saved sessions and its file goes. */
const moveExpired = () => {
  if (!seeded) return;
  const expired = expiredDead([...records.values()], goneIds, Date.now());
  for (const record of expired) {
    const command = resumeCommandIn(record.agent, record.cwd, record.sessionId);
    if (!command || !isSessionId(record.sessionId)) continue;
    try {
      const entry: SavedSession = {
        id: record.sessionId,
        title: cleanTitle(record.title || record.repo) || record.sessionId.slice(0, 8),
        agent: record.agent,
        cwd: record.cwd,
        repo: record.repo,
        command,
        savedAt: new Date().toISOString(),
      };
      writeSaved(savedFile, upsertSaved(readSaved(savedFile), entry));
      void rm(path.join(config.sessionsDir, `${record.sessionId}.json`), { force: true });
      log('record.expired', { id: record.sessionId });
    } catch {
      // Left in place; the next update tries again.
    }
  }
};

const onUpdate = (update: WatcherUpdate) => {
  hooked = update.records;
  goneIds = update.goneIds;
  applyRecords();

  // An empty update usually means the sessions dir is missing or unmounted: keep dismissals.
  // Before the first discovery scan, process-only sessions would look gone too.
  const dismissed =
    hooked.length > 0 && discoveredOnce
      ? expireDismissals(settings.dismissed, records.values())
      : settings.dismissed;
  if (Object.keys(dismissed).length !== Object.keys(settings.dismissed).length) {
    settings = { ...settings, dismissed };
    saveSettings();
  }

  moveExpired();
  observe(!seeded || resumeScan);
  seeded = true;
  resumeScan = false;
  render();
};

const dismiss = (id: string, key: DismissKey) => {
  settings = { ...settings, dismissed: { ...settings.dismissed, [id]: key } };
  saveSettings();
  render();
};

const overlordPromptNow = () =>
  overlordPrompt(
    path.join(config.aiHome, 'Briefs', `${localDate(new Date())}.brief.json`),
    config.sessionsDir,
  );

const startOwnedWith = async (req: OwnedLaunchRequest) => {
  const result = await startOwnedChecked(req, {
    ready: () => embedded.ready(),
    valid: (r) => embedded.validOwned(r, overlordPromptNow()),
    runWorktree,
    isDir: (dir) => {
      try {
        return statSync(dir).isDirectory();
      } catch {
        return false;
      }
    },
    start: (r) => embedded.startWith(r, overlordPromptNow()),
  });
  log('start.owned', { kind: req.kind, result });
  return result;
};

const handlers = createIpcHandlers({
  record: (id) => records.get(id),
  isGone: (id) => goneIds.has(id),
  routeOf,
  ownedFocus,
  ownedClose,
  focus: async (tty) => {
    const result = await adapter.focus(tty);
    log('focus.result', { tty, result });
    render();
    return result;
  },
  dismiss,
  settings: settingsView,
  setSetting: toggleSetting,
  copy: (text) => clipboard.writeText(text),
  confirmClose: async (record) => {
    const options = {
      type: 'warning' as const,
      buttons: ['Close Terminal', 'Hide Card Only', 'Cancel'],
      defaultId: 2,
      cancelId: 2,
      message: 'Close this terminal?',
      detail: [
        `${AGENT_NAME[record.agent] ?? record.agent}: ${record.title || record.sessionId.slice(0, 8)}`,
        [record.repo, record.tty.replace('/dev/', '')].filter(Boolean).join(' · '),
        '',
        'This ends the session running in that Terminal tab. Anything unsaved in it is lost.',
        ...[unsavedWarning(facts.get(record.sessionId))].filter(Boolean),
      ].join('\n'),
    };
    const { response } = win
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options);
    return response === 0 ? 'close' : response === 1 ? 'hide' : 'cancel';
  },
  afterClosed: async (record) => {
    const result = await offerCleanup(record.cwd, {
      root: WORKTREE_ROOT,
      run: runWorktree,
      liveCwds: () => liveCwds(record.sessionId),
      ask: async (verdict: Verdict) => {
        const { response } = await worktreeDialog({
          type: 'question',
          buttons: ['Delete Worktree Folder', 'Keep It'],
          defaultId: 1,
          cancelId: 1,
          message: 'This branch is pushed and clean. Delete its worktree folder?',
          detail: [
            `${AGENT_NAME[record.agent] ?? record.agent}: ${record.title || record.sessionId.slice(0, 8)}`,
            verdict.path ?? '',
            '',
            'Its commits are on origin, nothing is uncommitted, no ignored files matter, and nothing is running inside.',
            `The branch ${verdict.branch ?? ''} stays: git worktree add <dir> ${verdict.branch ?? '<branch>'} brings the folder back.`,
          ].join('\n'),
        });
        return response === 0 ? 'delete' : 'keep';
      },
      failed: async (verdict: Verdict) => {
        await worktreeDialog({
          type: 'warning',
          buttons: ['OK'],
          message: 'The worktree folder was kept.',
          detail: [verdict.path ?? record.cwd, '', ...verdict.reasons].join('\n'),
        });
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    log('worktree.cleanup', { id: record.sessionId, result });
  },
  listWorktrees: () => listWorktrees({ run: runWorktree, liveCwds: () => liveCwds() }),
  removeWorktrees: async (paths) => {
    const reply = await removeWorktrees(paths, {
      run: runWorktree,
      liveCwds: () => liveCwds(),
      confirm: async (targets, foreign) => {
        const names = targets.map((v) => `• ${v.path}${v.branch ? `  (${v.branch})` : ''}`);
        const { response, checkboxChecked } = await worktreeDialog(
          foreign
            ? {
                type: 'warning',
                buttons: ['Delete Folder', 'Cancel'],
                defaultId: 1,
                cancelId: 1,
                message: 'Delete a worktree Nexus did not make?',
                detail: [
                  ...names,
                  '',
                  "You or another tool made this one. Its commits are on origin and nothing in it looks unsaved, but Nexus can't know what else you use it for.",
                  'Only the folder goes; the branch stays.',
                ].join('\n'),
                checkboxLabel: 'I made this worktree and nothing in it is needed',
                checkboxChecked: false,
              }
            : {
                type: 'question',
                buttons: [
                  targets.length === 1 ? 'Delete Folder' : `Delete ${targets.length} Folders`,
                  'Cancel',
                ],
                defaultId: 1,
                cancelId: 1,
                message: `Delete ${targets.length === 1 ? 'this worktree folder' : `${targets.length} worktree folders`}?`,
                detail: [...names, '', 'Each is pushed, clean and unused. Branches stay.'].join(
                  '\n',
                ),
              },
        );
        return response === 0 && (!foreign || checkboxChecked === true);
      },
    });
    log('worktree.remove', {
      reply:
        typeof reply === 'string'
          ? reply
          : reply.map((v) => ({ path: v.path, removed: v.removed })),
    });
    return reply;
  },
  // The harness's own handover, now rather than at session end; skipped quietly if it isn't installed.
  writeHandover: (record) =>
    new Promise((resolve) => {
      if (!existsSync(HANDOVER_SCRIPT)) return resolve();
      const child = execFile(
        'python3',
        [HANDOVER_SCRIPT, 'end', '--harness', record.agent],
        { cwd: record.cwd, timeout: 20_000 },
        (error) => {
          log('handover.written', { id: record.sessionId, ok: !error });
          resolve();
        },
      );
      child.stdin?.end(JSON.stringify({ session_id: record.sessionId, cwd: record.cwd }));
    }),
  startOwned: (agent) => embedded.startStarter(agent),
  startOwnedWith,
  embeddedReady: () => embedded.ready(),
  resumeReady: (target) => embedded.resumeReady(target),
  // Only a definitely-dead pid counts as gone; no pid or any other error means it may be alive.
  agentAlive: async (record) => {
    if (!record.pid) return true;
    try {
      process.kill(record.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  },
  tabContent: (record) =>
    inspectTab(record.tty, record.pid, { procsOn: defaultProcsOn, ttyOf: defaultTtyOf }),
  confirmTransfer: async ({ record, lost }) => {
    const options = {
      type: 'warning' as const,
      buttons: ['Close Tab and Resume Here', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: 'Move this busy session into Nexus?',
      detail: [
        `${AGENT_NAME[record.agent] ?? record.agent}: ${record.title || record.sessionId.slice(0, 8)}`,
        '',
        'It is working right now. Its Terminal tab closes first, then the same session resumes here.',
        lost,
        ...[unsavedWarning(facts.get(record.sessionId))].filter(Boolean),
      ].join('\n'),
    };
    const { response } = win
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options);
    return response === 0 ? 'go' : 'cancel';
  },
  resumeOwned: async (target) => {
    const result = await embedded.resume(target);
    log('resume.owned', { id: target.id, result });
    if (result === 'opened') resumedAt.set(target.id, Date.now());
    return result;
  },
  startFreshOwned: async (target) => {
    const result = await embedded.startFresh(target);
    log('fresh.owned', { agent: target.agent, result });
    return result;
  },
  removeRecord: async (id) => {
    if (!isSessionId(id)) return;
    await rm(path.join(config.sessionsDir, `${id}.json`), { force: true });
  },
  canJudgeLiveness: () => seeded,
  openCommand: async (command) => {
    const result = await openTerminalWindow(command);
    log('open.result', { result });
    return result;
  },
  offerCloseOld: async (record) => {
    const options = {
      type: 'question' as const,
      buttons: ['Close Previous Terminal', 'Keep It Open'],
      defaultId: 0,
      cancelId: 1,
      message: 'New session started. Close the previous one?',
      detail: [
        `${AGENT_NAME[record.agent] ?? record.agent}: ${record.title || record.sessionId.slice(0, 8)}`,
        'The new terminal shows it as its parent session, so you can reopen it any time.',
        ...[unsavedWarning(facts.get(record.sessionId))].filter(Boolean),
      ].join('\n'),
    };
    const { response } = win
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options);
    return response === 0 ? 'close' : 'keep';
  },
  rename: renameSession,
  listDocs: async (record) =>
    docLinks(await sessionDocs.list(record, familyOf(record)), homedir(), Date.now()),
  openDoc: async (id, path) => {
    const result = await sessionDocs.open(id, path);
    log('doc.open', { id, result });
    return result;
  },
  worktreeForks: () => settings.worktreeForks,
  branchName: (record) =>
    `${record.title || record.sessionId.slice(0, 8)} (branch ${branchesOf(ledger, record.sessionId).length + 1})`,
  parentOf: (id) => {
    const parentId = records.get(id)?.previousSessionId ?? ledger[id]?.parentId;
    const parent = parentId ? ledger[parentId] : undefined;
    return parentId && parent ? { id: parentId, agent: parent.agent, cwd: parent.cwd } : undefined;
  },
  ledgerInfo: (id) => {
    const entry = ledger[id];
    return entry?.agent && entry.cwd ? { agent: entry.agent, cwd: entry.cwd } : undefined;
  },
  closeTty: async (tty) => {
    const result = await closeTerminalTab(tty);
    log('close.result', { tty, result });
    rescan();
    return result;
  },
  readBrief: () => readBrief(config.aiHome, new Date()),
  runBrief: async () => {
    const result = await runNow(process.getuid?.() ?? 0, defaultLaunchctl);
    log('brief.run-now', { result });
    return result;
  },
  setProvider: async (provider) => {
    const result = await setProvider(config.aiHome, provider);
    log('brief.set-provider', { provider, result });
    void briefWatcher.poll();
    return result === 'invalid' ? 'error' : result;
  },
  // Each write re-polls so the card hides or restores the item at once (AC63)
  setDeferral: async (id, mode, sig) => {
    const result = await setDeferral(config.aiHome, id, mode, sig, new Date());
    log('brief.defer', { id, mode, result });
    void briefWatcher.poll();
    return result;
  },
  clearDeferral: async (id) => {
    const result = await clearDeferral(config.aiHome, id);
    log('brief.undefer', { id, result });
    void briefWatcher.poll();
    return result;
  },
  openExternal: (url) => shell.openExternal(url),
  liveOverlord: () => {
    const id = snapshot().overlord?.id;
    return id === undefined ? undefined : records.get(id);
  },
  claimOverlordLaunch: async () => {
    // The hook reads $NEXUS_HOME/overlord.launch and deletes it once claimed (hooks/status.py overlord_launch)
    const file = path.join(path.dirname(config.sessionsDir), 'overlord.launch');
    const age = await stat(file).then(
      (s) => Date.now() - s.mtimeMs,
      () => Number.POSITIVE_INFINITY,
    );
    if (age < OVERLORD_LAUNCH_PENDING_MS) return null;
    const code = randomBytes(8).toString('hex');
    await writeFile(file, code, { mode: 0o600 });
    return code;
  },
  overlordCommand: (code) => overlordCommand(overlordPromptNow(), code),
  // Read fresh each time, so a save never overwrites edits made while Nexus was open.
  listSaved: () => readSaved(savedFile),
  storeSaved: (list) => writeSaved(savedFile, list),
  pair: (args) =>
    new Promise((resolve) => {
      if (!existsSync(FORK_SCRIPT)) return resolve(1);
      execFile('python3', [FORK_SCRIPT, 'pair', ...args], { timeout: 10_000 }, (error) =>
        resolve(error ? (typeof error.code === 'number' ? error.code : 1) : 0),
      );
    }),
});

const trusted = (event: IpcMainInvokeEvent) => {
  const ok = isTrustedSender(event, win, INDEX_URL);
  if (!ok) log('ipc.rejected', { url: event.senderFrame?.url ?? null });
  return ok;
};

const registerIpc = () => {
  ipcMain.handle(CH.focus, (event, id: unknown) =>
    trusted(event) ? handlers.focusSession(id) : 'invalid',
  );
  ipcMain.handle(CH.close, (event, id: unknown) =>
    trusted(event) ? handlers.closeSession(id) : 'invalid',
  );
  ipcMain.handle(CH.continue, async (event, id: unknown) => {
    if (!trusted(event)) return 'invalid';
    const reply = await handlers.continueSession(id);
    rescan();
    return reply;
  });
  ipcMain.handle(CH.rename, (event, id: unknown, title: unknown) =>
    trusted(event) ? handlers.renameSession(id, title) : false,
  );
  ipcMain.handle(CH.branch, async (event, id: unknown) => {
    if (!trusted(event)) return 'invalid';
    const reply = await handlers.branchSession(id);
    rescan();
    return reply;
  });
  ipcMain.handle(CH.transfer, async (event, id: unknown) => {
    if (!trusted(event)) return 'invalid';
    const reply = await handlers.transferSession(id);
    log('transfer.result', { id, reply });
    rescan();
    return reply;
  });
  ipcMain.handle(CH.startFresh, async (event, id: unknown) => {
    if (!trusted(event)) return 'invalid';
    const reply = await handlers.startFresh(id);
    rescan();
    return reply;
  });
  ipcMain.handle(CH.newSession, async (event, agent: unknown) => {
    if (!trusted(event)) return 'invalid';
    const reply = await handlers.newSession(agent);
    rescan();
    return reply;
  });
  ipcMain.handle(CH.docs, (event, id: unknown) => (trusted(event) ? handlers.listDocs(id) : []));
  ipcMain.handle(CH.listWorktrees, (event) => (trusted(event) ? handlers.listWorktrees() : []));
  ipcMain.handle(CH.removeWorktrees, (event, paths: unknown) =>
    trusted(event) ? handlers.removeWorktrees(paths) : 'invalid',
  );
  ipcMain.handle(CH.openDoc, (event, id: unknown, path: unknown) =>
    trusted(event) ? handlers.openDoc(id, path) : 'invalid',
  );
  ipcMain.handle(CH.openParent, (event, id: unknown) =>
    trusted(event) ? handlers.openParent(id) : 'invalid',
  );
  ipcMain.handle(CH.openSession, async (event, id: unknown) => {
    if (!trusted(event)) return 'invalid';
    const reply = await handlers.openSession(id);
    rescan();
    return reply;
  });
  ipcMain.handle(CH.getSettings, (event) => (trusted(event) ? handlers.getSettings() : null));
  ipcMain.handle(CH.setSetting, (event, key: unknown, value: unknown) =>
    trusted(event) ? handlers.setSetting(key, value) : false,
  );
  ipcMain.handle(CH.getBrief, (event) =>
    trusted(event) ? handlers.getBrief() : { brief: null, state: 'missing', provider: null },
  );
  ipcMain.handle(CH.runBrief, (event) => (trusted(event) ? handlers.runBrief() : 'error'));
  ipcMain.handle(CH.setBriefProvider, (event, value: unknown) =>
    trusted(event) ? handlers.setBriefProvider(value) : 'invalid',
  );
  ipcMain.handle(CH.deferBrief, (event, id: unknown, mode: unknown, sig: unknown) =>
    trusted(event) ? handlers.deferBriefItem(id, mode, sig) : 'invalid',
  );
  ipcMain.handle(CH.undeferBrief, (event, id: unknown) =>
    trusted(event) ? handlers.undeferBriefItem(id) : 'invalid',
  );
  ipcMain.handle(CH.openBriefUrl, (event, url: unknown) =>
    trusted(event) ? handlers.openBriefUrl(url) : 'invalid',
  );
  ipcMain.handle(CH.activateOverlord, async (event) => {
    if (!trusted(event)) return 'error';
    const result = await handlers.activateOverlord();
    log('overlord.activate', { result });
    return result;
  });
  ipcMain.handle(CH.copyResume, (event, id: unknown) =>
    trusted(event) ? handlers.copyResume(id) : '',
  );
  ipcMain.handle(CH.saveSession, (event, id: unknown) => {
    if (!trusted(event)) return 'invalid';
    const result = handlers.saveSession(id);
    log('saved.save', { result });
    return result;
  });
  ipcMain.handle(CH.listSaved, (event) => (trusted(event) ? handlers.listSaved() : []));
  ipcMain.handle(CH.openSaved, async (event, id: unknown) => {
    if (!trusted(event)) return 'invalid';
    const result = await handlers.openSaved(id);
    log('saved.open', { result });
    return result;
  });
  ipcMain.handle(CH.setLink, (event, a: unknown, b: unknown) =>
    trusted(event) ? handlers.setLink(a, b) : 'invalid',
  );
  ipcMain.handle(CH.unlinkSession, (event, id: unknown) =>
    trusted(event) ? handlers.unlinkSession(id) : 'invalid',
  );
  ipcMain.handle(CH.editSaved, (event, id: unknown, change: unknown) =>
    trusted(event) ? handlers.editSaved(id, change) : false,
  );
  ipcMain.handle(CH.removeSaved, (event, id: unknown) =>
    trusted(event) ? handlers.removeSaved(id) : false,
  );
  ipcMain.handle(CH.openAutomation, async (event) => {
    if (trusted(event)) await shell.openExternal(AUTOMATION_SETTINGS_URL);
  });
};

const hardenContents = () => {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-redirect', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
};

const createWindow = () => {
  const workAreas = screen.getAllDisplays().map((display) => display.workArea);
  const bounds = visibleBounds(settings.bounds, workAreas) ?? DEFAULT_SIZE;
  const window = new BrowserWindow({
    ...bounds,
    minWidth: 320,
    minHeight: 240,
    show: false,
    title: 'Nexus',
    alwaysOnTop: settings.keepOnTop,
    // macOS otherwise spends the first click on an inactive window just activating it,
    // so clicking a card from Terminal needed two clicks.
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (settings.keepOnTop) window.setAlwaysOnTop(true, 'floating');

  let boundsTimer: NodeJS.Timeout | undefined;
  const writeBounds = () => {
    boundsTimer = undefined;
    settings = { ...settings, bounds: window.getBounds() };
    saveSettings();
  };
  const saveBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(writeBounds, BOUNDS_DEBOUNCE_MS);
  };
  flushBounds = () => {
    if (boundsTimer === undefined) return;
    clearTimeout(boundsTimer);
    writeBounds();
  };
  window.on('moved', saveBounds);
  window.on('resized', saveBounds);
  window.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    window.hide();
  });
  window.once('ready-to-show', () => window.show());
  window.webContents.on('did-finish-load', render);
  void window.loadFile(INDEX_FILE);
  return window;
};

const createTray = () => {
  const created = new Tray(nativeImage.createEmpty());
  created.setToolTip('Nexus');
  // Left click shows the window (AC14); the menu is on right click.
  created.on('click', showWindow);
  created.on('right-click', () => {
    if (trayMenu) created.popUpContextMenu(trayMenu);
  });
  return created;
};

const start = () => {
  for (const warning of config.warnings) log('config.warning', { warning });

  loadLedger();
  const loaded = readSettings(settingsFile());
  settings = loaded.settings;
  firstRun = loaded.firstRun;
  if (firstRun) saveSettings();

  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);

  registerIpc();
  embedded.registerIpc();
  buildMenus();
  win = createWindow();
  embedded.attachTo(win);
  void embedded.launch();
  tray = createTray();
  render();

  const watcher = createWatcher({ dir: config.sessionsDir, reap: config.reap, onUpdate });
  watcher.start();
  stopWatcher = watcher.stop;
  briefWatcher.start();
  stopBrief = briefWatcher.stop;
  // `nexus-fork` (chat: "branch", "handover") asks the app to open sessions in the embedded terminal.
  stopFork = startForkWatch({
    home: config.home,
    uid: process.getuid?.() ?? -1,
    record: (id) => {
      const record = records.get(id);
      const title = settings.titles[id];
      return record && { ...record, title: title || record.title };
    },
    startOwnedWith,
    log,
  });
  // Redraw when the set of talking pairs changes, including when a conversation goes quiet.
  let talkKey = '[]';
  const talkTimer = setInterval(() => {
    const key = JSON.stringify(currentTalking().map((t) => [t.from, t.to]));
    if (key === talkKey) return;
    talkKey = key;
    render();
  }, 2000);
  stopTalk = () => clearInterval(talkTimer);
  // A thread message waiting for an idle Nexus terminal starts that agent's turn (hooks/family_thread.py).
  stopWake = createWakeWatch({
    ...embedded.tmuxTools(),
    sessions: () =>
      [...records.values()].map((r) => {
        const target = routeOf(r);
        return {
          sessionId: r.sessionId,
          state: r.state,
          waitingFor: r.waitingFor,
          updated: r.updated,
          tmuxName: target.kind === 'owned' ? target.session : undefined,
        };
      }),
    store: nodeWakeStore(config.home),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log,
  }).start();

  // Sessions started before the hooks were installed only show up as processes.
  const discovery = createDiscovery();
  const repoFacts = createFacts({ nexusHome: config.home });
  const discover = () =>
    void discovery
      .scan()
      .then(onDiscovered)
      .then(() => repoFacts.scan([...records.values()]))
      .then((next) => {
        facts = next;
        render();
      })
      .catch((error: unknown) => log('discovery.failed', { error: String(error) }));
  discover();
  rescan = () => {
    void watcher.sweep().catch((error: unknown) => log('sweep.failed', { error: String(error) }));
    discover();
  };

  timers = [
    setInterval(() => {
      for (const id of scheduler.due(Date.now())) {
        notify(id).catch((error: unknown) => log('notify.failed', { id, error: String(error) }));
      }
    }, DUE_TICK_MS),
    setInterval(render, AGE_TICK_MS),
    setInterval(discover, DISCOVERY_MS),
    setInterval(() => void embedded.refresh(), DISCOVERY_MS),
  ];

  // After wake, the first scan only seeds the scheduler (AC20).
  powerMonitor.on('resume', () => {
    resumeScan = true;
    void watcher
      .poll()
      .then(() => {
        if (resumeScan) observe(true);
      })
      .catch((error: unknown) => log('resume.poll-failed', { error: String(error) }))
      .finally(() => {
        resumeScan = false;
      });
  });
};

const shutdown = () => {
  embedded.shutdown();
  flushBounds();
  stopWatcher();
  stopBrief();
  stopFork();
  stopWake();
  stopTalk();
  for (const timer of timers) clearInterval(timer);
  timers = [];
  for (const id of [...notifications.keys()]) closeNotification(id, 'shutdown');
};

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  hardenContents();
  app.on('second-instance', showWindow);
  app.on('activate', (_event, hasVisibleWindows) => {
    log('app.activate', { hasVisibleWindows });
    showWindow();
  });
  app.on('before-quit', () => {
    isQuitting = true;
    shutdown();
  });
  app.on('window-all-closed', () => {
    // Stay alive: tray, badge and notifications keep working with the window hidden (AC15).
  });
  void app.whenReady().then(start);
}
