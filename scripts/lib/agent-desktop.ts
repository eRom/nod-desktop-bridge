import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BUNDLE_ID } from '../../bridge/src/config';
import { codedError, run } from './exec';
import { signCode } from './signing';

type Deps = { fetch?: typeof fetch; run?: typeof run; sign?: typeof signCode };

const BINARIES = [
  { entry: 'agent-desktop-darwin-arm64', target: 'agent-desktop', identifier: `${BUNDLE_ID}.agent-desktop` },
  { entry: 'agent-desktop-macos-helper-darwin-arm64', target: 'agent-desktop-macos-helper', identifier: `${BUNDLE_ID}.agent-desktop-macos-helper` },
] as const;

/** Signing identifier of an installed binary (codesign -dv prints it on stderr), or null when unsigned or unreadable. */
async function signingIdentifierOf(exec: typeof run, path: string): Promise<string | null> {
  const result = await exec(['codesign', '-dv', path]);
  if (result.exitCode !== 0) return null;
  return /^Identifier=(.+)$/m.exec(result.stderr + '\n' + result.stdout)?.[1]?.trim() ?? null;
}

async function download(doFetch: typeof fetch, url: string): Promise<Response> {
  const response = await doFetch(url);
  if (!response.ok) throw codedError('DOWNLOAD_FAILED', `${url} -> HTTP ${response.status}`);
  return response;
}

/**
 * Downloads agent-desktop from the npm registry, checks the integrity of the archive then each binary
 * against its .sha256, signs and installs. Nothing is written to binDir before the checks are done.
 */
export async function installAgentDesktop(version: string, binDir: string, deps: Deps = {}): Promise<{ changed: boolean }> {
  const versionFile = join(binDir, 'version');
  const installed = existsSync(versionFile) && readFileSync(versionFile, 'utf8').trim() === version;
  const sign = deps.sign ?? ((path, identifier) => signCode(path, identifier, { run: deps.run }));
  if (installed && BINARIES.every((b) => existsSync(join(binDir, b.target)))) {
    // Same version, but the bundle identifier may have changed since: re-sign what carries another identifier.
    const exec = deps.run ?? run;
    const stale: Array<(typeof BINARIES)[number]> = [];
    for (const binary of BINARIES) {
      if ((await signingIdentifierOf(exec, join(binDir, binary.target))) !== binary.identifier) stale.push(binary);
    }
    if (stale.length === 0) return { changed: false };
    // Sign a copy in a staging area, then rename: binDir never sees an unsigned binary.
    const staging = join(binDir, `.staging-${crypto.randomUUID()}`);
    mkdirSync(staging);
    try {
      for (const binary of stale) {
        const staged = join(staging, binary.target);
        copyFileSync(join(binDir, binary.target), staged);
        chmodSync(staged, 0o755);
        await sign(staged, binary.identifier);
      }
      for (const binary of stale) renameSync(join(staging, binary.target), join(binDir, binary.target));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    return { changed: true };
  }

  const doFetch = deps.fetch ?? fetch;

  const metadata = (await (await download(doFetch, `https://registry.npmjs.org/agent-desktop/${version}`)).json()) as {
    dist?: { tarball?: string; integrity?: string };
  };
  const tarballUrl = metadata.dist?.tarball;
  const integrity = metadata.dist?.integrity;
  if (!tarballUrl || !integrity) throw codedError('REGISTRY_METADATA_INVALID', `agent-desktop@${version}`);
  if (!integrity.startsWith('sha512-')) throw codedError('INTEGRITY_UNSUPPORTED', integrity);

  const tarball = new Uint8Array(await (await download(doFetch, tarballUrl)).arrayBuffer());
  const actualIntegrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
  if (actualIntegrity !== integrity) throw codedError('INTEGRITY_MISMATCH', `expected ${integrity}, got ${actualIntegrity}`);

  const files = await new Bun.Archive(tarball).files('package/bin/*-darwin-arm64*');
  const verified = new Map<string, Uint8Array>();
  for (const binary of BINARIES) {
    const body = files.get(`package/bin/${binary.entry}`);
    const checksum = files.get(`package/bin/${binary.entry}.sha256`);
    if (!body || !checksum) throw codedError('ARCHIVE_ENTRY_MISSING', binary.entry);
    const expected = (await checksum.text()).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) throw codedError('SHA256_INVALID', `${binary.entry}.sha256`);
    const bytes = new Uint8Array(await body.arrayBuffer());
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== expected) throw codedError('SHA256_MISMATCH', `${binary.entry}: expected ${expected}, got ${actual}`);
    verified.set(binary.target, bytes);
  }

  // Write in a staging area, sign, then rename: binDir never sees an unsigned binary.
  mkdirSync(binDir, { recursive: true });
  const staging = join(binDir, `.staging-${crypto.randomUUID()}`);
  mkdirSync(staging);
  try {
    for (const binary of BINARIES) {
      const staged = join(staging, binary.target);
      writeFileSync(staged, verified.get(binary.target)!);
      chmodSync(staged, 0o755);
      await sign(staged, binary.identifier);
    }
    for (const binary of BINARIES) renameSync(join(staging, binary.target), join(binDir, binary.target));
    writeFileSync(versionFile, `${version}\n`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { changed: true };
}
