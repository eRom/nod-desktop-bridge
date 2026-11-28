import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALIGN_EXIT, type AlignResult } from '../lib/align-steps';
import { run, type RunResult } from '../lib/exec';
import {
  BRIDGE_ONLY_PLAN,
  type BridgeOnlyDeps,
  bridgeUrlFrom,
  ensureKeychainToken,
  ensureTailscaleServe,
  install,
  type InstallDeps,
  installBridgeOnly,
  PLAN,
  renderPlist,
} from '../install';

const TOKEN_ERROR = (code: string) => new Error(`${code}: security exited with 44`);
const REF = 'nod-v0.10.3';
const PLIST_TEMPLATE = join(import.meta.dir, '..', '..', 'launchd', 'io.github.erom.nod-desktop-bridge.plist');

describe('ensureKeychainToken', () => {
  test('reuses an existing token without writing anything', async () => {
    const calls: string[][] = [];
    const exec: typeof run = async (cmd) => {
      calls.push(cmd);
      return { exitCode: 0, stdout: '', stderr: '' } satisfies RunResult;
    };
    expect(await ensureKeychainToken({ readToken: () => 'x'.repeat(43), run: exec })).toBe('existing');
    expect(calls).toEqual([]);
  });

  test('creates a 43 character base64url token through security -i stdin, never through argv', async () => {
    let stored = '';
    const calls: Array<{ cmd: string[]; stdin?: string }> = [];
    const exec: typeof run = async (cmd, opts) => {
      calls.push({ cmd, stdin: opts?.stdin });
      stored = /-w (\S+)/.exec(opts?.stdin ?? '')?.[1] ?? '';
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const read = () => {
      if (!stored) throw TOKEN_ERROR('TOKEN_UNAVAILABLE');
      return stored;
    };
    expect(await ensureKeychainToken({ readToken: read, run: exec })).toBe('created');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toEqual(['security', '-i']);
    expect(stored).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(calls[0]!.stdin).toBe(`add-generic-password -U -s nod-desktop-bridge -a token -w ${stored}\n`);
    expect(calls[0]!.cmd.join(' ')).not.toContain(stored);
  });

  test('refuses to overwrite a token that exists but is malformed', async () => {
    const exec: typeof run = async () => {
      throw new Error('must not be called');
    };
    const malformed = () => {
      throw TOKEN_ERROR('TOKEN_MALFORMED');
    };
    await expect(ensureKeychainToken({ readToken: malformed, run: exec })).rejects.toThrow('TOKEN_MALFORMED');
  });

  test('does not create a token when the keychain read failed for another reason than not found', async () => {
    const exec: typeof run = async () => {
      throw new Error('must not be called');
    };
    const locked = () => {
      throw new Error('TOKEN_UNAVAILABLE: security exited with 36');
    };
    await expect(ensureKeychainToken({ readToken: locked, run: exec })).rejects.toThrow('exited with 36');
  });

  test('raises when the keychain write fails', async () => {
    const exec: typeof run = async () => ({ exitCode: 36, stdout: '', stderr: 'denied' });
    const missing = () => {
      throw TOKEN_ERROR('TOKEN_UNAVAILABLE');
    };
    await expect(ensureKeychainToken({ readToken: missing, run: exec })).rejects.toThrow('KEYCHAIN_WRITE_FAILED');
  });
});

describe('renderPlist', () => {
  test('produces a valid plist for the current home, with no placeholder left', async () => {
    const template = readFileSync(PLIST_TEMPLATE, 'utf8');
    const rendered = renderPlist(template, '/Users/a b&c');
    expect(rendered).not.toContain('__HOME__');
    expect(rendered).toContain('<string>/Users/a b&amp;c/Applications/NodDesktopBridge.app/Contents/MacOS/nod-desktop-bridge</string>');
    const dir = mkdtempSync(join(tmpdir(), 'plist-test-'));
    const file = join(dir, 'rendered.plist');
    writeFileSync(file, rendered);
    try {
      const linted = await run(['plutil', '-lint', file]);
      expect(linted.exitCode).toBe(0);
    } finally {
      await run(['trash', dir]);
    }
  });

  test('escapes the angle brackets of the home directory too', () => {
    expect(renderPlist('<string>__HOME__/x</string>', '/Users/<a>')).toBe('<string>/Users/&lt;a&gt;/x</string>');
  });
});

describe('bridgeUrlFrom', () => {
  test('builds the https url from the machine DNS name, without the trailing dot', () => {
    const status = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'my-mac.example.ts.net.' } });
    expect(bridgeUrlFrom(status, 8456)).toBe('https://my-mac.example.ts.net:8456');
  });

  test('raises TAILSCALE_NOT_CONNECTED when the backend is not running', () => {
    const status = JSON.stringify({ BackendState: 'NeedsLogin', Self: { DNSName: 'my-mac.example.ts.net.' } });
    expect(() => bridgeUrlFrom(status, 8456)).toThrow('TAILSCALE_NOT_CONNECTED');
  });

  test('raises TAILSCALE_NOT_CONNECTED when the machine has no DNS name', () => {
    expect(() => bridgeUrlFrom(JSON.stringify({ BackendState: 'Running', Self: {} }), 8456)).toThrow('TAILSCALE_NOT_CONNECTED');
    expect(() => bridgeUrlFrom('not json', 8456)).toThrow('TAILSCALE_NOT_CONNECTED');
  });
});

