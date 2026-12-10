/** STUB: red phase. */
const notImplemented = (): never => {
  throw new Error('not implemented');
};

export type AgentCommand = 'cortex' | 'copilot';
export interface SpawnFs {
  realpathSync: (p: string) => string;
  statSync: (p: string) => { isDirectory: () => boolean };
}
export type SpawnResult =
  | { ok: true; command: AgentCommand; cwd: string }
  | { ok: false; reason: string };

export const isAgentCommand = (_v: unknown): _v is AgentCommand => notImplemented();
export const resolveSpawn = (_command: unknown, _folder: unknown, _fs: SpawnFs): SpawnResult =>
  notImplemented();
