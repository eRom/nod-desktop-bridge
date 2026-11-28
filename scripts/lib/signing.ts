import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { codedError, run } from './exec';

export const CERT_NAME = 'nod-desktop-bridge-cert';

type Deps = { run?: typeof run };

/** Manual procedure shown when the automatic creation fails. */
export const MANUAL_PROCEDURE = [
  `Automatic creation of the certificate failed. Manual procedure:`,
  `1. Open Keychain Access > Certificate Assistant > Create a Certificate.`,
  `2. Name: ${CERT_NAME}. Identity Type: "Self Signed Root". Certificate Type: "Code Signing".`,
  `3. Run the command again.`,
].join('\n');

/** Manual procedure shown when trusting the certificate fails (dialog refused or cancelled). */
export const MANUAL_TRUST_PROCEDURE = [
  `Trusting the certificate failed. Manual procedure:`,
  `1. Open Keychain Access, double-click ${CERT_NAME} (in the "login" keychain).`,
  `2. Expand "Trust", set "Code Signing" to "Always Trust".`,
  `3. Run the command again.`,
].join('\n');

const LOGIN_KEYCHAIN = join(homedir(), 'Library', 'Keychains', 'login.keychain-db');

/** An identity named CERT_NAME seen by find-identity; `problem` is the text in parentheses after the name. */
type IdentityEntry = { sha1: string; problem?: string };

/**
 * Signing identities named CERT_NAME, deduplicated by fingerprint. find-identity -v also returns the
 * identities refused by the policy, with the cause in parentheses: no parentheses = valid.
 */
async function listIdentities(exec: typeof run): Promise<IdentityEntry[]> {
  const result = await exec(['security', 'find-identity', '-v', '-p', 'codesigning']);
  const entries = new Map<string, IdentityEntry>();
  for (const m of result.stdout.matchAll(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]*)"(?:\s+\(([^)]*)\))?\s*$/gm)) {
    if (m[2] !== CERT_NAME) continue;
    const sha1 = m[1]!.toUpperCase();
    entries.set(sha1, { sha1, problem: m[3] });
  }
  return [...entries.values()];
}

type Resolution =
  | { kind: 'valid'; sha1: string }
  | { kind: 'untrusted'; sha1: string }
  | { kind: 'invalid'; sha1: string; problem: string }
  | { kind: 'missing' };

/** Classifies the keychain state; throws AMBIGUOUS when several competing identities share the same rank. */
function resolve(entries: IdentityEntry[]): Resolution {
  const valid = entries.filter((e) => !e.problem);
  if (valid.length > 1) throw codedError('SIGNING_IDENTITY_AMBIGUOUS', `${valid.length} certificates ${CERT_NAME}`);
  if (valid.length === 1) return { kind: 'valid', sha1: valid[0]!.sha1 };

  const invalid = entries.filter((e) => !e.problem!.includes('NOT_TRUSTED'));
  if (invalid.length > 0) return { kind: 'invalid', sha1: invalid[0]!.sha1, problem: invalid[0]!.problem! };

  if (entries.length > 1) throw codedError('SIGNING_IDENTITY_AMBIGUOUS', `${entries.length} certificates ${CERT_NAME}`);
  if (entries.length === 1) return { kind: 'untrusted', sha1: entries[0]!.sha1 };
  return { kind: 'missing' };
}

function invalidCertificateError(resolution: { sha1: string; problem: string }): Error {
  return codedError(
    'SIGNING_CERT_INVALID',
    `${CERT_NAME} ${resolution.sha1} is refused for code signing (${resolution.problem}); run: security delete-identity -Z ${resolution.sha1} then retry`,
  );
}

/** Signing identity: the environment variable wins, otherwise the only valid identity of the keychain. */
export async function signingIdentity(deps: Deps = {}): Promise<string> {
  const fromEnv = process.env.NOD_BRIDGE_SIGN_IDENTITY;
  if (fromEnv) return fromEnv;
  const resolution = resolve(await listIdentities(deps.run ?? run));
  switch (resolution.kind) {
    case 'valid':
      return resolution.sha1;
    case 'untrusted':
      throw codedError('SIGNING_IDENTITY_UNTRUSTED', `${CERT_NAME} ${resolution.sha1} is not trusted for code signing; run: bun scripts/lib/signing.ts`);
    case 'invalid':
      throw invalidCertificateError(resolution);
    case 'missing':
      throw codedError('SIGNING_IDENTITY_MISSING', `no certificate ${CERT_NAME}`);
  }
}

