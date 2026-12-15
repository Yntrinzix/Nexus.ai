import { type DismissKey, dismissKey, type RowView } from '../core/board';
import {
  type BriefPush,
  type DeferMode,
  isDeferId,
  isDeferMode,
  isOpenableUrl,
  isProvider,
  isSig,
  type Provider,
} from '../core/brief';
import { resumeCommand } from '../core/discover';
import type { DocLinkGroup } from '../core/docs';
import type { ActionTarget } from '../core/owned';
import type { SessionRecord } from '../core/record';
import { removeSaved, type SavedSession, upsertSaved } from '../core/saved';
import type { TreeGraph } from '../core/tree';
import type { FocusResult, Permission } from '../terminal/adapter';
import {
  branchCommand,
  continueCommand,
  newSessionCommand,
  resumeCommandIn,
} from '../terminal/commands';

/** Bundled into both main and the sandboxed preload, so it must stay free of Node and Electron. */
export const CH = {
  sessions: 'sessions:update',
  focus: 'session:focus',
  getSettings: 'settings:get',
  setSetting: 'settings:set',
  openAutomation: 'automation:open',
  copyResume: 'session:copy-resume',
  saveSession: 'saved:save',
  listSaved: 'saved:list',
  openSaved: 'saved:open',
  removeSaved: 'saved:remove',
  close: 'session:close',
  continue: 'session:continue',
  openParent: 'session:open-parent',
  openSession: 'session:open-any',
  rename: 'session:rename',
  branch: 'session:branch',
  newSession: 'session:new',
  docs: 'session:docs',
  listWorktrees: 'worktrees:list',
  removeWorktrees: 'worktrees:remove',
  openDoc: 'session:open-doc',
  brief: 'brief:update',
  getBrief: 'brief:get',
  runBrief: 'brief:run-now',
  setBriefProvider: 'brief:set-provider',
  deferBrief: 'brief:defer',
  undeferBrief: 'brief:undefer',
  openBriefUrl: 'brief:open-url',
  activateOverlord: 'overlord:activate',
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
  /** The pinned Overlord session, or null when none is running (AC70). */
  overlord?: RowView | null;
  needsYouCount: number;
  /** Automation permission; `denied` means show the -1743 banner (AC25). */
  permission: Permission;
  /** Pushed too, so tray/app-menu toggles reach the window. */
  settings: SettingsView;
  /** The Tree tab: live sessions with their closed family. */
  tree?: TreeGraph;
}

/** `invalid`: the argument failed validation and nothing happened (AC32). */
export type FocusReply = FocusResult | 'invalid';

/** ✕ on a card. `hidden`: dismissed only (asked for, or nothing live to close). */
export type CloseReply =
  | 'closed'
  | 'hidden'
  | 'cancelled'
  | 'not-found'
  | 'still-running'
  | 'error'
  | 'invalid';

export type CloseChoice = 'close' | 'hide' | 'cancel';

/** `opened`: new terminal, old one kept. `replaced`: new terminal, old one closed as offered. */
export type ContinueReply = 'opened' | 'replaced' | 'denied' | 'error' | 'invalid';

/** `opened`: a new branch session in a new window. */
export type BranchReply = 'opened' | 'denied' | 'error' | 'invalid';

/** One worktree as `nexus-worktree check|list` judged it. `nexus`: made by a Nexus branch. */
export interface WorktreeVerdict {
  safe: boolean;
  path: string | null;
  branch: string | null;
  nexus: boolean;
  reasons: string[];
  removed?: boolean;
}

/** The rows asked for, each with `removed`; or why nothing was attempted. */
export type RemoveWorktreesReply = WorktreeVerdict[] | 'cancelled' | 'invalid';

export type OpenDocReply = 'opened' | 'not-listed' | 'missing' | 'no-vscode' | 'error' | 'invalid';

/** `not-installed`: launchd doesn't know `ai.nexus.brief` (run `install.py --brief`). */
export type RunBriefReply = 'started' | 'not-installed' | 'error';

/** `invalid`: not one of none/cortex/copilot, so config.json was left alone (AC18). */
export type SetProviderReply = 'saved' | 'invalid' | 'error';

/** `invalid`: bad id/mode/sig; `error`: write failed or deferred.json is malformed (left untouched). */
export type DeferReply = 'saved' | 'invalid' | 'error';

/** `invalid`: not a GitHub or Jira browse URL, so nothing was opened (AC64). */
export type OpenUrlReply = 'opened' | 'invalid' | 'error';

