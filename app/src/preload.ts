import { contextBridge, ipcRenderer } from 'electron';
import {
  type BoardPush,
  CH,
  type FocusReply,
  type SettingKey,
  type SettingsView,
} from './shared/ipc';

// Sandboxed preload: esbuild inlines ./shared/ipc so this stays one file requiring only electron.
const api = {
  /** Subscribes to board pushes. Returns an unsubscribe function. */
  onSessions: (callback: (push: BoardPush) => void) => {
    // Drop the IpcRendererEvent: its `sender` is the full ipcRenderer.
    const listener = (_event: unknown, push: BoardPush) => callback(push);
    ipcRenderer.on(CH.sessions, listener);
    return () => {
      ipcRenderer.removeListener(CH.sessions, listener);
    };
  },
  focusSession: (id: string): Promise<FocusReply> => ipcRenderer.invoke(CH.focus, id),
  dismissSession: (id: string): Promise<boolean> => ipcRenderer.invoke(CH.dismiss, id),
  getSettings: (): Promise<SettingsView> => ipcRenderer.invoke(CH.getSettings),
  setSetting: (key: SettingKey, value: boolean): Promise<boolean> =>
    ipcRenderer.invoke(CH.setSetting, key, value),
  openAutomationSettings: (): Promise<void> => ipcRenderer.invoke(CH.openAutomation),
};

contextBridge.exposeInMainWorld('nexus', api);

export type NexusApi = typeof api;
