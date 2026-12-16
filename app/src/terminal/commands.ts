/**
 * Shell commands Nexus types into a new Terminal window. Pure and free of Node, because
 * shared/ipc.ts (bundled into the sandboxed preload) uses them. Every value is single-quoted.
 */

const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

export const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Ties the title and parent link to this one launch: agents the session starts inherit them but not the claim. */
export const launchCode = () =>
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

const agentName = (agent: string) => (agent === 'copilot' ? 'Copilot' : 'Cortex');

/** First prompt for a continuation. The SessionStart hook already points the agent at the handover. */
export const continuePrompt = (agent: string, id: string, title: string) =>
  [
    `Continuing from ${agentName(agent)} session ${id}${title ? ` ("${title}")` : ''}, whose context was getting long.`,
    'The session-start hook points you at the handover for this branch when there is one: read it first.',
    agent === 'cortex'
      ? `For more detail, run: cortex conversations transcript --output=json ${id}`
      : `The previous Copilot session id is ${id}.`,
    'Then summarise where things stand in a few lines and ask me what is next.',
  ].join(' ');

export const continueName = (title: string, parentId: string) =>
  `${title || parentId.slice(0, 8)} (cont.)`;

/** `cd <cwd> && NEXUS_PREVIOUS_SESSION=<id> <agent> <prompt>`; null if anything can't be made safe. */
export const continueCommand = (agent: string, cwd: string, parentId: string, title: string) => {
  if (!SESSION_ID.test(parentId) || (agent !== 'cortex' && agent !== 'copilot') || !cwd)
    return null;
  const prompt = shellQuote(continuePrompt(agent, parentId, title));
  const launch = agent === 'copilot' ? `copilot -i ${prompt}` : `cortex ${prompt}`;
  // The hook titles the new card after its parent; it would otherwise be the prompt's first words.
  const name = continueName(title, parentId);
  return `cd ${shellQuote(cwd)} && NEXUS_LAUNCH=${launchCode()} NEXUS_PREVIOUS_SESSION=${shellQuote(parentId)} NEXUS_SESSION_TITLE=${shellQuote(name)} ${launch}`;
};

/** Where a fresh session starts, and the flag that skips its permission prompts. Hook guards still apply. */
export const NEW_SESSION = {
  copilot: { folder: '~/.copilot', launch: 'copilot --yolo' },
  cortex: { folder: '~/.snowflake/cortex', launch: 'cortex --bypass' },
} as const;

/** `cd <folder> && <agent> <flag>` for a new session; null for any other agent. */
export const newSessionCommand = (agent: string) => {
  if (agent !== 'copilot' && agent !== 'cortex') return null;
  const { folder, launch } = NEW_SESSION[agent];
  return `cd ${folder} && ${launch}`;
};

/** Reopens a closed session where it ran. */
export const resumeCommandIn = (agent: string, cwd: string, id: string) => {
  if (!SESSION_ID.test(id) || (agent !== 'cortex' && agent !== 'copilot') || !cwd) return null;
  const resume =
    agent === 'copilot'
      ? `copilot --resume=${shellQuote(id)}`
      : `cortex --resume ${shellQuote(id)}`;
  return `cd ${shellQuote(cwd)} && ${resume}`;
};

/** A new session of the same agent where the old one ran; never carries a permission-skipping flag. */
export const freshCommandIn = (agent: string, cwd: string) =>
  (agent === 'cortex' || agent === 'copilot') && cwd ? `cd ${shellQuote(cwd)} && ${agent}` : null;

/** Where Nexus installs its recall helper; short, so the branch prompt stays readable. */
export const RECALL = '~/.nexus/bin/recall.py';

/**
 * First prompt for a branch: the parent's history is not loaded (that's the point, to save tokens);
 * the agent pulls only what a question needs, pinned to the moment of branching.
 */