describe('ensureTailscaleServe', () => {
  const RUNNING = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'my-mac.example.ts.net.' }, CertDomains: ['my-mac.example.ts.net'] });

  /** Fake tailscale: answers by subcommand, records every argv. */
  function fake(answers: { status?: string | Error; statusExit?: number; serveStatus?: string; serve?: RunResult }) {
    const calls: string[][] = [];
    const exec: typeof run = async (cmd) => {
      calls.push(cmd);
      if (cmd[1] === 'status') {
        if (answers.status instanceof Error) throw answers.status;
        return { exitCode: answers.statusExit ?? 0, stdout: answers.status ?? RUNNING, stderr: '' };
      }
      if (cmd[1] === 'serve' && cmd[2] === 'status') return { exitCode: 0, stdout: answers.serveStatus ?? 'No serve config', stderr: '' };
      return answers.serve ?? { exitCode: 0, stdout: '', stderr: '' };
    };
    return { exec, calls };
  }

  test('publishes the local port over https when nothing is served yet', async () => {
    const t = fake({});
    expect(await ensureTailscaleServe({ run: t.exec })).toBe('published');
    expect(t.calls.map((call) => call.slice(1).join(' '))).toEqual(['status --json', 'serve status', 'serve --bg --https=8456 http://127.0.0.1:7912']);
  });

  test('skips when the same target is already published', async () => {
    const t = fake({ serveStatus: 'https://my-mac.example.ts.net:8456 (tailnet only)\n|-- / proxy http://127.0.0.1:7912' });
    expect(await ensureTailscaleServe({ run: t.exec })).toBe('already published');
    expect(t.calls).toHaveLength(2);
  });

  test('refuses when the port serves something else', async () => {
    const t = fake({ serveStatus: 'https://my-mac.example.ts.net:8456\n|-- / proxy http://127.0.0.1:9999' });
    await expect(ensureTailscaleServe({ run: t.exec })).rejects.toThrow('SERVE_PORT_TAKEN');
    expect(t.calls).toHaveLength(2);
  });

  test('a missing tailscale command is TAILSCALE_MISSING', async () => {
    const t = fake({ status: new Error('ENOENT: no such file or directory, posix_spawn tailscale') });
    await expect(ensureTailscaleServe({ run: t.exec })).rejects.toThrow('TAILSCALE_MISSING');
  });

  test.each([['NeedsLogin'], ['Stopped'], ['NoState']])('backend state %s is TAILSCALE_NOT_CONNECTED, nothing is published', async (state) => {
    const t = fake({ status: JSON.stringify({ BackendState: state, CertDomains: [] }) });
    await expect(ensureTailscaleServe({ run: t.exec })).rejects.toThrow('TAILSCALE_NOT_CONNECTED');
    expect(t.calls).toHaveLength(1);
  });

  test('a daemon that cannot be reached (status exits non-zero) is TAILSCALE_NOT_CONNECTED', async () => {
    const t = fake({ status: '', statusExit: 1 });
    await expect(ensureTailscaleServe({ run: t.exec })).rejects.toThrow('TAILSCALE_NOT_CONNECTED');
  });

  test.each([[{ BackendState: 'Running', CertDomains: [] }], [{ BackendState: 'Running' }]])('no certificate domain (%p) is TAILSCALE_HTTPS_DISABLED', async (status) => {
    const t = fake({ status: JSON.stringify(status) });
    await expect(ensureTailscaleServe({ run: t.exec })).rejects.toThrow('TAILSCALE_HTTPS_DISABLED');
    expect(t.calls).toHaveLength(1);
  });

  test('a failing serve command is TAILSCALE_SERVE_FAILED', async () => {
    const t = fake({ serve: { exitCode: 1, stdout: '', stderr: 'serve denied' } });
    await expect(ensureTailscaleServe({ run: t.exec })).rejects.toThrow('TAILSCALE_SERVE_FAILED: serve denied');
  });

  test('a tailscale command that never answers is TAILSCALE_SERVE_FAILED after the time limit', async () => {
    const exec: typeof run = () => new Promise<RunResult>(() => {});
    await expect(ensureTailscaleServe({ run: exec, timeoutMs: 20 })).rejects.toThrow('TAILSCALE_SERVE_FAILED');
  });
});

