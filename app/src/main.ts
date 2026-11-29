import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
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
import { type DismissKey, derive, effectiveState, expireDismissals } from './core/board';
import { loadConfig } from './core/config';
import type { SessionRecord } from './core/record';
import { NotifyScheduler } from './core/scheduler';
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
  createIpcHandlers,
  isTrustedSender,
  notificationContent,
  type SettingKey,
  type SettingsView,
  trayTitle,
} from './shared/ipc';
import { createAdapter } from './terminal/adapter';
import { createWatcher, type WatcherUpdate } from './watcher';

const DUE_TICK_MS = 500;
const AGE_TICK_MS = 30_000;
const BOUNDS_DEBOUNCE_MS = 500;
const DEFAULT_SIZE = { width: 420, height: 560 };
const INDEX_FILE = path.join(__dirname, 'index.html');
const INDEX_URL = pathToFileURL(INDEX_FILE).href;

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
let tray: Tray | null = null;
let trayMenu: Menu | null = null;
let isQuitting = false;
let settings: Settings = defaultSettings();
let firstRun = false;
let records = new Map<string, SessionRecord>();
let goneIds: ReadonlySet<string> = new Set();
let seeded = false;
let resumeScan = false;
let timers: NodeJS.Timeout[] = [];
let flushBounds = () => {};
let stopWatcher = () => {};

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
  });

const showWindow = () => {
  win?.show();
  win?.focus();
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
          { type: 'separator' },
          { role: 'hide' },
          { role: 'quit' },
        ],
      },
      { role: 'fileMenu' },
      { role: 'editMenu' },
      ...devTools,
      { role: 'windowMenu' },
    ]),
  );
  trayMenu = Menu.buildFromTemplate([
    { label: 'Show Nexus', click: showWindow },
    keepOnTop,
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
};

const render = () => {
  const { rows, needsYouCount } = snapshot();
  tray?.setTitle(trayTitle(needsYouCount), { fontType: 'monospacedDigit' });
  app.dock?.setBadge(badgeText(needsYouCount));
  const push: BoardPush = {
    rows,
    needsYouCount,
    permission: adapter.permission,
    settings: settingsView(),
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

const isFrontmost = async (record: SessionRecord) => {
  if (adapter.permission !== 'granted' || !record.tty) return false;
  return (await adapter.selectedTty()) === record.tty;
};

const onNotificationClick = async (id: string) => {
  const record = records.get(id);
  const gone = goneIds.has(id);
  log('notification.click', { id, hasRecord: Boolean(record), gone, tty: record?.tty ?? null });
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

const onUpdate = (update: WatcherUpdate) => {
  records = new Map(update.records.map((record) => [record.sessionId, record]));
  goneIds = update.goneIds;
  for (const id of notifications.keys())
    if (!records.has(id)) closeNotification(id, 'session-removed');

  // An empty update usually means the sessions dir is missing or unmounted: keep dismissals.
  const dismissed =
    records.size > 0 ? expireDismissals(settings.dismissed, records.values()) : settings.dismissed;
  if (Object.keys(dismissed).length !== Object.keys(settings.dismissed).length) {
    settings = { ...settings, dismissed };
    saveSettings();
  }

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

const handlers = createIpcHandlers({
  record: (id) => records.get(id),
  isGone: (id) => goneIds.has(id),
  focus: async (tty) => {
    const result = await adapter.focus(tty);
    if (result === 'denied') log('focus.denied');
    render();
    return result;
  },
  dismiss,
  settings: settingsView,
  setSetting: toggleSetting,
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
  ipcMain.handle(CH.dismiss, (event, id: unknown) =>
    trusted(event) ? handlers.dismissSession(id) : false,
  );
  ipcMain.handle(CH.getSettings, (event) => (trusted(event) ? handlers.getSettings() : null));
  ipcMain.handle(CH.setSetting, (event, key: unknown, value: unknown) =>
    trusted(event) ? handlers.setSetting(key, value) : false,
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

  const loaded = readSettings(settingsFile());
  settings = loaded.settings;
  firstRun = loaded.firstRun;
  if (firstRun) saveSettings();

  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);

  registerIpc();
  buildMenus();
  win = createWindow();
  tray = createTray();
  render();

  const watcher = createWatcher({ dir: config.sessionsDir, reap: config.reap, onUpdate });
  watcher.start();
  stopWatcher = watcher.stop;

  timers = [
    setInterval(() => {
      for (const id of scheduler.due(Date.now())) {
        notify(id).catch((error: unknown) => log('notify.failed', { id, error: String(error) }));
      }
    }, DUE_TICK_MS),
    setInterval(render, AGE_TICK_MS),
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
  flushBounds();
  stopWatcher();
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
