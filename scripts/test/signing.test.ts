import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RunOptions, RunResult } from '../lib/exec';
import { CERT_NAME, ensureSigningIdentity, signCode, signingIdentity } from '../lib/signing';

const SHA1_A = '9E98B0F9433BD161964B651AB30A441113A8D02C';
const SHA1_B = '1111111111111111111111111111111111111111';
const APPLE_DEV = 'B277FFDE9A997BBA9EACD9A96A675C902191053F';
const FAKE_PEM = '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n';

type Call = { cmd: string[]; opts?: RunOptions };
type ListedIdentity = { sha1: string; name?: string; problem?: string };

/** Realistic output of `security find-identity -v -p codesigning`: the possible error follows the name in parentheses. */
function identityListing(identities: ListedIdentity[]): string {
  const lines = identities.map((id, i) => {
    const suffix = id.problem ? ` (${id.problem})` : '';
    return `  ${i + 1}) ${id.sha1} "${id.name ?? CERT_NAME}"${suffix}`;
  });
  return `${lines.join('\n')}\n     ${identities.length} valid identities found\n`;
}

const valid = (sha1: string): ListedIdentity => ({ sha1 });
const untrusted = (sha1: string): ListedIdentity => ({ sha1, problem: 'CSSMERR_TP_NOT_TRUSTED' });
const badKeyUsage = (sha1: string): ListedIdentity => ({ sha1, problem: 'Invalid Key Usage for policy' });
const appleDev: ListedIdentity = { sha1: APPLE_DEV, name: 'Apple Development: someone@example.com (ABCDE12345)' };

function fakeRun(handler: (cmd: string[], calls: Call[]) => Partial<RunResult>) {
  const calls: Call[] = [];
  const exec = async (cmd: string[], opts?: RunOptions): Promise<RunResult> => {
    calls.push({ cmd, opts });
    return { exitCode: 0, stdout: '', stderr: '', ...handler(cmd, calls) };
  };
  return { exec, calls };
}

const isFindIdentity = (cmd: string[]) => cmd[0] === 'security' && cmd[1] === 'find-identity';
const flatten = (calls: Call[]) => calls.map((c) => c.cmd.join(' '));

let savedIdentity: string | undefined;
beforeEach(() => {
  savedIdentity = process.env.NOD_BRIDGE_SIGN_IDENTITY;
  delete process.env.NOD_BRIDGE_SIGN_IDENTITY;
});
afterEach(() => {
  if (savedIdentity === undefined) delete process.env.NOD_BRIDGE_SIGN_IDENTITY;
  else process.env.NOD_BRIDGE_SIGN_IDENTITY = savedIdentity;
});

describe('signingIdentity', () => {
  test('returns the SHA-1 of the single valid identity and ignores other identities', async () => {
    const { exec, calls } = fakeRun(() => ({ stdout: identityListing([appleDev, valid(SHA1_A)]) }));
    expect(await signingIdentity({ run: exec })).toBe(SHA1_A);
    expect(calls[0]!.cmd).toEqual(['security', 'find-identity', '-v', '-p', 'codesigning']);
  });

  test('throws SIGNING_IDENTITY_MISSING when no identity carries the certificate name', async () => {
    const { exec } = fakeRun(() => ({ stdout: identityListing([appleDev]) }));
    await expect(signingIdentity({ run: exec })).rejects.toThrow('SIGNING_IDENTITY_MISSING');
  });

  test('throws SIGNING_IDENTITY_AMBIGUOUS when two distinct valid identities match', async () => {
    const { exec } = fakeRun(() => ({ stdout: identityListing([valid(SHA1_A), valid(SHA1_B)]) }));
    await expect(signingIdentity({ run: exec })).rejects.toThrow('SIGNING_IDENTITY_AMBIGUOUS');
  });

  test('counts an identity listed twice once', async () => {
    const { exec } = fakeRun(() => ({ stdout: identityListing([valid(SHA1_A), valid(SHA1_A)]) }));
    expect(await signingIdentity({ run: exec })).toBe(SHA1_A);
  });

  test('throws SIGNING_IDENTITY_UNTRUSTED when the identity is only refused as not trusted', async () => {
    const { exec } = fakeRun(() => ({ stdout: identityListing([untrusted(SHA1_A)]) }));
    await expect(signingIdentity({ run: exec })).rejects.toThrow('SIGNING_IDENTITY_UNTRUSTED');
  });

  test('throws SIGNING_CERT_INVALID naming the delete-identity command when the key usage is refused', async () => {
    const { exec } = fakeRun(() => ({ stdout: identityListing([badKeyUsage(SHA1_A)]) }));
    await expect(signingIdentity({ run: exec })).rejects.toThrow(`SIGNING_CERT_INVALID: ${CERT_NAME} ${SHA1_A} is refused for code signing (Invalid Key Usage for policy); run: security delete-identity -Z ${SHA1_A}`);
  });

  test('prefers the valid identity over a leftover invalid one', async () => {
    const { exec } = fakeRun(() => ({ stdout: identityListing([badKeyUsage(SHA1_B), valid(SHA1_A)]) }));
    expect(await signingIdentity({ run: exec })).toBe(SHA1_A);
  });

  test('NOD_BRIDGE_SIGN_IDENTITY wins without querying the keychain', async () => {
    process.env.NOD_BRIDGE_SIGN_IDENTITY = '-';
    const { exec, calls } = fakeRun(() => ({ stdout: identityListing([valid(SHA1_A), valid(SHA1_B)]) }));
    expect(await signingIdentity({ run: exec })).toBe('-');
    expect(calls).toHaveLength(0);
  });
});

