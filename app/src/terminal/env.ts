/** STUB: red phase. */
const notImplemented = (): never => {
  throw new Error('not implemented');
};

export interface ApprovedEnvName {
  name: string;
  /** Must be true for credential-like names to be accepted. */
  credential?: boolean;
}
export interface BuiltEnv {
  env: Record<string, string>;
  rejected: string[];
}
export const SHELL_ARGV: readonly string[] = ['zsh', '-l', '-i'];

export const buildEnv = (
  _parent: Record<string, string | undefined>,
  _approved: ApprovedEnvName[],
  _session: string,
): BuiltEnv => notImplemented();
