import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installAgentDesktop } from '../lib/agent-desktop';

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');

/** In-memory .tgz archive, same layout as the agent-desktop npm package. */
async function buildTarball(options: { badChecksum?: boolean } = {}): Promise<Uint8Array> {
  const cli = 'fake-agent-desktop-binary';
  const helper = 'fake-agent-desktop-helper-binary';
  const archive = new Bun.Archive(
    {
      'package/package.json': '{"name":"agent-desktop"}',
      'package/bin/agent-desktop-darwin-arm64': cli,
      'package/bin/agent-desktop-darwin-arm64.sha256': (options.badChecksum ? sha256('tampered') : sha256(cli)) + '\n',
      'package/bin/agent-desktop-macos-helper-darwin-arm64': helper,
      'package/bin/agent-desktop-macos-helper-darwin-arm64.sha256': sha256(helper) + '\n',
      'package/bin/agent-desktop-darwin-x64': 'other-arch',
    },
    { compress: 'gzip' },
  );
  return new Uint8Array(await (await archive.blob()).arrayBuffer());
}

const integrityOf = (data: Uint8Array) => 'sha512-' + createHash('sha512').update(data).digest('base64');

/** Test fetch: the registry returns the metadata, the archive URL returns the bytes. */
function fakeFetch(tarball: Uint8Array, integrity: string) {
  const urls: string[] = [];
  const impl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    urls.push(url);
    if (url === 'https://registry.npmjs.org/agent-desktop/1.3.1') {
      return Response.json({ dist: { tarball: 'https://registry.example/agent-desktop-1.3.1.tgz', integrity } });
    }
    if (url === 'https://registry.example/agent-desktop-1.3.1.tgz') return new Response(tarball);
    return new Response('not found', { status: 404 });
  };
  return { fetch: impl as unknown as typeof fetch, urls };
}

const CLI_IDENTIFIER = 'io.github.erom.nod-desktop-bridge.agent-desktop';
const HELPER_IDENTIFIER = 'io.github.erom.nod-desktop-bridge.agent-desktop-macos-helper';

/** Fake codesign -dv: answers per binary name with the identifier read in the output, or fails when null (unsigned). */
function fakeCodesign(identifiers: () => Record<string, string | null>) {
  return (async (cmd: string[]) => {
    const identifier = identifiers()[cmd[cmd.length - 1]!.split('/').pop()!];
    if (cmd[0] !== 'codesign' || cmd[1] !== '-dv' || identifier === undefined || identifier === null) {
      return { exitCode: 1, stdout: '', stderr: 'code object is not signed at all' };
    }
    return { exitCode: 0, stdout: '', stderr: `Executable=/x\nIdentifier=${identifier}\nFormat=Mach-O thin (arm64)\n` };
  }) as unknown as typeof import('../lib/exec').run;
}

