import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, type RunResult } from '../lib/exec';
import { createMacDeps } from '../lib/mac';

const base = mkdtempSync(join(tmpdir(), 'mac-test-'));
afterAll(async () => {
  await run(['trash', base]);
});

const TOKEN = 'T'.repeat(43);
const SHA = 'cd'.repeat(32);
const meta = { nodRef: 'nod-v0.10.0', sha256: SHA, agentDesktopVersion: '1.3.1' };
const mode = (path: string) => statSync(path).mode & 0o777;

type Handler = (request: Request) => Response | Promise<Response>;

type Seen = { url: string; headers: Headers; body: string };

async function withService<T>(handler: Handler, work: (baseUrl: string, seen: Seen[]) => Promise<T>): Promise<T> {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      seen.push({ url: request.url, headers: request.headers, body: await request.text() });
      return handler(request);
    },
  });
  try {
    return await work(`http://127.0.0.1:${server.port}`, seen);
  } finally {
    await server.stop(true);
  }
}

/** The self-test goes through the second listener: tests point it at the same fake service unless stated otherwise. */
const newDeps = (baseUrl: string, extra: Parameters<typeof createMacDeps>[0] = {}) =>
  createMacDeps({ baseUrl, adminBaseUrl: baseUrl, readToken: () => TOKEN, supportDir: mkdtempSync(join(base, 'support-')), ...extra });

describe('mac health and selfTest', () => {
  test('health sends the bearer token and reports the service verdict with its body', async () => {
    await withService(
      () => Response.json({ ok: true, paused: false }),
      async (url, seen) => {
        expect(await newDeps(url).health()).toEqual({ reachable: true, ok: true, body: { ok: true, paused: false } });
        expect(seen[0]!.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
        expect(new URL(seen[0]!.url).pathname).toBe('/v1/health');
      },
    );
    await withService(
      () => Response.json({ ok: false, paused: true }),
      async (url) => expect(await newDeps(url).health()).toEqual({ reachable: true, ok: false, body: { ok: false, paused: true } }),
    );
  });

  test('a service that answers with a refusal is HEALTH_REJECTED with the status, never unreachable', async () => {
    await withService(
      () => Response.json({ error: 'UNAUTHORIZED: missing or wrong token.' }, { status: 401 }),
      async (url, seen) => {
        const deps = newDeps(url, { sleep: async () => {} });
        await expect(deps.health()).rejects.toThrow('HEALTH_REJECTED: HTTP 401 UNAUTHORIZED: missing or wrong token.');
        // waitReachable stops at the first refusal instead of burning its whole timeout, and the message never holds the token.
        const waited = await deps.waitReachable(30_000).catch((error: Error) => error);
        expect(waited).toBeInstanceOf(Error);
        expect((waited as Error).message).toContain('HTTP 401');
        expect((waited as Error).message).not.toContain(TOKEN);
        expect(seen).toHaveLength(2);
      },
    );
    await withService(
      () => new Response('not json', { status: 502 }),
      async (url) => await expect(newDeps(url).health()).rejects.toThrow('HEALTH_REJECTED: HTTP 502'),
    );
  });

  test('health says unreachable when the service is down, but a missing token still raises', async () => {
    expect(await newDeps('http://127.0.0.1:1').health()).toEqual({ reachable: false, ok: false });
    const noToken = createMacDeps({
      baseUrl: 'http://127.0.0.1:1',
      readToken: () => {
        throw new Error('TOKEN_UNAVAILABLE: security exited with 44');
      },
    });
    await expect(noToken.health()).rejects.toThrow('TOKEN_UNAVAILABLE');
  });

  test('selfTest posts the staged directory and returns ok and missing', async () => {
    await withService(
      () => Response.json({ ok: false, missing: ['sendKeys'] }),
      async (url, seen) => {
        expect(await newDeps(url).selfTest('/staging/dir')).toEqual({ ok: false, missing: ['sendKeys'] });
        expect(new URL(seen[0]!.url).pathname).toBe('/v1/self-test');
        expect(JSON.parse(seen[0]!.body)).toEqual({ dir: '/staging/dir' });
      },
    );
  });

  test('selfTest raises with the reason when the helper could not be loaded or the request was refused', async () => {
    await withService(
      () => Response.json({ ok: false, missing: [], error: 'HELPER_SHA_MISMATCH: boom' }),
      async (url) => await expect(newDeps(url).selfTest('/d')).rejects.toThrow('SELF_TEST_FAILED: HELPER_SHA_MISMATCH: boom'),
    );
    await withService(
      () => Response.json({ error: 'BAD_REQUEST: dir must be ...' }, { status: 400 }),
      async (url) => await expect(newDeps(url).selfTest('/d')).rejects.toThrow('SELF_TEST_REJECTED: HTTP 400 BAD_REQUEST'),
    );
  });
});

describe('mac listeners', () => {
  test('selfTest goes to the unpublished admin port 7913, health to the public port 7912', async () => {
    const urls: string[] = [];
    const fakeFetch = (async (url: string) => {
      urls.push(url);
      return Response.json({ ok: true, missing: [] });
    }) as unknown as typeof fetch;
    const deps = createMacDeps({ fetch: fakeFetch, readToken: () => TOKEN, supportDir: mkdtempSync(join(base, 'support-')) });
    await deps.selfTest('/d');
    await deps.health();
    expect(urls).toEqual(['http://127.0.0.1:7913/v1/self-test', 'http://127.0.0.1:7912/v1/health']);
  });
});

describe('mac waitReachable', () => {
  /** Fake clock: the fake sleep advances it, so the waits cost nothing. */
  const fakeClock = () => {
    let time = 0;
    return { now: () => time, sleep: async (ms: number) => void (time += ms), elapsed: () => time };
  };

  test('returns false once the timeout has passed when nothing listens', async () => {
    const clock = fakeClock();
    const refused = (async () => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7912'), { code: 'ECONNREFUSED' });
    }) as unknown as typeof fetch;
    const deps = createMacDeps({ fetch: refused, readToken: () => TOKEN, supportDir: mkdtempSync(join(base, 'support-')), now: clock.now, sleep: clock.sleep });
    expect(await deps.waitReachable(5000)).toBe(false);
    expect(clock.elapsed()).toBeGreaterThanOrEqual(5000);
  });

  test('returns true as soon as the service answers, a paused one included', async () => {
    const clock = fakeClock();
    let polls = 0;
    const flaky = (async () => {
      if (++polls < 3) throw new Error('connect ECONNREFUSED');
      return Response.json({ ok: false, paused: true });
    }) as unknown as typeof fetch;
    const deps = createMacDeps({ fetch: flaky, readToken: () => TOKEN, supportDir: mkdtempSync(join(base, 'support-')), now: clock.now, sleep: clock.sleep });
    expect(await deps.waitReachable(30_000)).toBe(true);
    expect(polls).toBe(3);
    expect(clock.elapsed()).toBeLessThan(30_000);
  });

  test('an unreadable token raises instead of waiting', async () => {
    const deps = createMacDeps({
      baseUrl: 'http://127.0.0.1:1',
      readToken: () => {
        throw new Error('TOKEN_UNAVAILABLE: security exited with 44');
      },
      sleep: async () => {},
    });
    await expect(deps.waitReachable(5000)).rejects.toThrow('TOKEN_UNAVAILABLE');
  });
});