describe('signCode', () => {
  test('runs codesign with the expected arguments and never the hardened runtime', async () => {
    const { exec, calls } = fakeRun(() => ({}));
    await signCode('/tmp/some-binary', 'io.github.erom.nod-desktop-bridge', { run: exec, identity: SHA1_A });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toEqual([
      'codesign', '--force', '--sign', SHA1_A, '--identifier', 'io.github.erom.nod-desktop-bridge', '--timestamp=none', '/tmp/some-binary',
    ]);
    expect(calls[0]!.cmd.join(' ')).not.toContain('runtime');
  });

  test('resolves the identity from the keychain when none is given', async () => {
    const { exec, calls } = fakeRun((cmd) => (isFindIdentity(cmd) ? { stdout: identityListing([valid(SHA1_A)]) } : {}));
    await signCode('/tmp/some-binary', 'id', { run: exec });
    expect(calls[1]!.cmd.slice(0, 4)).toEqual(['codesign', '--force', '--sign', SHA1_A]);
  });

  test('throws CODESIGN_FAILED when codesign exits non-zero', async () => {
    const { exec } = fakeRun(() => ({ exitCode: 1, stderr: 'boom' }));
    await expect(signCode('/tmp/x', 'id', { run: exec, identity: '-' })).rejects.toThrow('CODESIGN_FAILED');
  });
});

