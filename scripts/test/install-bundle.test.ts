import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, type RunResult } from '../lib/exec';
import { bundleDigest, installLaunchAgent } from '../install';

const base = mkdtempSync(join(tmpdir(), 'install-bundle-test-'));
afterAll(async () => {
  await run(['trash', base]);
});

function makeApp(name: string, overrides: { exe?: string; helper?: string; plist?: string } = {}): string {
  const app = join(base, name + '.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  mkdirSync(join(app, 'Contents', 'Helpers'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'MacOS', 'nod-desktop-bridge'), overrides.exe ?? 'exe-v1');
  chmodSync(join(app, 'Contents', 'MacOS', 'nod-desktop-bridge'), 0o755);
  writeFileSync(join(app, 'Contents', 'Helpers', 'nod-pasteboard'), overrides.helper ?? 'helper-v1');
  writeFileSync(join(app, 'Contents', 'Info.plist'), overrides.plist ?? 'plist-v1');
  return app;
}

describe('bundleDigest', () => {
  test('identical bundles have the same digest', () => {
    expect(bundleDigest(makeApp('a1'))).toBe(bundleDigest(makeApp('a2')));
  });

  test('any change inside Contents changes the digest, even with an identical main executable', () => {
    const reference = bundleDigest(makeApp('b0'));
    expect(bundleDigest(makeApp('b1', { helper: 'helper-v2' }))).not.toBe(reference);
    expect(bundleDigest(makeApp('b2', { plist: 'plist-v2' }))).not.toBe(reference);
    expect(bundleDigest(makeApp('b3', { exe: 'exe-v2' }))).not.toBe(reference);

    const extra = makeApp('b4');
    mkdirSync(join(extra, 'Contents', '_CodeSignature'));
    writeFileSync(join(extra, 'Contents', '_CodeSignature', 'CodeResources'), 'sig');
    expect(bundleDigest(extra)).not.toBe(reference);

    const notExecutable = makeApp('b5');
    chmodSync(join(notExecutable, 'Contents', 'MacOS', 'nod-desktop-bridge'), 0o644);
    expect(bundleDigest(notExecutable)).not.toBe(reference);
  });
});

describe('installLaunchAgent', () => {
  const PLIST = '<plist>wanted</plist>';

  function setup(options: { loaded: boolean; installedPlist?: string }) {
    const dir = mkdtempSync(join(base, 'agent-'));
    const template = join(dir, 'template.plist');
    const target = join(dir, 'LaunchAgents', 'io.github.erom.nod-desktop-bridge.plist');
    writeFileSync(template, PLIST);
    if (options.installedPlist !== undefined) {
      mkdirSync(join(dir, 'LaunchAgents'));
      writeFileSync(target, options.installedPlist);
    }
    const calls: string[][] = [];
    let restarts = 0;
    const exec: typeof run = async (cmd) => {
      calls.push(cmd);
      const isPrint = cmd[1] === 'print';
      return { exitCode: isPrint && !options.loaded ? 113 : 0, stdout: '', stderr: '' } satisfies RunResult;
    };
    const deps = { run: exec, plistTemplate: template, plistTarget: target, uid: 501, restart: async () => void restarts++ };
    return { deps, subcommands: () => calls.map((c) => c[1]), restarts: () => restarts };
  }

  test('a loaded service with an unchanged plist is restarted when the bundle was replaced', async () => {
    const s = setup({ loaded: true, installedPlist: PLIST });
    const summary = await installLaunchAgent(true, s.deps);
    expect(s.restarts()).toBe(1);
    expect(s.subcommands()).toEqual(['print']);
    expect(summary).toContain('restarted on the new bundle');
  });

  test('a loaded service with an unchanged plist is left alone when the bundle is unchanged', async () => {
    const s = setup({ loaded: true, installedPlist: PLIST });
    expect(await installLaunchAgent(false, s.deps)).toContain('already loaded');
    expect(s.restarts()).toBe(0);
    expect(s.subcommands()).toEqual(['print']);
  });

  test('a service that is not loaded is bootstrapped, never restarted', async () => {
    const s = setup({ loaded: false });
    expect(await installLaunchAgent(true, s.deps)).toContain('loaded');
    expect(s.subcommands()).toEqual(['print', 'bootstrap']);
    expect(s.restarts()).toBe(0);
  });

  test('a changed plist reloads the label (bootout then bootstrap), which already starts the new bundle', async () => {
    const s = setup({ loaded: true, installedPlist: '<plist>old</plist>' });
    expect(await installLaunchAgent(true, s.deps)).toContain('reloaded');
    expect(s.subcommands()).toEqual(['print', 'bootout', 'bootstrap']);
    expect(s.restarts()).toBe(0);
  });

  test('the plist written to LaunchAgents is the template rendered for the home directory', async () => {
    const s = setup({ loaded: false });
    writeFileSync(s.deps.plistTemplate, '<plist>__HOME__/Applications</plist>');
    await installLaunchAgent(false, { ...s.deps, home: '/Users/a&b' });
    expect(readFileSync(s.deps.plistTarget, 'utf8')).toBe('<plist>/Users/a&amp;b/Applications</plist>');
  });

  test('a failing restart stops the install', async () => {
    const s = setup({ loaded: true, installedPlist: PLIST });
    await expect(installLaunchAgent(true, { ...s.deps, restart: async () => Promise.reject(new Error('RESTART_UNHEALTHY')) })).rejects.toThrow('RESTART_UNHEALTHY');
  });
});