/** Signs a binary or a bundle. Never the hardened runtime (--options runtime is forbidden). */
export async function signCode(
  path: string,
  identifier: string,
  deps: { run?: typeof run; identity?: string } = {},
): Promise<void> {
  const exec = deps.run ?? run;
  const identity = deps.identity ?? (await signingIdentity({ run: exec }));
  const result = await exec(['codesign', '--force', '--sign', identity, '--identifier', identifier, '--timestamp=none', path]);
  if (result.exitCode !== 0) throw codedError('CODESIGN_FAILED', `${path}: ${result.stderr.trim()}`);
}

/**
 * Temporary folder holding the unencrypted private key: it is deleted for good on exit, whatever happens.
 * The trash would keep the key readable in ~/.Trash.
 */
async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'nod-bridge-cert-'));
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Trusts the certificate for code signing. macOS requires this approval: without it the identity is
 * listed "CSSMERR_TP_NOT_TRUSTED" and codesign answers "no identity found". The command opens a password
 * dialog and blocks until the user answers.
 */
async function trustCertificate(exec: typeof run, certPemPath: string): Promise<void> {
  const result = await exec(['security', 'add-trusted-cert', '-r', 'trustRoot', '-p', 'codeSign', '-k', LOGIN_KEYCHAIN, certPemPath]);
  if (result.exitCode !== 0) {
    throw codedError('SIGNING_TRUST_FAILED', `add-trusted-cert: ${result.stderr.trim()}\n${MANUAL_TRUST_PROCEDURE}`);
  }
}

/** Creates the self-signed certificate if it is missing, trusts it for code signing, and returns its fingerprint. */
export async function ensureSigningIdentity(deps: Deps = {}): Promise<{ status: 'existing' | 'created'; sha1: string }> {
  const exec = deps.run ?? run;
  const resolution = resolve(await listIdentities(exec));

  if (resolution.kind === 'valid') return { status: 'existing', sha1: resolution.sha1 };
  if (resolution.kind === 'invalid') throw invalidCertificateError(resolution);

  let status: 'existing' | 'created' = 'existing';
  if (resolution.kind === 'untrusted') {
    // The certificate is already imported: it is exported again to set the trust.
    await withTempDir(async (dir) => {
      const exported = await exec(['security', 'find-certificate', '-c', CERT_NAME, '-p']);
      if (exported.exitCode !== 0 || !exported.stdout.includes('BEGIN CERTIFICATE')) {
        throw codedError('SIGNING_TRUST_FAILED', `cannot export ${CERT_NAME}: ${exported.stderr.trim()}\n${MANUAL_TRUST_PROCEDURE}`);
      }
      const certPath = join(dir, 'cert.pem');
      writeFileSync(certPath, exported.stdout);
      await trustCertificate(exec, certPath);
    });
  } else {
    status = 'created';
    await withTempDir(async (dir) => {
      // Throwaway password: the p12 only exists for the duration of the import.
      const passphrase = Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString('base64url');
      const keyPath = join(dir, 'key.pem');
      const certPath = join(dir, 'cert.pem');
      const p12Path = join(dir, 'identity.p12');
      const steps: Array<{ cmd: string[]; env?: Record<string, string> }> = [
        {
          cmd: [
            'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650',
            '-keyout', keyPath, '-out', certPath, '-subj', `/CN=${CERT_NAME}`,
            // keyUsage is mandatory: without it macOS refuses the certificate for code signing.
            '-addext', 'keyUsage=critical,digitalSignature',
            '-addext', 'extendedKeyUsage=critical,codeSigning',
            '-addext', 'basicConstraints=critical,CA:false',
          ],
        },
        {
          // -legacy: without it, security import fails with "MAC verification failed".
          cmd: ['openssl', 'pkcs12', '-export', '-legacy', '-inkey', keyPath, '-in', certPath, '-out', p12Path, '-passout', 'env:NOD_BRIDGE_P12_PASS'],
          env: { NOD_BRIDGE_P12_PASS: passphrase },
        },
        { cmd: ['security', 'import', p12Path, '-k', LOGIN_KEYCHAIN, '-P', passphrase, '-T', '/usr/bin/codesign'] },
      ];
      for (const step of steps) {
        const result = await exec(step.cmd, { env: step.env });
        if (result.exitCode !== 0) {
          throw codedError('SIGNING_IDENTITY_CREATE_FAILED', `${step.cmd[0]} ${step.cmd[1]}: ${result.stderr.trim()}\n${MANUAL_PROCEDURE}`);
        }
      }
      await trustCertificate(exec, certPath);
    });
  }

  const after = resolve(await listIdentities(exec));
  if (after.kind !== 'valid') {
    throw codedError('SIGNING_IDENTITY_CREATE_FAILED', `identity not valid after trust (state: ${after.kind})\n${MANUAL_PROCEDURE}`);
  }
  return { status, sha1: after.sha1 };
}


if (import.meta.main) {
  try {
    const result = await ensureSigningIdentity();
    console.log(`${result.status} ${result.sha1}`);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
}