export const branchPrompt = (agent: string, id: string, title: string, at: string) => {
  const recall = (mode: string, extra = '') =>
    `python3 ${RECALL} ${mode} ${agent} ${id}${extra} --before ${at}`;
  return [
    `You are a branch of ${agentName(agent)} session ${id}${title ? ` ("${title}")` : ''}, made at ${at}.`,
    'Its history is NOT loaded, to save tokens. Use lazy recall:',
    `(1) Now run \`${recall('index')}\` (my messages from it, one line each) and keep it as your topic index.`,
    `(2) Before answering anything that may touch work from that session, or when I write "from parent:", run \`${recall('search', ' "<keywords>"')}\`. If nothing matches, try other words.`,
    '(3) Use only what it returns, say where it came from (e.g. "from the parent, #154"), and if nothing relevant turns up, say so instead of guessing.',
    '(4) Never load the whole parent transcript.',
    'Start by listing the main topics from the index in at most 8 short bullets, then ask me what this branch should do.',
  ].join(' ');
};

/** Makes a branch's git worktree when run; prints the folder to open (bin/nexus-worktree). */
export const WORKTREE = '~/.nexus/bin/nexus-worktree';

const SLUG_MAX = 40;
const BRANCH_SUFFIX = /\s*\(branch (\d{1,3})\)\s*$/;

const slugify = (text: string, limit: number) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, limit)
    .replace(/^-+|-+$/g, '');

/**
 * "Nexus Enhancement (branch 2)" → "nexus-enhancement-branch-2"; the worktree and its git branch
 * name. A long title is shortened, never the branch number. Same rules as bin/nexus-fork.
 */
export const worktreeSlug = (name: string, parentId: string) => {
  const match = BRANCH_SUFFIX.exec(name);
  if (match) {
    const suffix = `branch-${match[1]}`;
    const base = slugify(name.slice(0, match.index), SLUG_MAX - suffix.length - 1);
    return base ? `${base}-${suffix}` : suffix;
  }
  return (
    slugify(name, SLUG_MAX) ||
    parentId
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 8) ||
    'branch'
  );
};

/**
 * `cd <folder> && NEXUS_PREVIOUS_SESSION=<id> NEXUS_LINK_KIND=branch … <agent> <prompt>`; null if unsafe.
 * With `worktree`, the folder is a new git worktree of <cwd> (or <cwd> itself outside git, or if the
 * helper is missing or fails).
 */
export const branchCommand = (
  agent: string,
  cwd: string,
  parentId: string,
  title: string,
  at: string,
  name: string,
  worktree = true,
) => {
  if (!SESSION_ID.test(parentId) || (agent !== 'cortex' && agent !== 'copilot') || !cwd)
    return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(at)) return null;
  const prompt = shellQuote(branchPrompt(agent, parentId, title, at));
  const launch = agent === 'copilot' ? `copilot -i ${prompt}` : `cortex ${prompt}`;
  const folder = worktree
    ? `"$(${WORKTREE} ${shellQuote(cwd)} ${shellQuote(worktreeSlug(name, parentId))} || printf %s ${shellQuote(cwd)})"`
    : shellQuote(cwd);
  return `cd ${folder} && NEXUS_LAUNCH=${launchCode()} NEXUS_PREVIOUS_SESSION=${shellQuote(parentId)} NEXUS_LINK_KIND=branch NEXUS_SESSION_TITLE=${shellQuote(name)} ${launch}`;
};

/** First prompt for the Overlord: read-only review of today's brief and the board; it asks before any write. */
export const overlordPrompt = (briefJsonPath: string, sessionsDir: string) =>
  [
    'You are the Overlord: you review my work across clients and keep my notes true.',
    `Today's brief is ${briefJsonPath} and the live sessions are in ${sessionsDir}; ~/.nexus/bin/nexus-status prints the same picture.`,
    'Review "Worth a look" first, then "Needs you". Check ticket notes, docs, Jira and PRs as needed.',
    'Propose any progress.md changes and ask before writing anything.',
    'Never push, comment or transition anything.',
    'Start with a short summary and your top suggestions.',
  ].join(' ');

/** `cd ~ && NEXUS_ROLE=overlord ~/.ai/harness/bin/overlord <prompt>` (AC71). */
/** The one-time code ties the role to this launch only; children that inherit NEXUS_ROLE stay ordinary (AC69). */
export const LAUNCH_CODE = /^[0-9a-f]{10,64}$/;

export const overlordCommand = (prompt: string, code: string): string | null =>
  LAUNCH_CODE.test(code)
    ? // `--` ends the launcher's --allowed-tools list, which would otherwise take the prompt as a tool rule
      `cd ~ && NEXUS_ROLE=overlord:${code} ~/.ai/harness/bin/overlord -- ${shellQuote(prompt)}`
    : null;