describe('install', () => {
  /** Fake dependencies that record the order of the calls; every step can be overridden. */
  function setup(overrides: Partial<InstallDeps> = {}) {
    const calls: string[] = [];
    const logs: string[] = [];
    const deps: InstallDeps = {
      arch: 'arm64',
      ensureSigningIdentity: async () => (calls.push('certificate'), { status: 'existing', sha1: 'abc' }),
      ensureKeychainToken: async () => (calls.push('token'), 'existing' as const),
      installBundle: async () => (calls.push('bundle'), 'installed' as const),
      ensureDataDirs: () => void calls.push('dirs'),
      installAgentDesktop: async (ref) => (calls.push(`agent-desktop:${ref}`), { version: '0.1.14', changed: true }),
      installLaunchAgent: async (bundleInstalled) => (calls.push(`launch-agent:${bundleInstalled}`), 'loaded'),
      align: async (ref): Promise<AlignResult> => (calls.push(`align:${ref}`), { code: ALIGN_EXIT.OK, nodRef: ref }),
      ensureTailscaleServe: async () => (calls.push('tailscale'), 'published'),
      bridgeUrl: async () => (calls.push('url'), 'https://my-mac.example.ts.net:8456'),
      log: (message) => logs.push(message),
      ...overrides,
    };
    return { deps, calls, logs };
  }

  test('aligns before publishing with tailscale', async () => {
    const s = setup();
    expect(await install(REF, s.deps)).toBe(0);
    expect(s.calls).toEqual(['certificate', 'token', 'bundle', 'dirs', `agent-desktop:${REF}`, 'launch-agent:true', `align:${REF}`, 'tailscale', 'url']);
  });

  test('prints the bridge url and the next steps, without any token', async () => {
    const s = setup();
    await install(REF, s.deps);
    const text = s.logs.join('\n');
    expect(text).toContain('https://my-mac.example.ts.net:8456');
    expect(text).toContain('bun scripts/token.ts --copy');
    expect(text).toContain('NOD_DESKTOP_BRIDGE_URL=https://my-mac.example.ts.net:8456');
    expect(text).toContain('NOD_DESKTOP_BRIDGE_TOKEN=');
    expect(text).toContain('sh server/nod-desktop-bridge.sh apply <nod-source-dir>');
    expect(text).toContain('sh server/nod-desktop-bridge.sh check <nod-source-dir>');
    expect(text).toContain('Computer use');
    expect(text).toContain('Screen Recording');
  });

  test('asks for the Nod setting and the two permissions before the server check, and names the setting as Nod\'s', async () => {
    const s = setup();
    await install(REF, s.deps);
    const text = s.logs.join('\n');
    expect(text).toContain('In Nod, open Settings > Computer use');
    expect(text.indexOf('Screen Recording')).toBeGreaterThan(-1);
    expect(text.indexOf('Screen Recording')).toBeLessThan(text.indexOf('nod-desktop-bridge.sh check'));
    expect(text.indexOf('nod-desktop-bridge.sh apply')).toBeLessThan(text.indexOf('Screen Recording'));
  });

  test.each(['x64', 'ia32'])('an unsupported architecture (%s) stops with exit 2 and UNSUPPORTED_ARCH before any step', async (arch) => {
    const s = setup({ arch });
    expect(await install(REF, s.deps)).toBe(ALIGN_EXIT.PREFLIGHT);
    expect(s.calls).toEqual([]);
    expect(s.logs.join('\n')).toContain('UNSUPPORTED_ARCH');
  });

  test('an align failure stops before tailscale', async () => {
    const s = setup({ align: async (ref) => ({ code: ALIGN_EXIT.HELPER_DRIFT, nodRef: ref }) });
    expect(await install(REF, s.deps)).toBe(ALIGN_EXIT.HELPER_DRIFT);
    expect(s.calls).not.toContain('tailscale');
    expect(s.calls).not.toContain('url');
  });

  test('a reference that is neither a tag nor a full commit sha stops before any step', async () => {
    const s = setup();
    expect(await install('main', s.deps)).toBe(ALIGN_EXIT.PREFLIGHT);
    expect(s.calls).toEqual([]);
    expect(s.logs.join('\n')).toContain('unexpected reference "main"');
  });

  test('a step that throws a non-tailscale error propagates', async () => {
    const s = setup({ installBundle: async () => Promise.reject(new Error('BUNDLE_COPY_FAILED: nope')) });
    await expect(install(REF, s.deps)).rejects.toThrow('BUNDLE_COPY_FAILED');
    expect(s.calls).toEqual(['certificate', 'token']);
  });

  test('a tailscale failure ends the install with a resumable message, and the second pass keeps the keychain token', async () => {
    let stored = '';
    const securityCalls: string[][] = [];
    const exec: typeof run = async (cmd, opts) => {
      securityCalls.push(cmd);
      stored = /-w (\S+)/.exec(opts?.stdin ?? '')?.[1] ?? '';
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const read = () => {
      if (!stored) throw TOKEN_ERROR('TOKEN_UNAVAILABLE');
      return stored;
    };
    const realToken = () => ensureKeychainToken({ readToken: read, run: exec });

    const first = setup({
      ensureKeychainToken: realToken,
      ensureTailscaleServe: async () => Promise.reject(new Error('TAILSCALE_NOT_CONNECTED: the backend state is NeedsLogin')),
    });
    expect(await install(REF, first.deps)).toBe(1);
    const firstLog = first.logs.join('\n');
    expect(firstLog).toContain('TAILSCALE_NOT_CONNECTED');
    expect(firstLog).toContain('tailscale up');
    expect(firstLog).toContain(`bun scripts/install.ts ${REF}`);
    expect(first.calls).not.toContain('url');
    const tokenAfterFirstPass = stored;
    expect(securityCalls).toHaveLength(1);

    const second = setup({ ensureKeychainToken: realToken });
    expect(await install(REF, second.deps)).toBe(0);
    expect(securityCalls).toHaveLength(1);
    expect(stored).toBe(tokenAfterFirstPass);
  });
});

describe('installBridgeOnly', () => {
  /** Spy dependencies: any key outside the allowed list (tailscale, align) fails the test. */
  function setup(options: { bundle?: 'installed' | 'unchanged'; healthy?: boolean[] } = {}) {
    const calls: string[] = [];
    const healthy = [...(options.healthy ?? [true])];
    const allowed: BridgeOnlyDeps = {
      ensureSigningIdentity: async () => (calls.push('signing'), { status: 'existing', sha1: 'abc' }),
      ensureKeychainToken: async () => (calls.push('token'), 'existing' as const),
      installBundle: async () => (calls.push('bundle'), options.bundle ?? 'unchanged'),
      ensureDataDirs: () => void calls.push('dirs'),
      installLaunchAgent: async (bundleInstalled) => (calls.push(`agent:${bundleInstalled}`), 'already loaded'),
      health: async () => (calls.push('health'), { ok: healthy.length > 1 ? healthy.shift()! : healthy[0]! }),
      log: () => {},
      sleep: async () => void calls.push('sleep'),
    };
    const deps = new Proxy(allowed, {
      get(target, key) {
        if (!(key in target) && key !== 'healthWaitMs') throw new Error(`bridge-only touched an unexpected dependency: ${String(key)}`);
        return target[key as keyof BridgeOnlyDeps];
      },
    });
    return { deps, calls };
  }

  test('runs the Mac steps in order and touches nothing else (no tailscale, no align)', async () => {
    const s = setup({ bundle: 'unchanged' });
    expect(await installBridgeOnly(s.deps)).toBe(0);
    expect(s.calls).toEqual(['signing', 'token', 'bundle', 'dirs', 'agent:false', 'health']);
  });

  test('tells the LaunchAgent step when the bundle was replaced, so the service restarts', async () => {
    const s = setup({ bundle: 'installed' });
    await installBridgeOnly(s.deps);
    expect(s.calls).toContain('agent:true');
  });

  test('waits for a healthy service, polling until it answers ok', async () => {
    const s = setup({ healthy: [false, false, true] });
    expect(await installBridgeOnly({ ...s.deps, healthWaitMs: 60_000 })).toBe(0);
    expect(s.calls.filter((call) => call === 'health')).toHaveLength(3);
    expect(s.calls.filter((call) => call === 'sleep')).toHaveLength(2);
  });

  test('fails with BRIDGE_UNHEALTHY when the service never answers healthy in time', async () => {
    const s = setup({ healthy: [false] });
    await expect(installBridgeOnly({ ...s.deps, healthWaitMs: 0 })).rejects.toMatchObject({ code: 'BRIDGE_UNHEALTHY' });
  });
});

describe('the CLI itself', () => {
  const cli = (...args: string[]) => run(['bun', 'scripts/install.ts', ...args], { cwd: import.meta.dir + '/../..' });

  test('--dry-run with a reference lists every planned step and exits 0 without executing any', async () => {
    const result = await cli(REF, '--dry-run');
    expect(result.exitCode).toBe(0);
    for (let i = 1; i <= PLAN.length; i++) expect(result.stdout).toContain(`  ${i}. `);
    expect(result.stdout).toContain('tailscale serve --bg --https=8456 http://127.0.0.1:7912');
    expect(result.stdout).toContain(REF);
  });

  test('--bridge-only --dry-run lists the Mac-only plan and exits 0 without executing any', async () => {
    const result = await cli('--bridge-only', '--dry-run');
    expect(result.exitCode).toBe(0);
    for (let i = 1; i <= BRIDGE_ONLY_PLAN.length; i++) expect(result.stdout).toContain(`  ${i}. `);
    expect(result.stdout).not.toContain('tailscale serve --bg');
    expect(result.stdout).not.toContain('.env');
  });

  test('--dry-run validates the reference like the real run: exit 2, no plan printed', async () => {
    const result = await cli('main', '--dry-run');
    expect(result.exitCode).toBe(2);
    expect(result.stdout).not.toContain('plan for');
    expect(result.stdout).not.toContain('  1. ');
    expect(result.stderr).toContain('unexpected reference "main"');
  });

  test('--help prints the usage', async () => {
    const result = await cli('--help');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage: bun scripts/install.ts');
    expect(result.stdout).toContain('--bridge-only');
  });

  test.each([[['--nope']], [[]], [['--dry-run']], [['--bridge-only', REF]], [[REF, 'nod-v0.10.4']]] as const)('arguments %p exit 64 with the usage', async (args) => {
    const result = await cli(...args);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('Usage: bun scripts/install.ts');
  });
});
