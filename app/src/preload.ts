import { contextBridge, ipcRenderer } from 'electron';

const api = {
  spike: true,
  focusTarget: (): Promise<void> => ipcRenderer.invoke('spike:focus-target'),
} as const;

contextBridge.exposeInMainWorld('nexus', api);

export type NexusApi = typeof api;