/** `focused`: the live Overlord's tab. `opened`: a new Overlord terminal (AC71). */
/** `pending`: a launch is already under way (its hook hasn't recorded the session yet). */
export type OverlordReply = 'focused' | 'opened' | 'pending' | 'denied' | 'error';

/** `updated`: it was already saved; its title and command were refreshed. */
export type SaveReply = 'saved' | 'updated' | 'invalid' | 'error';

/** `focused`: it is still running, so its own tab. `opened`: a new terminal resuming it. */
export type OpenSavedReply = 'focused' | 'opened' | 'denied' | 'error' | 'invalid';

/** `focused`: the parent's own tab. `reopened`: a new terminal resuming the closed parent. */
export type ParentReply = 'focused' | 'reopened' | 'denied' | 'error' | 'unknown' | 'invalid';

export interface ParentInfo {
  agent: string;
  cwd: string;
}

export const isSessionId = (value: unknown): value is string =>
  typeof value === 'string' && !value.startsWith('.') && /^[A-Za-z0-9._-]{1,128}$/.test(value);

export const TITLE_MAX = 80;

/**
 * A card title typed by Archangel: one line, no control characters, at most TITLE_MAX characters.
 * '' means "go back to the automatic title". null: not a string, so nothing changes.
 */
export const cleanTitle = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const flat = [...value]
    .map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return [...flat].slice(0, TITLE_MAX).join('');
};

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
  /** Owned (Nexus tmux) records must never reach the Terminal.app `focus`/`closeTty` paths. */
  routeOf?: (record: SessionRecord) => ActionTarget;
  ownedFocus?: (session: string) => Promise<FocusResult | 'unsupported'>;
  /** `gone`: no such session any more. `cancelled`: the user declined; the card stays. */
  ownedClose?: (session: string) => Promise<'closed' | 'unsupported' | 'gone' | 'cancelled'>;
  dismiss: (id: string, key: DismissKey) => void;
  settings: () => SettingsView;
  setSetting: (key: SettingKey, value: boolean) => void;
  copy?: (text: string) => void;
  /** Native confirmation in main; the renderer never decides to close a tab. */
  confirmClose?: (record: SessionRecord) => Promise<CloseChoice>;
  closeTty?: (tty: string) => Promise<Exclude<CloseReply, 'hidden' | 'cancelled' | 'invalid'>>;
  /** After a tab closes: offers to delete its branch worktree when safe. Never awaited by the close. */
  afterClosed?: (record: SessionRecord) => Promise<unknown>;
  /** Writes the harness handover now (best effort). */
  writeHandover?: (record: SessionRecord) => Promise<void>;
  /** Opens a new Terminal window running a command main built itself. */
  openCommand?: (command: string) => Promise<'opened' | 'denied' | 'error'>;
  /** Starts a new session in the embedded tmux terminal; `unavailable` falls back to `openCommand`. */
  startOwned?: (agent: string) => Promise<'opened' | 'unavailable' | 'error'>;
  /** Asked after the new terminal opens; `close` ends the old one. */
  offerCloseOld?: (record: SessionRecord) => Promise<'close' | 'keep'>;
  /** The session's documents, grouped; main remembers what it listed. */
  listDocs?: (record: SessionRecord) => Promise<DocLinkGroup[]>;
  /** Every worktree under ~/Projects/Worktrees, judged now. */
  listWorktrees?: () => Promise<WorktreeVerdict[]>;
  /** Re-judges, confirms natively, then removes; main validates `paths` itself. */
  removeWorktrees?: (paths: unknown) => Promise<RemoveWorktreesReply>;
  /** Opens one listed document in VS Code. */
  openDoc?: (id: string, path: string) => Promise<OpenDocReply>;
  /** "<title> (branch N)" for the next branch of a session. */
  branchName?: (record: SessionRecord) => string;
  /** Branches get their own git worktree; defaults to on. */
  worktreeForks?: () => boolean;
  /** The moment of branching; injectable for tests. */
  now?: () => Date;
  /** Saves or clears Archangel's own title for a session. */
  rename?: (id: string, title: string) => void;
  /** The ledger's parent of a session, with where it ran. */
  parentOf?: (id: string) => (ParentInfo & { id: string }) | undefined;
  /** Where any session in the ledger ran, for the Tree tab's resume. */
  ledgerInfo?: (id: string) => ParentInfo | undefined;
  /** The latest brief as main read it. */
  readBrief?: () => Promise<BriefPush>;
  /** `launchctl kickstart` on the brief job; nothing else (AC17). */
  runBrief?: () => Promise<RunBriefReply>;
  setProvider?: (provider: Provider) => Promise<Exclude<SetProviderReply, 'invalid'>>;
  /** Writes deferred.json only; never GitHub or Jira (AC64). */
  setDeferral?: (id: string, mode: DeferMode, sig: string | null) => Promise<DeferReply>;
  clearDeferral?: (id: string) => Promise<DeferReply>;
  /** shell.openExternal; injectable so tests prove a bad URL never reaches it. */
  openExternal?: (url: string) => Promise<void>;
  /** The live Overlord session, if any (AC70). */
  liveOverlord?: () => SessionRecord | undefined;
  /** Writes a one-time launch code, or null while a recent launch is still pending (AC71). */
  claimOverlordLaunch?: () => Promise<string | null>;
  /** The full Overlord launch command for a code; main builds it from its own paths (AC71, AC72). */
  overlordCommand?: (code: string) => string | null;
  /** The saved-sessions list as main last read or wrote it. */
  listSaved?: () => SavedSession[];
  /** Writes the whole list; throws when the write fails. */
  storeSaved?: (list: SavedSession[]) => void;
}