describe('ensureSigningIdentity', () => {
  test('reports a valid identity without creating or trusting anything', async () => {
    const { exec, calls } = fakeRun(() => ({ stdout: identityListing([valid(SHA1_A)]) }));
    expect(await ensureSigningIdentity({ run: exec })).toEqual({ status: 'existing', sha1: SHA1_A });
    expect(calls).toHaveLength(1);
  });

  test('refuses an identity with an invalid key usage and never trusts it', async () => {
    const { exec, calls } = fakeRun(() => ({ stdout: identityListing([badKeyUsage(SHA1_A)]) }));
    await expect(ensureSigningIdentity({ run: exec })).rejects.toThrow('SIGNING_CERT_INVALID');
    expect(flatten(calls).some((c) => c.includes('add-trusted-cert'))).toBe(false);
  });

  test('re-exports and trusts an imported but untrusted certificate', async () => {
    let trusted = false;
    const exportedPem: string[] = [];
    const { exec, calls } = fakeRun((cmd) => {
      if (isFindIdentity(cmd)) return { stdout: identityListing([trusted ? valid(SHA1_A) : untrusted(SHA1_A)]) };
      if (cmd[1] === 'find-certificate') return { stdout: FAKE_PEM };
      if (cmd[1] === 'add-trusted-cert') {
        trusted = true;
        exportedPem.push(readFileSync(cmd.at(-1)!, 'utf8'));
      }
      return {};
    });
    expect(await ensureSigningIdentity({ run: exec })).toEqual({ status: 'existing', sha1: SHA1_A });
    expect(calls.find((c) => c.cmd[1] === 'find-certificate')!.cmd).toEqual(['security', 'find-certificate', '-c', CERT_NAME, '-p']);
    const trust = calls.find((c) => c.cmd[1] === 'add-trusted-cert')!.cmd;
    expect(trust.slice(0, 7)).toEqual(['security', 'add-trusted-cert', '-r', 'trustRoot', '-p', 'codeSign', '-k']);
    expect(trust[7]).toContain('login.keychain-db');
    expect(exportedPem).toEqual([FAKE_PEM]);
    expect(flatten(calls).some((c) => c.startsWith('openssl'))).toBe(false);
    expect(flatten(calls).some((c) => c.startsWith('trash'))).toBe(false);
  });

  test('creates the certificate with a keyUsage, imports it, trusts it, then verifies it is valid', async () => {
    let imported = false;
    let trusted = false;
    const { exec, calls } = fakeRun((cmd) => {
      if (cmd[0] === 'security' && cmd[1] === 'import') imported = true;
      if (cmd[0] === 'security' && cmd[1] === 'add-trusted-cert') trusted = true;
      if (isFindIdentity(cmd)) return { stdout: identityListing(imported ? [trusted ? valid(SHA1_A) : untrusted(SHA1_A)] : []) };
      return {};
    });
    expect(await ensureSigningIdentity({ run: exec })).toEqual({ status: 'created', sha1: SHA1_A });

    const flat = flatten(calls);
    const req = flat.find((c) => c.startsWith('openssl req -x509'))!;
    expect(req).toContain('-days 3650');
    expect(req).toContain('keyUsage=critical,digitalSignature');
    expect(req).toContain('extendedKeyUsage=critical,codeSigning');
    expect(req).toContain('basicConstraints=critical,CA:false');
    expect(flat.some((c) => c.startsWith('openssl pkcs12 -export -legacy'))).toBe(true);

    const importCall = calls.find((c) => c.cmd[1] === 'import')!;
    expect(importCall.cmd).toContain('/usr/bin/codesign');
    expect(importCall.cmd.join(' ')).toContain('login.keychain-db');

    const trust = calls.find((c) => c.cmd[1] === 'add-trusted-cert')!.cmd;
    expect(trust.slice(0, 7)).toEqual(['security', 'add-trusted-cert', '-r', 'trustRoot', '-p', 'codeSign', '-k']);
    expect(trust[7]).toContain('login.keychain-db');
    expect(trust[8]).toMatch(/cert\.pem$/);

    const indexOf = (prefix: string) => flat.findIndex((c) => c.startsWith(prefix));
    expect(indexOf('security import')).toBeLessThan(indexOf('security add-trusted-cert'));
    expect(indexOf('trash')).toBe(-1);
  });

  test('throws SIGNING_TRUST_FAILED with the manual trust procedure when the trust dialog is refused', async () => {
    const { exec } = fakeRun((cmd) => (cmd[1] === 'add-trusted-cert' ? { exitCode: 1, stderr: 'user canceled' } : {}));
    await expect(ensureSigningIdentity({ run: exec })).rejects.toThrow(/SIGNING_TRUST_FAILED[\s\S]*Always Trust/);
  });

  test('throws SIGNING_IDENTITY_CREATE_FAILED with the manual procedure and skips trust when import fails', async () => {
    const { exec, calls } = fakeRun((cmd) => (cmd[1] === 'import' ? { exitCode: 1, stderr: 'denied' } : {}));
    await expect(ensureSigningIdentity({ run: exec })).rejects.toThrow(/SIGNING_IDENTITY_CREATE_FAILED[\s\S]*Keychain Access/);
    expect(flatten(calls).some((c) => c.includes('add-trusted-cert'))).toBe(false);
  });

  test('deletes the folder holding the private key once the creation succeeded', async () => {
    let imported = false;
    let trusted = false;
    let tempDir = '';
    const { exec } = fakeRun((cmd) => {
      if (cmd[0] === 'openssl' && cmd[1] === 'req') {
        const keyPath = cmd[cmd.indexOf('-keyout') + 1]!;
        tempDir = dirname(keyPath);
        writeFileSync(keyPath, 'fake private key');
      }
      if (cmd[0] === 'security' && cmd[1] === 'import') imported = true;
      if (cmd[0] === 'security' && cmd[1] === 'add-trusted-cert') trusted = true;
      if (isFindIdentity(cmd)) return { stdout: identityListing(imported ? [trusted ? valid(SHA1_A) : untrusted(SHA1_A)] : []) };
      return {};
    });
    await ensureSigningIdentity({ run: exec });
    expect(tempDir).not.toBe('');
    expect(existsSync(tempDir)).toBe(false);
  });

  test('deletes the folder holding the private key when the creation fails', async () => {
    let tempDir = '';
    const { exec } = fakeRun((cmd) => {
      if (cmd[0] === 'openssl' && cmd[1] === 'req') {
        const keyPath = cmd[cmd.indexOf('-keyout') + 1]!;
        tempDir = dirname(keyPath);
        writeFileSync(keyPath, 'fake private key');
      }
      return cmd[1] === 'import' ? { exitCode: 1, stderr: 'denied' } : {};
    });
    await expect(ensureSigningIdentity({ run: exec })).rejects.toThrow('SIGNING_IDENTITY_CREATE_FAILED');
    expect(tempDir).not.toBe('');
    expect(existsSync(tempDir)).toBe(false);
  });

  test('deletes the folder of the re-exported certificate when the trust fails', async () => {
    let tempDir = '';
    const { exec } = fakeRun((cmd) => {
      if (isFindIdentity(cmd)) return { stdout: identityListing([untrusted(SHA1_A)]) };
      if (cmd[1] === 'find-certificate') return { stdout: FAKE_PEM };
      if (cmd[1] === 'add-trusted-cert') {
        tempDir = dirname(cmd.at(-1)!);
        return { exitCode: 1, stderr: 'user canceled' };
      }
      return {};
    });
    await expect(ensureSigningIdentity({ run: exec })).rejects.toThrow('SIGNING_TRUST_FAILED');
    expect(tempDir).not.toBe('');
    expect(existsSync(tempDir)).toBe(false);
  });

  test('throws SIGNING_IDENTITY_CREATE_FAILED when the identity is still not valid after trust', async () => {
    const { exec } = fakeRun((cmd) => (isFindIdentity(cmd) ? { stdout: identityListing([]) } : {}));
    await expect(ensureSigningIdentity({ run: exec })).rejects.toThrow('SIGNING_IDENTITY_CREATE_FAILED');
  });
});