describe('mac readUpstreamFile with a faked clone', () => {
  const NEW_TAG = 'nod-v0.10.3';
  /** Fake run: a git clone creates the target directory with its files, trash is recorded. */
  const cloneRun = (calls: string[][], files: Record<string, string>, failClone = false): typeof run => async (cmd) => {
    calls.push(cmd);
    if (cmd[0] === 'git') {
      if (failClone) return { exitCode: 128, stdout: '', stderr: 'could not resolve host' };
      const target = cmd.at(-1)!;
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(target, path, '..'), { recursive: true });
        writeFileSync(join(target, path), content);
      }
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  test('clones the official tag once, shallow, on the Mac and returns the file content', async () => {
    const calls: string[][] = [];
    const deps = newDeps('http://127.0.0.1:1', { run: cloneRun(calls, { 'desktop/main/computer-helper.mjs': 'official helper', 'desktop/package.json': '{}' }) });
    expect(await deps.readUpstreamFile(NEW_TAG, 'desktop/main/computer-helper.mjs')).toBe('official helper');
    expect(await deps.readUpstreamFile(NEW_TAG, 'desktop/package.json')).toBe('{}');
    const clones = calls.filter((cmd) => cmd[0] === 'git');
    expect(clones).toHaveLength(1);
    expect(clones[0]!.slice(0, 6)).toEqual(['git', 'clone', '--depth', '1', '--branch', NEW_TAG]);
    expect(clones[0]![6]).toBe('https://github.com/n8n-io/nod.git');
  });

  test('a clone left by a previous run goes to the trash before the new one', async () => {
    const support = mkdtempSync(join(base, 'support-'));
    mkdirSync(join(support, 'tmp', 'upstream-nod-v0.10.0-old'), { recursive: true });
    mkdirSync(join(support, 'tmp', 'keep-me'), { recursive: true });
    const calls: string[][] = [];
    const deps = createMacDeps({ supportDir: support, readToken: () => TOKEN, run: cloneRun(calls, { 'a.txt': 'x' }) });
    await deps.readUpstreamFile(NEW_TAG, 'a.txt');
    expect(calls.filter((cmd) => cmd[0] === 'trash')).toEqual([['trash', join(support, 'tmp', 'upstream-nod-v0.10.0-old')]]);
  });

  test('a failing clone raises UPSTREAM_CLONE_FAILED, never a read from elsewhere', async () => {
    const deps = newDeps('http://127.0.0.1:1', { run: cloneRun([], {}, true) });
    await expect(deps.readUpstreamFile(NEW_TAG, 'a.txt')).rejects.toThrow('UPSTREAM_CLONE_FAILED');
  });

  test('rejects a ref outside NOD_REF and a path that leaves the checkout', async () => {
    const calls: string[][] = [];
    const deps = newDeps('http://127.0.0.1:1', { run: cloneRun(calls, {}) });
    for (const ref of ['main', 'nod-v1.2', 'a'.repeat(39), 'HEAD']) await expect(deps.readUpstreamFile(ref, 'a.txt')).rejects.toThrow('REF_INVALID');
    await expect(deps.readUpstreamFile(NEW_TAG, '../etc/passwd')).rejects.toThrow('UPSTREAM_PATH_INVALID');
    await expect(deps.readUpstreamFile(NEW_TAG, '/etc/passwd')).rejects.toThrow('UPSTREAM_PATH_INVALID');
    expect(calls).toEqual([]);
  });
});

