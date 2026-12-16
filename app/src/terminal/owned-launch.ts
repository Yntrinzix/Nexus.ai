import { LAUNCH_CODE, launchCode, shellQuote } from './commands';
import { type AgentCommand, resolveSpawn, type SpawnFs } from './spawn-policy';

/**
 * The structured request for starting Branch, Continue and Overlord in the embedded terminal.
 * Never a shell string: main resolves it into the one launch it builds itself.
 */
export type OwnedLaunchRequest =
  | {
      kind: 'continue' | 'branch';
      agent: string;
      cwd: string;
      prompt: string;
      env: Record<string, string>;
      /** Branch only: make a git worktree of `cwd` under this name first (main does it). */
      worktreeSlug?: string;
    }
  | { kind: 'overlord'; code: string };

export type OwnedLaunch =
  | {
      ok: true;
      command: AgentCommand;
      cwd: string;
      launch: string;
      env: Record<string, string>;
    }
  | { ok: false; reason: string };

/** The only env names a launch may set; credential-like and reserved names are never among them. */
export const LAUNCH_ENV_NAMES = [
  'NEXUS_PREVIOUS_SESSION',
  'NEXUS_SESSION_TITLE',
  'NEXUS_LINK_KIND',
  'NEXUS_ROLE',
] as const;

const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;
const hasControlChar = (value: string) =>
  [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
const CONTINUE_KEYS = ['kind', 'agent', 'cwd', 'prompt', 'env', 'worktreeSlug'];

const refuse = (reason: string): OwnedLaunch => ({ ok: false, reason });
const onlyKeys = (req: object, allowed: readonly string[]) =>
  Object.keys(req).every((key) => allowed.includes(key));

/** A continue/branch env: parent id and title always, the branch marker only for a branch. */
const continueEnv = (env: unknown, kind: 'continue' | 'branch'): Record<string, string> | null => {
  if (typeof env !== 'object' || env === null) return null;
  const entries = Object.entries(env);
  const allowed = LAUNCH_ENV_NAMES.filter((name) => name !== 'NEXUS_ROLE');
  const valid = entries.every(
    ([name, value]) =>
      allowed.some((known) => known === name) &&
      typeof value === 'string' &&
      !hasControlChar(value),
  );
  const values = Object.fromEntries(entries);
  const parent = values.NEXUS_PREVIOUS_SESSION;
  const link = values.NEXUS_LINK_KIND;
  const parentOk = typeof parent === 'string' && !parent.startsWith('.') && SESSION_ID.test(parent);
  const linkOk = link === undefined || (kind === 'branch' && link === 'branch');
  return valid && parentOk && linkOk ? values : null;
};

export const resolveOwnedLaunch = (
  req: unknown,
  fs: SpawnFs,
  opts: { home: string; overlordPrompt?: string },
): OwnedLaunch => {
  if (typeof req !== 'object' || req === null) return refuse('request not allowed');
  const { kind } = req as { kind?: unknown };
  if (kind === 'overlord') {
    const { code } = req as { code?: unknown };
    if (!onlyKeys(req, ['kind', 'code']) || typeof code !== 'string' || !LAUNCH_CODE.test(code))
      return refuse('launch code not allowed');
    if (!opts.overlordPrompt) return refuse('no overlord prompt');
    const spawn = resolveSpawn('cortex', opts.home, fs);
    if (!spawn.ok) return spawn;
    return {
      ...spawn,
      launch: `~/.ai/harness/bin/overlord -- ${shellQuote(opts.overlordPrompt)}`,
      env: { NEXUS_ROLE: `overlord:${code}` },
    };
  }
  if (kind !== 'continue' && kind !== 'branch') return refuse('request kind not allowed');
  if (!onlyKeys(req, CONTINUE_KEYS)) return refuse('request field not allowed');
  const { agent, cwd, prompt, env } = req as Record<string, unknown>;
  const spawn = resolveSpawn(agent, cwd, fs);
  if (!spawn.ok) return spawn;
  if (typeof prompt !== 'string' || prompt === '') return refuse('prompt not allowed');
  const checked = continueEnv(env, kind);
  if (!checked) return refuse('env not allowed');
  const quoted = shellQuote(prompt);
  return {
    ...spawn,
    launch: spawn.command === 'copilot' ? `copilot -i ${quoted}` : `cortex ${quoted}`,
    env: checked,
  };
};

/** A branch or continue (it has a parent link) gets a fresh code made here, so only its first session claims the title and link. */
export const withLaunchCode = <T extends { env: Record<string, string> }>(launch: T): T =>
  'NEXUS_PREVIOUS_SESSION' in launch.env
    ? { ...launch, env: { ...launch.env, NEXUS_LAUNCH: launchCode() } }
    : launch;
