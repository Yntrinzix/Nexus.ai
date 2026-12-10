import { isAbsolute } from 'node:path';

export type AgentCommand = 'cortex' | 'copilot';
export interface SpawnFs {
  realpathSync: (p: string) => string;
  statSync: (p: string) => { isDirectory: () => boolean };
}
export type SpawnResult =
  | { ok: true; command: AgentCommand; cwd: string }
  | { ok: false; reason: string };

export const isAgentCommand = (v: unknown): v is AgentCommand => v === 'cortex' || v === 'copilot';

export const resolveSpawn = (command: unknown, folder: unknown, fs: SpawnFs): SpawnResult => {
  if (!isAgentCommand(command)) return { ok: false, reason: 'command not allowed' };
  if (typeof folder !== 'string' || !isAbsolute(folder))
    return { ok: false, reason: 'folder must be an absolute path' };
  try {
    const cwd = fs.realpathSync(folder);
    if (!fs.statSync(cwd).isDirectory()) return { ok: false, reason: 'folder is not a directory' };
    return { ok: true, command, cwd };
  } catch {
    return { ok: false, reason: 'folder is not accessible' };
  }
};
