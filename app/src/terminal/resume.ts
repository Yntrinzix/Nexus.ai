import { shellQuote } from './commands';
import { isAgentCommand, resolveSpawn, type SpawnFs } from './spawn-policy';

/** Same rule as isSessionId; kept here so nothing free-form reaches the pty. */
const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** A resume that is already gone after this long did not take. */
export const EARLY_EXIT_MS = 5000;

export type ResumeSpawn =
  | { ok: true; command: 'cortex' | 'copilot'; cwd: string; launch: string }
  | { ok: false; reason: string };

/**
 * The tmux launch for `<agent> --resume <id>` in the record's folder, or `fallbackFolder` when
 * that folder is gone. Never carries the
 * permission-skipping flags: a resumed agent asks for approvals like any other.
 */
export const resolveResume = (
  agent: unknown,
  id: unknown,
  folder: unknown,
  fs: SpawnFs,
  fallbackFolder?: string,
): ResumeSpawn => {
  if (!isAgentCommand(agent)) return { ok: false, reason: 'command not allowed' };
  if (typeof id !== 'string' || id.startsWith('.') || !SESSION_ID.test(id))
    return { ok: false, reason: 'session id not allowed' };
  let spawn = resolveSpawn(agent, folder, fs);
  // The agent finds a session by id, so a deleted folder must not strand it.
  if (!spawn.ok && spawn.reason === 'folder is not accessible' && fallbackFolder)
    spawn = resolveSpawn(agent, fallbackFolder, fs);
  if (!spawn.ok) return spawn;
  const launch =
    agent === 'copilot'
      ? `copilot --resume=${shellQuote(id)}`
      : `cortex --resume ${shellQuote(id)}`;
  return { ...spawn, launch };
};

/** `running` also when liveness can't be read: a failure is only claimed when it is certain. */
export const watchEarlyExit = async (o: {
  sleep: (ms: number) => Promise<void>;
  alive: () => Promise<boolean>;
}): Promise<'running' | 'exited'> => {
  await o.sleep(EARLY_EXIT_MS);
  try {
    return (await o.alive()) ? 'running' : 'exited';
  } catch {
    return 'running';
  }
};
