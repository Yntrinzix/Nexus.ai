import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, Notification, nativeImage, Tray } from 'electron';

// T0 spike only: proves notification, badge and focus-by-tty from the ad-hoc-signed .app.
const LOG_FILE = '/Users/t828819/Projects/nexus/app/docs/spike-T0.log';
const TTY_PATTERN = /^\/dev\/ttys\d{1,4}$/;
const PERMISSION_UNKNOWN_TIMEOUT_MS = 120_000;

const FOCUS_SCRIPT = `on run argv
  set wanted to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is wanted then
          if miniaturized of w then set miniaturized of w to false
          set selected of t to true
          set index of w to 1
          activate
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  return "not-found"
end run`;

const log = (event: string, detail: Record<string, unknown> = {}): void => {
  const line = `${new Date().toISOString()} ${event} ${JSON.stringify(detail)}\n`;
  try {
    mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, line);
  } catch {
    // A spike log failure must not crash the app; stderr still has it.
  }
  process.stderr.write(line);
};

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let focusInFlight = false;
const liveNotifications = new Set<Notification>();

const spikeTty = (): string | null => {
  const tty = process.env.NEXUS_SPIKE_TTY ?? '';
  return TTY_PATTERN.test(tty) ? tty : null;
};

const focusTty = (): void => {
  const tty = spikeTty();
  if (!tty) {
    log('focus.invalid-tty', { NEXUS_SPIKE_TTY: process.env.NEXUS_SPIKE_TTY ?? null });
    return;
  }
  if (focusInFlight) {
    log('focus.busy', { tty });
    return;
  }
  focusInFlight = true;
  log('osascript.start', { tty });
  execFile(
    'osascript',
    ['-e', FOCUS_SCRIPT, tty],
    { timeout: PERMISSION_UNKNOWN_TIMEOUT_MS },
    (err, stdout, stderr) => {
      focusInFlight = false;
      log('osascript.result', {
        tty,
        exitCode: err ? (err.code ?? null) : 0,
        signal: err?.signal ?? null,
        killed: err?.killed ?? false,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        denied: /\(-1743\)/.test(stderr),
      });
    },
  );
};

const showNotification = (): void => {
  if (!Notification.isSupported()) {
    log('notification.unsupported');
    return;
  }
  const n = new Notification({ title: 'Nexus spike', body: 'Needs you', silent: false });
  n.on('show', () => log('notification.show'));
  n.on('failed', (_e, error) => log('notification.failed', { error }));
  n.on('click', () => {
    log('notification.click');
    win?.show();
    focusTty();
  });
  n.on('close', () => {
    log('notification.close');
    liveNotifications.delete(n);
  });
  liveNotifications.add(n);
  n.show();
};

const setCount = (n: number): void => {
  tray?.setTitle(n ? `🔴${n}` : '◯', { fontType: 'monospacedDigit' });
  app.dock?.setBadge(n ? String(n) : '');
  log('badge.set', {
    requested: String(n),
    dockBadge: app.dock?.getBadge() ?? null,
    trayTitle: tray?.getTitle() ?? null,
  });
};

const createWindow = (): BrowserWindow => {
  const w = new BrowserWindow({
    width: 420,
    height: 320,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  w.on('close', (e) => {
    if (isQuitting) return;
    e.preventDefault();
    w.hide();
  });
  w.loadFile(path.join(__dirname, 'index.html'));
  return w;
};

const createTray = (): Tray => {
  const t = new Tray(nativeImage.createEmpty());
  t.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show', click: () => win?.show() },
      { label: `Focus tty ${spikeTty() ?? '(NEXUS_SPIKE_TTY unset/invalid)'}…`, click: focusTty },
      { label: 'Send test notification', click: showNotification },
      { label: 'Open DevTools', click: () => win?.webContents.openDevTools({ mode: 'detach' }) },
      { type: 'separator' },
      { label: 'Quit', accelerator: 'Cmd+Q', click: () => app.quit() },
    ]),
  );
  return t;
};

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('web-contents-created', (_e, wc) => {
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
  app.on('second-instance', () => win?.show());
  app.on('before-quit', () => {
    isQuitting = true;
  });
  app.on('window-all-closed', () => {
    // Stay alive in the menu bar.
  });
  app.on('activate', () => win?.show());

  ipcMain.handle('spike:focus-target', (e) => {
    if (!win || e.sender !== win.webContents) {
      log('ipc.rejected', { channel: 'spike:focus-target', url: e.senderFrame?.url ?? null });
      return;
    }
    log('ipc.focus-target');
    focusTty();
  });

  app.whenReady().then(() => {
    log('app.ready', {
      isPackaged: app.isPackaged,
      version: app.getVersion(),
      tty: spikeTty(),
      execPath: process.execPath,
    });
    win = createWindow();
    tray = createTray();
    setCount(1);
    showNotification();
  });
}
