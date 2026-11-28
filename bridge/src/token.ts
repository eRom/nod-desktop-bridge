/** Service and account of the macOS keychain item that holds the token (written by the install). */
export const KEYCHAIN_SERVICE = 'nod-desktop-bridge';
export const KEYCHAIN_ACCOUNT = 'token';
/** 32 bytes in base64url without padding. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type SecurityRun = (argv: string[]) => { exitCode: number; stdout: string };

function runSecurity(argv: string[]): { exitCode: number; stdout: string } {
  const result = Bun.spawnSync(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
  return { exitCode: result.exitCode, stdout: result.stdout.toString() };
}

/**
 * Reads the token from the keychain (verified under launchd). Throws without ever quoting the value read
 * when the item is missing or does not have the expected shape: a malformed token must not end up in a log.
 */
export function readToken(run: SecurityRun = runSecurity): string {
  const result = run(['/usr/bin/security', 'find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w']);
  if (result.exitCode !== 0) throw new Error(`TOKEN_UNAVAILABLE: security exited with ${result.exitCode}`);
  const token = result.stdout.trim();
  if (!TOKEN_PATTERN.test(token)) throw new Error(`TOKEN_MALFORMED: expected 43 base64url characters, got ${token.length} characters`);
  return token;
}
