import { type DismissKey, dismissKey, type RowView } from '../core/board';
import type { SessionRecord } from '../core/record';
import type { FocusResult, Permission } from '../terminal/adapter';

/** Bundled into both main and the sandboxed preload, so it must stay free of Node and Electron. */
export const CH = {
  sessions: 'sessions:update',
  focus: 'session:focus',
  dismiss: 'session:dismiss',
  getSettings: 'settings:get',
  setSetting: 'settings:set',
  openAutomation: 'automation:open',
} as const;

export const AUTOMATION_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation';

export const SETTING_KEYS = ['keepOnTop', 'notifyDetails'] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

export interface SettingsView {
  keepOnTop: boolean;
  notifyDetails: boolean;
  /** True on the first launch (no settings file yet): show the Notifications hint (T0 finding). */
  firstRun: boolean;
}

export interface BoardPush {
  rows: RowView[];
  needsYouCount: number;
  /** Automation permission; `denied` means show the -1743 banner (AC25). */
  permission: Permission;
  /** Pushed too, so tray/app-menu toggles reach the window. */
  settings: SettingsView;
}

/** `invalid`: the argument failed validation and nothing happened (AC32). */
export type FocusReply = FocusResult | 'invalid';

export const isSessionId = (value: unknown): value is string =>
  typeof value === 'string' && !value.startsWith('.') && /^[A-Za-z0-9._-]{1,128}$/.test(value);

export const isSettingKey = (value: unknown): value is SettingKey =>
  SETTING_KEYS.some((key) => key === value);

export const badgeText = (count: number) => (count > 0 ? String(count) : '');

export const trayTitle = (count: number) => (count > 0 ? `🔴${count}` : '◯');

/** Generic body by default so prompt text stays off the lock screen (AC41). */
export const notificationContent = (record: SessionRecord, notifyDetails: boolean) => ({
  title: `${record.repo || record.sessionId.slice(0, 8)} needs you`,
  body: notifyDetails && record.waitingFor ? record.waitingFor : 'Open Nexus',
});

interface SenderEvent<WebContents, Frame> {
  sender: WebContents;
  senderFrame: (Frame & { url: string }) | null;
}

interface TrustedWindow<WebContents, Frame> {
  webContents: WebContents & { mainFrame: Frame };
}

/** Only our window's main frame showing our index.html may call IPC (QA-T0-004/006). */
export const isTrustedSender = <WebContents, Frame>(
  event: SenderEvent<WebContents, Frame>,
  win: TrustedWindow<WebContents, Frame> | null,
  indexUrl: string,
) =>
  win !== null &&
  event.sender === win.webContents &&
  event.senderFrame !== null &&
  event.senderFrame === win.webContents.mainFrame &&
  event.senderFrame.url === indexUrl;

export interface IpcDeps {
  record: (id: string) => SessionRecord | undefined;
  /** Dead pid + detached tty: its tty may now belong to an unrelated tab. */
  isGone?: (id: string) => boolean;
  focus: (tty: string) => Promise<FocusResult>;
  dismiss: (id: string, key: DismissKey) => void;
  settings: () => SettingsView;
  setSetting: (key: SettingKey, value: boolean) => void;
}

/** Validated IPC handlers. Main adds the sender check; these see only the raw arguments. */
export const createIpcHandlers = (deps: IpcDeps) => ({
  focusSession: async (id: unknown): Promise<FocusReply> => {
    const record = isSessionId(id) ? deps.record(id) : undefined;
    if (!record) return 'invalid';
    if (deps.isGone?.(record.sessionId)) return 'not-found';
    return record.tty ? deps.focus(record.tty) : 'not-found';
  },
  dismissSession: (id: unknown): boolean => {
    const record = isSessionId(id) ? deps.record(id) : undefined;
    if (!record) return false;
    deps.dismiss(record.sessionId, dismissKey(record));
    return true;
  },
  getSettings: (): SettingsView => deps.settings(),
  setSetting: (key: unknown, value: unknown): boolean => {
    if (!isSettingKey(key) || typeof value !== 'boolean') return false;
    deps.setSetting(key, value);
    return true;
  },
});

export type IpcHandlers = ReturnType<typeof createIpcHandlers>;
