/**
 * Backfill for the Documents popup: which `.md` files a session wrote or read, from the agent's own
 * session log. Only tool names, file paths and timestamps are used, never conversation text. This
 * finds docs written before the Nexus hook was watching. Pure; the file reads live in `../history.ts`.
 */

export interface DocTouch {
  /** Absolute path, or `knowledge:<name>` for a Copilot brain note still to be located. */
  path: string;
  kind: 'wrote' | 'read';
  at: number;
}

const WRITE_TOOLS = new Set([
  'create',
  'edit',
  'write',
  'multiedit',
  'str_replace',
  'str_replace_editor',
  'write_file',
  'apply_patch',
]);
const READ_TOOLS = new Set(['read', 'view', 'read_file']);
const SHELL_TOOLS = new Set(['bash', 'shell', 'python_repl', 'powershell']);
/** An absolute (or ~ / $HOME) path to a `.md` written out in a command or script. */
const MD_IN_TEXT = /(?<![\w.])(?:~|\$HOME|\$\{HOME\})?\/[^\s'"`;|&<>(),]+?\.md\b/g;
/** Signs that a command or script writes the files it names. */
const WRITES =
  /(^|[^>])>>?(?!&)|\btee\b|\bsed\s+-i\b|open\([^)]*['"][wa]\+?['"]|\.write_text\(|\bwriteFile(Sync)?\(|\bcp\b|\bmv\b/;

const asObject = (value: unknown): Record<string, unknown> => {
  if (typeof value === 'string') {
    try {
      return asObject(JSON.parse(value));
    } catch {
      return { command: value };
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
};

const str = (value: unknown) => (typeof value === 'string' ? value : '');

/** Absolute, `~` and `$HOME` expanded, `.md` only, no `..`; '' otherwise. */
export const normalisePath = (raw: string, home: string) => {
  const path = raw.trim().replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, home);
  return path.startsWith('/') && path.endsWith('.md') && !path.split('/').includes('..')
    ? path
    : '';
};

/** What one tool call did to which `.md` files. */
export const classifyTool = (
  name: string,
  rawArgs: unknown,
  home: string,
): Omit<DocTouch, 'at'>[] => {
  const tool = name.toLowerCase();
  const args = asObject(rawArgs);
  const direct = normalisePath(str(args.file_path) || str(args.path) || str(args.filePath), home);
  if (WRITE_TOOLS.has(tool)) return direct ? [{ path: direct, kind: 'wrote' }] : [];
  if (READ_TOOLS.has(tool)) return direct ? [{ path: direct, kind: 'read' }] : [];
  if (!SHELL_TOOLS.has(tool)) return [];
  const code = str(args.command) || str(args.source) || str(args.code);
  const kind = WRITES.test(code) ? 'wrote' : 'read';
  const paths = [...new Set([...code.matchAll(MD_IN_TEXT)].map((m) => normalisePath(m[0], home)))];
  return paths.filter(Boolean).map((path) => ({ path, kind }));
};

const safeRows = (text: string) =>
  text.split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const row: unknown = JSON.parse(line);
      return typeof row === 'object' && row !== null ? [row as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });

const time = (value: unknown) => {
  const at = Date.parse(str(value));
  return Number.isFinite(at) ? at : 0;
};

/** Copilot `session-state/<id>/events.jsonl`: `tool.execution_start` events. */
export const copilotTouches = (text: string, home: string): DocTouch[] =>
  safeRows(text).flatMap((row) => {
    if (row.type !== 'tool.execution_start') return [];
    const data = asObject(row.data);
    const name = str(data.toolName);
    const at = time(row.timestamp);
    if (name.endsWith('knowledge_add')) {
      // Copilot's brain MCP picks the folder itself (category "project" lands in projects/), so
      // record the note's name and let the caller find the real file.
      const note = str(asObject(data.arguments).name);
      return /^[\w.-]{1,120}$/.test(note)
        ? [{ path: `knowledge:${note}`, kind: 'wrote' as const, at }]
        : [];
    }
    return classifyTool(name, data.arguments, home).map((touch) => ({ ...touch, at }));
  });

/** Cortex `conversations/<id>.history.jsonl`: `tool_use` blocks in assistant rows. */
export const cortexTouches = (text: string, home: string): DocTouch[] => {
  // Only the user's rows carry a time; a tool call happened after the last one.
  let at = 0;
  return safeRows(text).flatMap((row) => {
    at = time(row.user_sent_time) || at;
    if (row.role !== 'assistant') return [];
    let content: unknown = row.content;
    if (typeof content === 'string') {
      try {
        content = JSON.parse(content);
      } catch {
        return [];
      }
    }
    return (Array.isArray(content) ? content : []).flatMap((block) => {
      const use = asObject(asObject(block).tool_use);
      return classifyTool(str(use.name), use.input, home).map((touch) => ({ ...touch, at }));
    });
  });
};

/** One entry per path, newest first; a write is never downgraded to a read. */
export const mergeTouches = (...lists: readonly (readonly DocTouch[])[]): DocTouch[] => {
  const byPath = new Map<string, DocTouch>();
  for (const touch of lists.flat()) {
    const old = byPath.get(touch.path);
    byPath.set(touch.path, {
      path: touch.path,
      kind: old?.kind === 'wrote' || touch.kind === 'wrote' ? 'wrote' : 'read',
      at: Math.max(old?.at ?? 0, touch.at),
    });
  }
  return [...byPath.values()].sort((a, b) => b.at - a.at);
};
