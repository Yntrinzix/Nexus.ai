import { contextBridge, ipcRenderer } from 'electron';
import type { BriefPush } from './core/brief';
import type { DocLinkGroup } from './core/docs';
import type { SavedEdit, SavedSession } from './core/saved';
import {
  type BoardPush,
  type BranchReply,
  CH,
  type CloseReply,
  type ContinueReply,
  type DeferReply,
  type FocusReply,
  type LinkReply,
  type OpenDocReply,
  type OpenSavedReply,
  type OpenUrlReply,
  type OverlordReply,
  type ParentReply,
  type RemoveWorktreesReply,
  type RunBriefReply,
  type SaveReply,
  type SetProviderReply,
  type SettingKey,
  type SettingsView,
  type TransferReply,
  type WorktreeVerdict,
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
  /** ✕ on a card: main asks, then closes the Terminal tab or hides the card. */
  closeSession: (id: string): Promise<CloseReply> => ipcRenderer.invoke(CH.close, id),
  /** Handover + same agent in a new window; main then offers to close this one. */
  continueSession: (id: string): Promise<ContinueReply> => ipcRenderer.invoke(CH.continue, id),
  /** A new session branched from this one; it recalls this one's history only when asked. */
  branchSession: (id: string): Promise<BranchReply> => ipcRenderer.invoke(CH.branch, id),
  /** A new Copilot or Cortex terminal; main builds the command. */
  newSession: (agent: 'copilot' | 'cortex'): Promise<BranchReply> =>
    ipcRenderer.invoke(CH.newSession, agent),
  /** Moves a Terminal.app session into the embedded tmux terminal; main checks and asks first. */
  transferSession: (id: string): Promise<TransferReply> => ipcRenderer.invoke(CH.transfer, id),
  /** A dead card: a new session of the same agent in the same folder; main builds the command. */
  startFresh: (id: string): Promise<BranchReply> => ipcRenderer.invoke(CH.startFresh, id),
  /** Documents and knowledge behind a session, grouped. */
  listDocs: (id: string): Promise<DocLinkGroup[]> => ipcRenderer.invoke(CH.docs, id),
  /** Every worktree under ~/Projects/Worktrees, with why each one isn't safe to delete. */
  listWorktrees: (): Promise<WorktreeVerdict[]> => ipcRenderer.invoke(CH.listWorktrees),
  /** Deletes worktree folders (never branches) after main re-checks and confirms. */
  removeWorktrees: (paths: string[]): Promise<RemoveWorktreesReply> =>
    ipcRenderer.invoke(CH.removeWorktrees, paths),
  /** Opens a listed document in VS Code (Markdown preview for ~/.ai docs). */
  openDoc: (id: string, path: string): Promise<OpenDocReply> =>
    ipcRenderer.invoke(CH.openDoc, id, path),
  /** Your own card title; '' goes back to the automatic one. */
  renameSession: (id: string, title: string): Promise<boolean> =>
    ipcRenderer.invoke(CH.rename, id, title),
  /** Jump to the parent's tab, or reopen it if it's closed. */
  openParent: (id: string): Promise<ParentReply> => ipcRenderer.invoke(CH.openParent, id),
  /** Tree tab: focus a live session, or resume a closed one in a new terminal. */
  openSession: (id: string): Promise<ParentReply> => ipcRenderer.invoke(CH.openSession, id),
  /** Subscribes to Morning Brief pushes. Returns an unsubscribe function. */
  onBrief: (callback: (push: BriefPush) => void) => {
    const listener = (_event: unknown, push: BriefPush) => callback(push);
    ipcRenderer.on(CH.brief, listener);
    return () => {
      ipcRenderer.removeListener(CH.brief, listener);
    };
  },
  getBrief: (): Promise<BriefPush> => ipcRenderer.invoke(CH.getBrief),
  /** Kicks the launchd brief job; main runs nothing else. */
  runBrief: (): Promise<RunBriefReply> => ipcRenderer.invoke(CH.runBrief),
  setBriefProvider: (provider: string): Promise<SetProviderReply> =>
    ipcRenderer.invoke(CH.setBriefProvider, provider),
  /** Hides a brief item via deferred.json; main validates every argument. */
  deferBriefItem: (id: string, mode: string, sig: string): Promise<DeferReply> =>
    ipcRenderer.invoke(CH.deferBrief, id, mode, sig),
  undeferBriefItem: (id: string): Promise<DeferReply> => ipcRenderer.invoke(CH.undeferBrief, id),
  /** Opens a GitHub or Jira link; main refuses anything else. */
  openBriefUrl: (url: string): Promise<OpenUrlReply> => ipcRenderer.invoke(CH.openBriefUrl, url),
  /** Focuses the live Overlord, else opens one; main builds the command. */
  activateOverlord: (): Promise<OverlordReply> => ipcRenderer.invoke(CH.activateOverlord),
  getSettings: (): Promise<SettingsView> => ipcRenderer.invoke(CH.getSettings),
  setSetting: (key: SettingKey, value: boolean): Promise<boolean> =>
    ipcRenderer.invoke(CH.setSetting, key, value),
  openAutomationSettings: (): Promise<void> => ipcRenderer.invoke(CH.openAutomation),
  /** Copies the session's resume command; resolves to it, or '' when there is none. */
  copyResume: (id: string): Promise<string> => ipcRenderer.invoke(CH.copyResume, id),
  /** Keeps the session's resume command on the Saved sessions tab. */
  saveSession: (id: string): Promise<SaveReply> => ipcRenderer.invoke(CH.saveSession, id),
  listSaved: (): Promise<SavedSession[]> => ipcRenderer.invoke(CH.listSaved),
  /** Focuses the saved session's tab, or opens a new terminal resuming it. */
  openSaved: (id: string): Promise<OpenSavedReply> => ipcRenderer.invoke(CH.openSaved, id),
  editSaved: (id: string, change: SavedEdit): Promise<boolean> =>
    ipcRenderer.invoke(CH.editSaved, id, change),
  removeSaved: (id: string): Promise<boolean> => ipcRenderer.invoke(CH.removeSaved, id),
  /** Links two sessions, as if by `nexus-fork pair link`. */
  setLink: (a: string, b: string): Promise<LinkReply> => ipcRenderer.invoke(CH.setLink, a, b),
  /** Drops all of one session's links. */
  unlinkSession: (id: string): Promise<LinkReply> => ipcRenderer.invoke(CH.unlinkSession, id),
};

contextBridge.exposeInMainWorld('nexus', api);

export type NexusApi = typeof api;