describe('mac readUpstreamFile against a real local git repository', () => {
  const git = async (dir: string, ...args: string[]) => {
    const result = await run(['git', '-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args]);
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout.trim();
  };

  /** Two commits changing desktop/package.json, the tag nod-v9.9.9 on the second one (the tip). */
  async function makeUpstream() {
    const dir = mkdtempSync(join(base, 'upstream-'));
    await git(dir, 'init', '--quiet');
    mkdirSync(join(dir, 'desktop'));
    writeFileSync(join(dir, 'desktop', 'package.json'), '{"version":"first"}');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '--quiet', '-m', 'first');
    const first = await git(dir, 'rev-parse', 'HEAD');
    writeFileSync(join(dir, 'desktop', 'package.json'), '{"version":"second"}');
    await git(dir, 'commit', '--quiet', '-am', 'second');
    await git(dir, 'tag', 'nod-v9.9.9');
    return { url: `file://${dir}`, first, tip: await git(dir, 'rev-parse', 'HEAD') };
  }

  test('readUpstreamFile reads a file at a commit sha', async () => {
    const upstream = await makeUpstream();
    expect(upstream.first).not.toBe(upstream.tip);
    const deps = newDeps('http://127.0.0.1:1', { repoUrl: upstream.url });
    expect(await deps.readUpstreamFile(upstream.first, 'desktop/package.json')).toBe('{"version":"first"}');
    expect(await deps.readUpstreamFile(upstream.tip, 'desktop/package.json')).toBe('{"version":"second"}');
  });

  test('readUpstreamFile reads a file at a tag', async () => {
    const upstream = await makeUpstream();
    const deps = newDeps('http://127.0.0.1:1', { repoUrl: upstream.url });
    expect(await deps.readUpstreamFile('nod-v9.9.9', 'desktop/package.json')).toBe('{"version":"second"}');
  });

  test('a commit sha the repository does not have raises UPSTREAM_CLONE_FAILED', async () => {
    const upstream = await makeUpstream();
    const deps = newDeps('http://127.0.0.1:1', { repoUrl: upstream.url });
    await expect(deps.readUpstreamFile('0'.repeat(40), 'desktop/package.json')).rejects.toThrow('UPSTREAM_CLONE_FAILED');
  });
});

describe('mac helper directories', () => {
  test('stageHelper writes helper/staging/<sha>/ in 0700 and returns the directory', async () => {
    const deps = newDeps('http://127.0.0.1:1');
    const dir = await deps.stageHelper('export const x = 1;\n', meta);
    expect(dir.endsWith(join('helper', 'staging', SHA))).toBe(true);
    expect(readFileSync(join(dir, 'computer-helper.mjs'), 'utf8')).toBe('export const x = 1;\n');
    expect(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))).toEqual(meta);
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, '..'))).toBe(0o700);
    // Second pass: the directory already exists, its content is replaced.
    await deps.stageHelper('export const x = 2;\n', meta);
    expect(readFileSync(join(dir, 'computer-helper.mjs'), 'utf8')).toBe('export const x = 2;\n');
  });

  test('stageHelper refuses a sha that is not 64 hex characters', async () => {
    await expect(newDeps('http://127.0.0.1:1').stageHelper('x', { ...meta, sha256: '../evil' })).rejects.toThrow('HELPER_SHA_INVALID');
  });

  test('activate replaces helper/active with a copy of the staged directory', async () => {
    const support = mkdtempSync(join(base, 'support-'));
    const deps = createMacDeps({ supportDir: support, readToken: () => TOKEN });
    const staged = await deps.stageHelper('new helper', meta);

    // First activation: no previous directory.
    await deps.activate(staged);
    const active = join(support, 'helper', 'active');
    expect(readFileSync(join(active, 'computer-helper.mjs'), 'utf8')).toBe('new helper');
    expect(mode(active)).toBe(0o700);

    // Replacement: the old content is gone, the staging area is intact, nothing lingers next to it.
    writeFileSync(join(active, 'stale.txt'), 'old');
    await deps.activate(staged);
    expect(existsSync(join(active, 'stale.txt'))).toBe(false);
    expect(existsSync(join(staged, 'computer-helper.mjs'))).toBe(true);
    expect(readdirSync(join(support, 'helper')).sort()).toEqual(['active', 'staging']);
  });

  test('a failing trash of the previous helper directory is a warning, the new helper stays active', async () => {
    const support = mkdtempSync(join(base, 'support-'));
    const warnings: string[] = [];
    const failingTrash: typeof run = async () => ({ exitCode: 1, stdout: '', stderr: 'trash: permission denied' });
    const deps = createMacDeps({ supportDir: support, readToken: () => TOKEN, run: failingTrash, warn: (message) => warnings.push(message) });
    const staged = await deps.stageHelper('first helper', meta);
    await deps.activate(staged);
    writeFileSync(join(staged, 'computer-helper.mjs'), 'second helper');
    await expect(deps.activate(staged)).resolves.toBeUndefined();
    expect(readFileSync(join(support, 'helper', 'active', 'computer-helper.mjs'), 'utf8')).toBe('second helper');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('TRASH_FAILED');
    expect(warnings[0]).toContain('permission denied');
    // The orphan directory is reported, not forgotten: it stays next to active/.
    expect(readdirSync(join(support, 'helper')).filter((name) => name.startsWith('active.previous-'))).toHaveLength(1);
  });

  test('installAgentDesktop refuses a version range', async () => {
    await expect(newDeps('http://127.0.0.1:1').installAgentDesktop('^1.3.1')).rejects.toThrow('AGENT_DESKTOP_VERSION_UNSUPPORTED');
  });
});

