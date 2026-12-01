import { execFile } from 'node:child_process';

export {
  branchCommand,
  branchPrompt,
  continueCommand,
  continuePrompt,
  overlordCommand,
  overlordPrompt,
  resumeCommandIn,
  shellQuote,
} from './commands';

/**
 * Opens a new Terminal window running a command. Terminal's AppleScript can open windows but not
 * tabs (a tab would need Accessibility to fake ⌘T). The command is passed as an argument, never
 * spliced into the script, and every value inside it is single-quoted for the shell.
 */

export type OpenResult = 'opened' | 'denied' | 'error';

export const OPEN_SCRIPT = `on run argv
  tell application "Terminal"
    do script (item 1 of argv)
    activate
  end tell
  return "ok"
end run`;

export type ScriptRunner = (
  script: string,
  args: readonly string[],
) => Promise<{ code: number; stderr: string }>;

const runOsascript: ScriptRunner = (script, args) =>
  new Promise((resolve) => {
    execFile('osascript', ['-e', script, ...args], { timeout: 15_000 }, (error, _stdout, stderr) =>
      resolve({ code: error ? 1 : 0, stderr: String(stderr) }),
    );
  });

export const openTerminalWindow = async (
  command: string,
  run: ScriptRunner = runOsascript,
): Promise<OpenResult> => {
  const { code, stderr } = await run(OPEN_SCRIPT, [command]);
  if (code === 0) return 'opened';
  return /\(-1743\)/.test(stderr) ? 'denied' : 'error';
};
