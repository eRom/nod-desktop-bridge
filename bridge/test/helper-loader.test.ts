import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHelper } from '../src/helper-loader';
import type { Presence } from '../src/presence';

const fixture = join(import.meta.dir, 'fixtures/helper-ok');
const root = mkdtempSync(join(tmpdir(), 'nod-helper-loader-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const presence = { ownPid: 1 } as unknown as Presence;
const deps = { presence, binDir: '/data/bin', home: '/Users/someone' };

describe('loadHelper', () => {
  test('passes binary, helper, home and presence to createComputerHelper, without requestPermission', async () => {
    const loaded = await loadHelper(fixture, deps);
    const result = await loaded.helper.request({ action: 'ping' });
    const options = result.options as Record<string, unknown>;
    expect(result.request).toEqual({ action: 'ping' });
    expect(options.binary).toBe('/data/bin/agent-desktop');
    expect(options.helper).toBe('/data/bin/agent-desktop-macos-helper');
    expect(options.home).toBe('/Users/someone');
    expect(options.presence).toBe(presence);
    expect('requestPermission' in options).toBe(false);
    await expect(loaded.helper.cancel()).resolves.toBeUndefined();
  });

  test('re-reads meta.json', async () => {
    const loaded = await loadHelper(fixture, deps);
    const expected = JSON.parse(readFileSync(join(fixture, 'meta.json'), 'utf8'));
    expect(loaded.meta).toEqual(expected);
    expect(loaded.meta.nodRef).toBe('nod-v0.10.0');
  });

  test('rejects HELPER_SHA_MISMATCH when meta.sha256 is not the sha256 of the helper bytes', async () => {
    const dir = join(root, 'tampered');
    cpSync(fixture, dir, { recursive: true });
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ ...meta, sha256: 'f'.repeat(64) }));
    await expect(loadHelper(dir, deps)).rejects.toMatchObject({ code: 'HELPER_SHA_MISMATCH' });
  });

  test('rejects HELPER_INVALID when the module does not export createComputerHelper', async () => {
    const dir = join(root, 'no-factory');
    cpSync(fixture, dir, { recursive: true });
    const source = 'export const nothing = 1;\n';
    writeFileSync(join(dir, 'computer-helper.mjs'), source);
    const sha = new Bun.CryptoHasher('sha256').update(source).digest('hex');
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ ...meta, sha256: sha }));
    await expect(loadHelper(dir, deps)).rejects.toMatchObject({ code: 'HELPER_INVALID' });
  });
});