describe('mac restart', () => {
  const fakeRun = (calls: string[][], exitCode = 0): typeof run => async (cmd) => {
    calls.push(cmd);
    return { exitCode, stdout: '', stderr: exitCode ? 'no such service' : '' } satisfies RunResult;
  };

  test('kickstarts the service label for the current user, then waits for a healthy answer', async () => {
    const calls: string[][] = [];
    let answers = 0;
    await withService(
      () => Response.json({ ok: ++answers >= 3 }),
      async (url) => {
        await newDeps(url, { run: fakeRun(calls), uid: 501, sleep: async () => {} }).restart();
      },
    );
    expect(calls).toEqual([['launchctl', 'kickstart', '-k', 'gui/501/io.github.erom.nod-desktop-bridge']]);
    expect(answers).toBe(3);
  });

  test('allowPaused accepts a service that answers but has no helper yet, plain restart does not', async () => {
    await withService(
      () => Response.json({ ok: false, paused: true }),
      async (url) => {
        const calls: string[][] = [];
        await newDeps(url, { run: fakeRun(calls), uid: 501, sleep: async () => {} }).restart({ allowPaused: true });
        expect(calls).toHaveLength(1);
        const strict = newDeps(url, { run: fakeRun([]), uid: 501, sleep: async () => {}, restartWaitMs: 5 });
        await expect(strict.restart()).rejects.toThrow('RESTART_UNHEALTHY');
      },
    );
    // An unreachable service stays an error even with allowPaused.
    const down = newDeps('http://127.0.0.1:1', { run: fakeRun([]), uid: 501, sleep: async () => {}, restartWaitMs: 5 });
    await expect(down.restart({ allowPaused: true })).rejects.toThrow('RESTART_UNHEALTHY');
  });

  test('raises when launchctl fails or the service never becomes healthy', async () => {
    await expect(newDeps('http://127.0.0.1:1', { run: fakeRun([], 113), uid: 501 }).restart()).rejects.toThrow('RESTART_FAILED');
    await withService(
      () => Response.json({ ok: false, paused: true }),
      async (url) => {
        const deps = newDeps(url, { run: fakeRun([]), uid: 501, sleep: async () => {}, restartWaitMs: 5 });
        await expect(deps.restart()).rejects.toThrow('RESTART_UNHEALTHY');
      },
    );
  });
});