let root: string;
let binDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nod-agent-desktop-test-'));
  binDir = join(root, 'bin');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('installAgentDesktop', () => {
  test('installs, signs and records the version', async () => {
    const tarball = await buildTarball();
    const { fetch } = fakeFetch(tarball, integrityOf(tarball));
    const signed: Array<{ content: string; identifier: string }> = [];
    const sign = async (path: string, identifier: string) => {
      signed.push({ content: readFileSync(path, 'utf8'), identifier });
    };

    expect(await installAgentDesktop('1.3.1', binDir, { fetch, sign })).toEqual({ changed: true });

    expect(readFileSync(join(binDir, 'agent-desktop'), 'utf8')).toBe('fake-agent-desktop-binary');
    expect(readFileSync(join(binDir, 'agent-desktop-macos-helper'), 'utf8')).toBe('fake-agent-desktop-helper-binary');
    expect(readFileSync(join(binDir, 'version'), 'utf8').trim()).toBe('1.3.1');
    expect(statSync(join(binDir, 'agent-desktop')).mode & 0o111).not.toBe(0);
    expect(signed).toEqual([
      { content: 'fake-agent-desktop-binary', identifier: 'io.github.erom.nod-desktop-bridge.agent-desktop' },
      { content: 'fake-agent-desktop-helper-binary', identifier: 'io.github.erom.nod-desktop-bridge.agent-desktop-macos-helper' },
    ]);
    expect(readdirSync(binDir).sort()).toEqual(['agent-desktop', 'agent-desktop-macos-helper', 'version']);
  });

  test('is a no-op without network when the version is already installed', async () => {
    const tarball = await buildTarball();
    const first = fakeFetch(tarball, integrityOf(tarball));
    await installAgentDesktop('1.3.1', binDir, { fetch: first.fetch, sign: async () => {} });

    const second = fakeFetch(tarball, integrityOf(tarball));
    const signed: string[] = [];
    const run = fakeCodesign(() => ({ 'agent-desktop': CLI_IDENTIFIER, 'agent-desktop-macos-helper': HELPER_IDENTIFIER }));
    const result = await installAgentDesktop('1.3.1', binDir, { fetch: second.fetch, run, sign: async (path) => void signed.push(path) });
    expect(result).toEqual({ changed: false });
    expect(second.urls).toHaveLength(0);
    expect(signed).toEqual([]);
  });

  test('re-signs without network when the version matches but the signing identifier is stale', async () => {
    const tarball = await buildTarball();
    const first = fakeFetch(tarball, integrityOf(tarball));
    await installAgentDesktop('1.3.1', binDir, { fetch: first.fetch, sign: async () => {} });

    const second = fakeFetch(tarball, integrityOf(tarball));
    const signed: Array<{ content: string; identifier: string }> = [];
    const sign = async (path: string, identifier: string) => {
      signed.push({ content: readFileSync(path, 'utf8'), identifier });
    };
    const run = fakeCodesign(() => ({
      'agent-desktop': 'com.example.old-bundle.agent-desktop',
      'agent-desktop-macos-helper': 'com.example.old-bundle.agent-desktop-macos-helper',
    }));
    expect(await installAgentDesktop('1.3.1', binDir, { fetch: second.fetch, run, sign })).toEqual({ changed: true });

    expect(second.urls).toHaveLength(0);
    expect(signed).toEqual([
      { content: 'fake-agent-desktop-binary', identifier: CLI_IDENTIFIER },
      { content: 'fake-agent-desktop-helper-binary', identifier: HELPER_IDENTIFIER },
    ]);
    expect(readFileSync(join(binDir, 'agent-desktop'), 'utf8')).toBe('fake-agent-desktop-binary');
    expect(readdirSync(binDir).sort()).toEqual(['agent-desktop', 'agent-desktop-macos-helper', 'version']);
  });

  test('re-signs only the binary whose signing identifier differs', async () => {
    const tarball = await buildTarball();
    const first = fakeFetch(tarball, integrityOf(tarball));
    await installAgentDesktop('1.3.1', binDir, { fetch: first.fetch, sign: async () => {} });

    const signed: string[] = [];
    const run = fakeCodesign(() => ({ 'agent-desktop': CLI_IDENTIFIER, 'agent-desktop-macos-helper': null }));
    expect(await installAgentDesktop('1.3.1', binDir, { run, sign: async (_path, identifier) => void signed.push(identifier) })).toEqual({
      changed: true,
    });
    expect(signed).toEqual([HELPER_IDENTIFIER]);
  });

  test('rejects SHA256_MISMATCH and writes nothing into binDir', async () => {
    const tarball = await buildTarball({ badChecksum: true });
    const { fetch } = fakeFetch(tarball, integrityOf(tarball));
    let signCalls = 0;
    await expect(installAgentDesktop('1.3.1', binDir, { fetch, sign: async () => void signCalls++ })).rejects.toThrow('SHA256_MISMATCH');
    expect(existsSync(binDir)).toBe(false);
    expect(signCalls).toBe(0);
  });

  test('rejects INTEGRITY_MISMATCH on a wrong sha512 and writes nothing into binDir', async () => {
    const tarball = await buildTarball();
    const { fetch } = fakeFetch(tarball, integrityOf(new TextEncoder().encode('something else')));
    await expect(installAgentDesktop('1.3.1', binDir, { fetch, sign: async () => {} })).rejects.toThrow('INTEGRITY_MISMATCH');
    expect(existsSync(binDir)).toBe(false);
  });

  test('rejects DOWNLOAD_FAILED when the registry answers an error', async () => {
    const fetch = (async () => new Response('nope', { status: 500 })) as unknown as typeof globalThis.fetch;
    await expect(installAgentDesktop('1.3.1', binDir, { fetch, sign: async () => {} })).rejects.toThrow('DOWNLOAD_FAILED');
    expect(existsSync(binDir)).toBe(false);
  });
});
