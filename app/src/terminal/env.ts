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

const BASE_NAMES = ['HOME', 'USER', 'SHELL', 'TERM', 'LANG'];
const VALID_NAME = /^[A-Z_][A-Z0-9_]*$/;
const CREDENTIAL_LIKE =
  /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|(^|_)KEY($|_))|^(AWS|AZURE|GCP|GOOGLE|GH|GITHUB)_/;
const RESERVED = new Set(['NEXUS_OWNED', 'NEXUS_SESSION']);

export const buildEnv = (
  parent: Record<string, string | undefined>,
  approved: ApprovedEnvName[],
  session: string,
): BuiltEnv => {
  const env: Record<string, string> = {};
  const rejected: string[] = [];
  const copy = (name: string) => {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  };
  for (const name of BASE_NAMES) copy(name);
  for (const { name, credential } of approved) {
    if (!VALID_NAME.test(name) || RESERVED.has(name) || (CREDENTIAL_LIKE.test(name) && !credential))
      rejected.push(name);
    else copy(name);
  }
  env.NEXUS_OWNED = '1';
  env.NEXUS_SESSION = session;
  return { env, rejected };
};