/** Validated IPC handlers. Main adds the sender check; these see only the raw arguments. */
export const createIpcHandlers = (deps: IpcDeps) => {
  const owned = (record: SessionRecord) => {
    const target = deps.routeOf?.(record);
    return target?.kind === 'owned' ? target.session : undefined;
  };
  /** A live owned session is focused in Nexus; it is never resumed or focused as a Terminal tab. */
  const focusOwned = async (live: SessionRecord | undefined): Promise<ParentReply | undefined> => {
    const session = live && !deps.isGone?.(live.sessionId) ? owned(live) : undefined;
    if (!session) return undefined;
    const result = (await deps.ownedFocus?.(session)) ?? 'unsupported';
    if (result === 'ok') return 'focused';
    return result === 'denied' ? 'denied' : 'unknown';
  };
  const openOrResume = async (id: string, info: ParentInfo): Promise<ParentReply> => {
    const live = deps.record(id);
    const ownedReply = await focusOwned(live);
    if (ownedReply) return ownedReply;
    if (live?.tty && !deps.isGone?.(live.sessionId)) {
      const result = await deps.focus(live.tty);
      if (result === 'ok') return 'focused';
      if (result === 'denied') return 'denied';
    }
    const command = resumeCommandIn(info.agent, info.cwd, id);
    if (!command || !deps.openCommand) return 'unknown';
    const opened = await deps.openCommand(command);
    return opened === 'opened' ? 'reopened' : opened;
  };
  return {
    focusSession: async (id: unknown): Promise<FocusReply> => {
      const record = isSessionId(id) ? deps.record(id) : undefined;
      if (!record) return 'invalid';
      if (deps.isGone?.(record.sessionId)) return 'not-found';
      const session = owned(record);
      if (session) {
        const result = (await deps.ownedFocus?.(session)) ?? 'unsupported';
        return result === 'unsupported' ? 'not-found' : result;
      }
      return record.tty ? deps.focus(record.tty) : 'not-found';
    },
    /** Main builds the command from its own record, so the renderer never chooses clipboard text. */
    copyResume: (id: unknown): string => {
      const record = isSessionId(id) ? deps.record(id) : undefined;
      const command =
        record && !record.sessionId.startsWith('proc-')
          ? resumeCommand(record.agent, record.sessionId)
          : '';
      if (command) deps.copy?.(command);
      return command;
    },
    /** Keeps a session's resume command, built by main from its own record, for later. */
    saveSession: (id: unknown): SaveReply => {
      const record = isSessionId(id) ? deps.record(id) : undefined;
      if (!record || record.sessionId.startsWith('proc-') || !deps.listSaved || !deps.storeSaved)
        return 'invalid';
      // null for an unknown agent or a session with no folder: nothing that could reopen it.
      const command = resumeCommandIn(record.agent, record.cwd, record.sessionId);
      if (!command) return 'invalid';
      const list = deps.listSaved();
      const known = list.some((saved) => saved.id === record.sessionId);
      const entry: SavedSession = {
        id: record.sessionId,
        title: cleanTitle(record.title || record.repo) || record.sessionId.slice(0, 8),
        agent: record.agent,
        cwd: record.cwd,
        repo: record.repo,
        command,
        savedAt: (deps.now?.() ?? new Date()).toISOString(),
      };
      try {
        deps.storeSaved(upsertSaved(list, entry));
      } catch {
        return 'error';
      }
      return known ? 'updated' : 'saved';
    },
    listSaved: (): SavedSession[] => deps.listSaved?.() ?? [],
    /** Its tab if it is still running, else a new terminal resuming it where it ran. */
    openSaved: async (id: unknown): Promise<OpenSavedReply> => {
      const saved = isSessionId(id)
        ? deps.listSaved?.().find((entry) => entry.id === id)
        : undefined;
      if (!saved) return 'invalid';
      const live = deps.record(saved.id);
      const ownedReply = await focusOwned(live);
      if (ownedReply === 'focused' || ownedReply === 'denied') return ownedReply;
      if (ownedReply) return 'error';
      if (live?.tty && !deps.isGone?.(live.sessionId)) {
        const result = await deps.focus(live.tty);
        if (result === 'ok') return 'focused';
        if (result === 'denied') return 'denied';
      }
      // Rebuilt, never read back: the file could have been edited to hold any shell text.
      const command = resumeCommandIn(saved.agent, saved.cwd, saved.id);
      if (!command || !deps.openCommand) return 'invalid';
      return deps.openCommand(command);
    },
    removeSaved: (id: unknown): boolean => {
      const list = deps.listSaved?.() ?? [];
      if (!isSessionId(id) || !list.some((saved) => saved.id === id) || !deps.storeSaved)
        return false;
      try {
        deps.storeSaved(removeSaved(list, id));
        return true;
      } catch {
        return false;
      }
    },
    /**
     * Asks, then closes the session's Terminal tab or just hides the card. A session that is gone
     * or has no tab is hidden without asking: there is nothing to close, and its tty may now
     * belong to an unrelated tab.
     */
    closeSession: async (id: unknown): Promise<CloseReply> => {
      const record = isSessionId(id) ? deps.record(id) : undefined;
      if (!record) return 'invalid';
      const hide = (): CloseReply => {
        deps.dismiss(record.sessionId, dismissKey(record));
        return 'hidden';
      };
      const session = owned(record);
      if (session) {
        if (deps.isGone?.(record.sessionId)) return hide();
        const result = (await deps.ownedClose?.(session)) ?? 'unsupported';
        if (result === 'closed') return 'closed';
        return result === 'cancelled' ? 'cancelled' : hide();
      }
      if (!record.tty || deps.isGone?.(record.sessionId) || !deps.confirmClose || !deps.closeTty)
        return hide();
      const choice = await deps.confirmClose(record);
      if (choice === 'cancel') return 'cancelled';
      if (choice === 'hide') return hide();
      const reply = await deps.closeTty(record.tty);
      if (reply === 'closed') deps.afterClosed?.(record).catch(() => {});
      return reply;
    },
    /** Writes a handover, opens the same agent in a new window pointed at it, then offers to close the old tab. */
    continueSession: async (id: unknown): Promise<ContinueReply> => {
      const record = isSessionId(id) ? deps.record(id) : undefined;
      if (!record || record.sessionId.startsWith('proc-') || !deps.openCommand) return 'invalid';
      const command = continueCommand(record.agent, record.cwd, record.sessionId, record.title);
      if (!command) return 'invalid';
      await deps.writeHandover?.(record);
      const opened = await deps.openCommand(command);
      if (opened !== 'opened') return opened;
      const live = record.tty !== '' && !owned(record) && !deps.isGone?.(record.sessionId);
      if (!live || !deps.offerCloseOld || !deps.closeTty) return 'opened';
      if ((await deps.offerCloseOld(record)) !== 'close') return 'opened';
      return (await deps.closeTty(record.tty)) === 'closed' ? 'replaced' : 'opened';
    },
    /** The parent's tab if it's still open, else a new terminal resuming it where it ran. */
    openParent: async (id: unknown): Promise<ParentReply> => {
      const child = isSessionId(id) ? deps.record(id) : undefined;
      if (!child) return 'invalid';
      const parent = deps.parentOf?.(child.sessionId);
      return parent ? openOrResume(parent.id, parent) : 'unknown';
    },
    /** Any session on the Tree tab: its own tab if live, else resumed where it ran. */
    openSession: async (id: unknown): Promise<ParentReply> => {
      if (!isSessionId(id) || id.startsWith('proc-')) return 'invalid';
      const live = deps.record(id);
      const info =
        deps.ledgerInfo?.(id) ?? (live ? { agent: live.agent, cwd: live.cwd } : undefined);
      return info ? openOrResume(id, info) : 'unknown';
    },
    /** A new session that starts small and recalls the parent's history only when asked. */
    branchSession: async (id: unknown): Promise<BranchReply> => {
      const record = isSessionId(id) ? deps.record(id) : undefined;
      if (!record || record.sessionId.startsWith('proc-') || !deps.openCommand) return 'invalid';
      const at = (deps.now?.() ?? new Date()).toISOString();
      const name =
        deps.branchName?.(record) ?? `${record.title || record.sessionId.slice(0, 8)} (branch)`;
      const command = branchCommand(
        record.agent,
        record.cwd,
        record.sessionId,
        record.title,
        at,
        name,
        deps.worktreeForks?.() ?? true,
      );
      return command ? deps.openCommand(command) : 'invalid';
    },
    /** A fresh Copilot (--yolo) or Cortex (--bypass) session in its own home folder, in tmux when it can. */
    newSession: async (agent: unknown): Promise<BranchReply> => {
      const command = typeof agent === 'string' ? newSessionCommand(agent) : null;
      if (!command || typeof agent !== 'string') return 'invalid';
      const owned = deps.startOwned ? await deps.startOwned(agent) : 'unavailable';
      if (owned !== 'unavailable') return owned;
      return deps.openCommand ? deps.openCommand(command) : 'invalid';
    },
    listWorktrees: async (): Promise<WorktreeVerdict[]> => (await deps.listWorktrees?.()) ?? [],
    removeWorktrees: async (paths: unknown): Promise<RemoveWorktreesReply> =>
      deps.removeWorktrees ? deps.removeWorktrees(paths) : 'invalid',
    listDocs: async (id: unknown): Promise<DocLinkGroup[]> => {
      const record = isSessionId(id) ? deps.record(id) : undefined;
      return record && deps.listDocs ? deps.listDocs(record) : [];
    },
    openDoc: async (id: unknown, path: unknown): Promise<OpenDocReply> => {
      if (!isSessionId(id) || typeof path !== 'string' || !deps.openDoc) return 'invalid';
      return deps.openDoc(id, path);
    },
    renameSession: (id: unknown, title: unknown): boolean => {
      const record = isSessionId(id) ? deps.record(id) : undefined;
      const clean = cleanTitle(title);
      if (!record || clean === null || !deps.rename) return false;
      deps.rename(record.sessionId, clean);
      return true;
    },
    getBrief: async (): Promise<BriefPush> =>
      deps.readBrief ? deps.readBrief() : { brief: null, state: 'missing', provider: null },
    runBrief: async (): Promise<RunBriefReply> => (deps.runBrief ? deps.runBrief() : 'error'),
    setBriefProvider: async (value: unknown): Promise<SetProviderReply> =>
      isProvider(value) && deps.setProvider ? deps.setProvider(value) : 'invalid',
    deferBriefItem: async (id: unknown, mode: unknown, sig: unknown): Promise<DeferReply> => {
      if (!isDeferId(id) || !isDeferMode(mode) || !deps.setDeferral) return 'invalid';
      if (mode === 'change' && !isSig(sig)) return 'invalid';
      return deps.setDeferral(id, mode, isSig(sig) ? sig : null);
    },
    undeferBriefItem: async (id: unknown): Promise<DeferReply> =>
      isDeferId(id) && deps.clearDeferral ? deps.clearDeferral(id) : 'invalid',
    openBriefUrl: async (url: unknown): Promise<OpenUrlReply> => {
      if (!isOpenableUrl(url) || !deps.openExternal) return 'invalid';
      try {
        await deps.openExternal(url);
        return 'opened';
      } catch {
        return 'error';
      }
    },
    /**
     * Focuses the live Overlord, else starts one (AC71). A record whose terminal is gone gets a fresh launch rather
     * than blocking Activate; a launch still waiting for its hook blocks a second one.
     */
    activateOverlord: async (): Promise<OverlordReply> => {
      const live = deps.liveOverlord?.();
      if (live?.tty) {
        const result = await deps.focus(live.tty);
        if (result === 'ok') return 'focused';
        if (result === 'denied') return 'denied';
      }
      if (!deps.openCommand || !deps.overlordCommand || !deps.claimOverlordLaunch) return 'error';
      const code = await deps.claimOverlordLaunch();
      if (code === null) return 'pending';
      const command = deps.overlordCommand(code);
      return command === null ? 'error' : deps.openCommand(command);
    },
    getSettings: (): SettingsView => deps.settings(),
    setSetting: (key: unknown, value: unknown): boolean => {
      if (!isSettingKey(key) || typeof value !== 'boolean') return false;
      deps.setSetting(key, value);
      return true;
    },
  };
};

export type IpcHandlers = ReturnType<typeof createIpcHandlers>;
