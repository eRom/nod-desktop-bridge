import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkRequest } from '../src/guard';
import { createGuardContext } from '../src/guard-context';
import type { LoadedHelper } from '../src/helper-loader';
import { appendRequestLog, type RequestLogEntry } from '../src/request-log';
import { createBridgeServer } from '../src/server';

const TOKEN = 'T'.repeat(43);
const SHA = 'a'.repeat(64);
const root = mkdtempSync(join(tmpdir(), 'nod-server-'));
const stagingRoot = join(root, 'staging');
const logFile = join(root, 'requests.jsonl');
beforeAll(() => mkdirSync(stagingRoot));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Helper = LoadedHelper['helper'];
const loaded = (helper: Partial<Helper> = {}, sha = SHA): LoadedHelper => ({
  meta: { nodRef: 'nod-v0.10.0', sha256: sha, agentDesktopVersion: '1.3.1' },
  helper: { request: async () => ({}), cancel: async () => {}, ...helper },
});

type Options = {
  helper?: LoadedHelper | undefined;
  guard?: (r: Record<string, unknown>) => Promise<string | undefined>;
  loadStaged?: (dir: string) => Promise<LoadedHelper>;
  onSuccess?: (r: Record<string, unknown>, result: Record<string, unknown>) => Promise<void> | void;
  log?: (e: RequestLogEntry) => void;
};
const running: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(() => {
  for (const server of running.splice(0)) server.stop(true);
});

function start(options: Options = {}) {
  const helper = 'helper' in options ? options.helper : loaded();
  const deps = {
    token: TOKEN,
    stagingRoot,
    getHelper: () => helper,
    loadStaged: options.loadStaged ?? (async () => loaded()),
    guard: options.guard ?? (async () => undefined),
    log: options.log ?? (() => {}),
    onSuccess: options.onSuccess,
  };
  const server = createBridgeServer(deps, { port: 0 });
  const adminServer = createBridgeServer(deps, { port: 0, admin: true });
  running.push(server, adminServer);
  const base = `http://127.0.0.1:${server.port}`;
  const adminBase = `http://127.0.0.1:${adminServer.port}`;
  type CallInit = { method?: string; token?: string | null; sha?: string | null; body?: unknown; raw?: string; listener?: 'public' | 'admin' };
  /** By default /v1/self-test goes to the administration listener, everything else to the public listener. */
  const call = (path: string, init: CallInit = {}) => {
    const origin = (init.listener ?? (path === '/v1/self-test' ? 'admin' : 'public')) === 'admin' ? adminBase : base;
    const headers: Record<string, string> = {};
    if (init.token !== null) headers.authorization = `Bearer ${init.token ?? TOKEN}`;
    if (init.sha !== null) headers['x-nod-helper-sha256'] = init.sha ?? SHA;
    return fetch(origin + path, {
      method: init.method ?? 'POST',
      headers,
      body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
    });
  };
  const send = (request: Record<string, unknown>, init: CallInit = {}) => call('/v1/request', { ...init, body: { request } });
  return { server, adminServer, base, call, send };
}

describe('server binding', () => {
  test('both listeners are on the loopback interface only', () => {
    const { server, adminServer } = start();
    expect(server.hostname).toBe('127.0.0.1');
    expect(adminServer.hostname).toBe('127.0.0.1');
  });
});

describe('listener split', () => {
  test('self-test is not served by the public listener: 404 even with a valid token', async () => {
    const { call } = start();
    const response = await call('/v1/self-test', { listener: 'public', body: { dir: '/x' } });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'NOT_FOUND: unknown route.' });
  });

  test('the public listener keeps /v1/request and /v1/health', async () => {
    const { call, send } = start();
    expect((await send({ op: 'apps' })).status).toBe(200);
    expect((await call('/v1/health', { method: 'GET' })).status).toBe(200);
  });

  test('the admin listener serves /v1/self-test and /v1/health but never /v1/request', async () => {
    const { call, send } = start();
    expect((await call('/v1/health', { method: 'GET', listener: 'admin' })).status).toBe(200);
    expect((await call('/v1/self-test', { listener: 'admin', body: { dir: '/x' } })).status).toBe(400);
    expect((await send({ op: 'apps' }, { listener: 'admin' })).status).toBe(404);
  });

  test('the admin listener checks the token too', async () => {
    const { call } = start();
    expect((await call('/v1/self-test', { listener: 'admin', token: null, body: { dir: '/x' } })).status).toBe(401);
    expect((await call('/v1/health', { listener: 'admin', method: 'GET', token: 'W'.repeat(43) })).status).toBe(401);
  });

  test('the admin port never equals a published port', async () => {
    const { LOCAL_PORT, ADMIN_PORT, SERVE_PORT } = await import('../src/config');
    expect(new Set([LOCAL_PORT, ADMIN_PORT, SERVE_PORT]).size).toBe(3);
  });
});

describe('authentication', () => {
  test('rejects a missing token, a wrong token and a malformed header with 401, on every route', async () => {
    const { call, send } = start();
    for (const token of [null, 'W'.repeat(43), 'T'.repeat(42), 'T'.repeat(44), '']) {
      expect((await send({ op: 'apps' }, { token })).status).toBe(401);
    }
    expect((await call('/v1/health', { method: 'GET', token: null })).status).toBe(401);
    expect((await call('/v1/self-test', { token: 'W'.repeat(43), body: { dir: '/x' } })).status).toBe(401);
    const response = await fetch(`http://127.0.0.1:${(await start()).server.port}/v1/request`, { method: 'POST', headers: { authorization: TOKEN } });
    expect(response.status).toBe(401);
  });

  test('checks the token before the version, the body and the guard', async () => {
    const calls: string[] = [];
    const { call } = start({
      guard: async () => {
        calls.push('guard');
        return undefined;
      },
    });
    const response = await call('/v1/request', { token: 'W'.repeat(43), sha: 'f'.repeat(64), raw: 'not json' });
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });
});

describe('version, body and guard order', () => {
  test('a different x-nod-helper-sha256 gives 409 VERSION_MISMATCH and nothing runs', async () => {
    const calls: string[] = [];
    const { send } = start({
      helper: loaded({
        request: async () => {
          calls.push('helper');
          return {};
        },
      }),
      guard: async () => {
        calls.push('guard');
        return undefined;
      },
    });
    for (const sha of ['b'.repeat(64), null, 'garbage']) {
      const response = await send({ op: 'apps' }, { sha });
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: string }).error).toStartWith('VERSION_MISMATCH: ');
    }
    expect(calls).toEqual([]);
  });

  test('checks the version before reading the body', async () => {
    const { call } = start();
    expect((await call('/v1/request', { sha: 'b'.repeat(64), raw: 'not json' })).status).toBe(409);
  });

  test('a bad body gives 400 and the guard is not called', async () => {
    const calls: string[] = [];
    const { call } = start({
      guard: async () => {
        calls.push('guard');
        return undefined;
      },
    });
    expect((await call('/v1/request', { raw: 'not json' })).status).toBe(400);
    expect((await call('/v1/request', { body: { nothing: 1 } })).status).toBe(400);
    expect((await call('/v1/request', { body: { request: [] } })).status).toBe(400);
    expect((await call('/v1/request', { body: { request: null } })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  test('no helper loaded gives 503 PAUSED, health says paused', async () => {
    const { send, call } = start({ helper: undefined });
    const response = await send({ op: 'apps' });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: string }).error).toStartWith('PAUSED: ');
    const health = (await (await call('/v1/health', { method: 'GET' })).json()) as Record<string, unknown>;
    expect(health.paused).toBe(true);
    expect(health.ok).toBe(false);
  });

  test('a guard refusal gives 200 with the POLICY_DENIED message and helper.request is never called', async () => {
    let called = 0;
    const { send } = start({
      helper: loaded({
        request: async () => {
          called++;
          return {};
        },
      }),
      guard: async () => 'POLICY_DENIED: The Mac bridge never lets Nod use Terminal.',
    });
    const response = await send({ op: 'open', bundle: 'com.apple.Terminal' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ error: 'POLICY_DENIED: The Mac bridge never lets Nod use Terminal.' });
    expect(called).toBe(0);
  });

  test('a guard that throws fails closed', async () => {
    let called = 0;
    const { send } = start({
      helper: loaded({
        request: async () => {
          called++;
          return {};
        },
      }),
      guard: async () => {
        throw new Error('apps unreadable');
      },
    });
    const body = (await (await send({ op: 'press', app: 'X' })).json()) as { error: string };
    expect(body.error).toStartWith('POLICY_DENIED: ');
    expect(called).toBe(0);
  });
});

describe('relay', () => {
  test('success returns the helper value as { result }', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const { send } = start({
      helper: loaded({
        request: async (request) => {
          seen.push(request);
          return { apps: [{ pid: 1, name: 'TextEdit' }] };
        },
      }),
    });
    const response = await send({ op: 'apps' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { apps: [{ pid: 1, name: 'TextEdit' }] } });
    expect(seen).toEqual([{ op: 'apps' }]);
  });

  test('a helper rejection is relayed word for word as { error }', async () => {
    const { send } = start({
      helper: loaded({
        request: async () => {
          throw new Error('STALE_REF: x');
        },
      }),
    });
    const response = await send({ op: 'apps' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ error: 'STALE_REF: x' });
  });

  test('concurrent requests keep their own step', async () => {
    const pending = new Map<string, (value: Record<string, unknown>) => void>();
    const cancelled: Array<string | undefined> = [];
    const { send } = start({
      helper: loaded({
        request: (request) =>
          new Promise((resolve) => {
            pending.set(request.step as string, resolve);
          }),
        cancel: async (step) => {
          cancelled.push(step);
        },
      }),
    });
    const a = send({ op: 'snapshot', step: 'a' });
    const b = send({ op: 'snapshot', step: 'b' });
    while (pending.size < 2) await Bun.sleep(5);
    const cancel = await send({ op: 'cancel', step: 'a' });
    expect(cancel.status).toBe(200);
    expect(cancelled).toEqual(['a']);
    pending.get('b')!({ own: 'b' });
    expect(await (await b).json()).toEqual({ result: { own: 'b' } });
    pending.get('a')!({ own: 'a' });
    expect(await (await a).json()).toEqual({ result: { own: 'a' } });
  });

  test('cancel without a step cancels everything, a non-string step is a bad request', async () => {
    const cancelled: Array<string | undefined> = [];
    const { send } = start({ helper: loaded({ cancel: async (step) => void cancelled.push(step) }) });
    expect((await send({ op: 'cancel' })).status).toBe(200);
    expect(cancelled).toEqual([undefined]);
    expect((await send({ op: 'cancel', step: 5 })).status).toBe(400);
    expect(cancelled).toHaveLength(1);
  });

  test('onSuccess sees the request and the result, a failing onSuccess does not fail the request', async () => {
    const seen: unknown[] = [];
    const { send } = start({
      helper: loaded({ request: async () => ({ ok: 1 }) }),
      onSuccess: async (request, result) => {
        seen.push([request, result]);
        throw new Error('table full');
      },
    });
    const response = await send({ op: 'snapshot', app: 'TextEdit' });
    expect(await response.json()).toEqual({ result: { ok: 1 } });
    expect(seen).toEqual([[{ op: 'snapshot', app: 'TextEdit' }, { ok: 1 }]]);
  });

  test('unknown routes and wrong methods are refused after authentication', async () => {
    const { call } = start();
    expect((await call('/v1/nothing', { method: 'GET' })).status).toBe(404);
    expect((await call('/v1/health', { method: 'POST' })).status).toBe(405);
  });
});

describe('health', () => {
  test('rejects without a version header being required, and reports the loaded helper', async () => {
    const { call } = start({ helper: loaded({ request: async () => ({ accessibility: 'granted' }) }) });
    const response = await call('/v1/health', { method: 'GET', sha: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      helperSha256: SHA,
      nodRef: 'nod-v0.10.0',
      agentDesktopVersion: '1.3.1',
      paused: false,
      permissions: { accessibility: 'granted' },
    });
  });

  test('reports a permissions failure instead of failing the route', async () => {
    const { call } = start({
      helper: loaded({
        request: async () => {
          throw new Error('AGENT_DESKTOP_MISSING');
        },
      }),
    });
    const body = (await (await call('/v1/health', { method: 'GET' })).json()) as { permissions: unknown };
    expect(body.permissions).toEqual({ error: 'AGENT_DESKTOP_MISSING' });
  });
});

describe('self-test', () => {
  const hex = (n: number) => String(n).repeat(64).slice(0, 64);
  const stage = (name: string, source: string) => {
    const dir = join(stagingRoot, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'computer-helper.mjs'), source);
    return dir;
  };
  const okSource = "export function createComputerHelper({ binary, presence }) { return { request: async () => ({}), cancel: async () => {} }; }\n";
  const vibrateSource =
    "export function createComputerHelper({ presence }) { presence.vibrate(); return { request: async () => ({}), cancel: async () => {} }; }\n";

  test('refuses a dir outside <stagingRoot>/<64 hex> with 400 and imports nothing', async () => {
    let imported = 0;
    const { call } = start({
      loadStaged: async () => {
        imported++;
        return loaded();
      },
    });
    const good = stage(hex(1), okSource);
    const outside = mkdtempSync(join(root, 'outside-'));
    writeFileSync(join(outside, 'computer-helper.mjs'), okSource);
    symlinkSync(outside, join(stagingRoot, hex(2)));
    mkdirSync(join(stagingRoot, 'active'), { recursive: true });
    const bad: unknown[] = [
      '/tmp/x',
      join(stagingRoot, '..', 'active'),
      join(stagingRoot, 'not-a-sha'),
      join(good, 'sub'),
      join(stagingRoot, hex(9)),
      join(stagingRoot, hex(2)),
      stagingRoot,
      '',
      42,
      undefined,
      `${stagingRoot}/${hex(1)}/../active`,
    ];
    for (const dir of bad) {
      const response = await call('/v1/self-test', { body: { dir } });
      expect([dir, response.status]).toEqual([dir, 400]);
    }
    expect((await call('/v1/self-test', { raw: 'nope' })).status).toBe(400);
    expect(imported).toBe(0);
  });

  test('a helper using presence.vibrate is { ok: false, missing: [presence.vibrate] } and is never imported', async () => {
    let imported = 0;
    const { call } = start({
      loadStaged: async () => {
        imported++;
        return loaded();
      },
    });
    const dir = stage(hex(3), vibrateSource);
    const response = await call('/v1/self-test', { body: { dir }, sha: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, missing: ['presence.vibrate'] });
    expect(imported).toBe(0);
  });

  test('a conforming helper is loaded and asked for permissions then apps', async () => {
    const ops: unknown[] = [];
    const dirs: string[] = [];
    const { call } = start({
      loadStaged: async (dir) => {
        dirs.push(dir);
        return loaded({
          request: async (request) => {
            ops.push(request.op);
            return {};
          },
        });
      },
    });
    const dir = stage(hex(4), okSource);
    expect(await (await call('/v1/self-test', { body: { dir } })).json()).toEqual({ ok: true, missing: [] });
    expect(ops).toEqual(['permissions', 'apps']);
    expect(dirs).toEqual([realpathSync(dir)]);
  });

  test('a helper that fails to load or to answer gives ok false with the error', async () => {
    const { call } = start({
      loadStaged: async () => {
        throw Object.assign(new Error('computer-helper.mjs is wrong'), { code: 'HELPER_SHA_MISMATCH' });
      },
    });
    const dir = stage(hex(5), okSource);
    expect(await (await call('/v1/self-test', { body: { dir } })).json()).toEqual({ ok: false, missing: [], error: 'computer-helper.mjs is wrong' });
  });

  test('a PERM_DENIED apps failure passes the self-test', async () => {
    const { call } = start({
      loadStaged: async () =>
        loaded({
          request: async (request) => {
            if (request.op === 'apps') throw new Error('PERM_DENIED: accessibility permission is not granted');
            return {};
          },
        }),
    });
    const dir = stage(hex(7), okSource);
    expect(await (await call('/v1/self-test', { body: { dir } })).json()).toEqual({ ok: true, missing: [], permission: 'denied' });
  });

  test('another apps failure fails the self-test', async () => {
    const { call } = start({
      loadStaged: async () =>
        loaded({
          request: async (request) => {
            if (request.op === 'apps') throw new Error('AGENT_DESKTOP_MISSING');
            return {};
          },
        }),
    });
    const dir = stage(hex(8), okSource);
    expect(await (await call('/v1/self-test', { body: { dir } })).json()).toEqual({ ok: false, missing: [], error: 'AGENT_DESKTOP_MISSING' });
  });

  test('refuses a second self-test while one is running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { call } = start({
      loadStaged: async () => {
        await gate;
        return loaded();
      },
    });
    const dir = stage(hex(6), okSource);
    const first = call('/v1/self-test', { body: { dir } });
    await Bun.sleep(100);
    expect((await call('/v1/self-test', { body: { dir } })).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
  });
});

describe('request log', () => {
  test('never contains the text of a type request, only op, bundle, outcome and duration', async () => {
    const path = join(root, 'secret.jsonl');
    const { send } = start({
      helper: loaded({ request: async () => ({ typed: true }) }),
      log: (entry) => appendRequestLog(path, entry),
    });
    await send({ op: 'type', app: 'TextEdit', bundle: 'com.apple.TextEdit', text: 'lait-secret', ref: '@abc123:e1', control: { role: 'textarea', name: 'lait-secret' } });
    await send({ op: 'type', text: 'lait-secret' }, { token: 'W'.repeat(43) });
    const content = readFileSync(path, 'utf8');
    expect(content).not.toContain('lait-secret');
    const [ok, denied] = content.trim().split('\n').map((line) => JSON.parse(line));
    expect(ok).toMatchObject({ op: 'type', bundle: 'com.apple.TextEdit', outcome: 'ok' });
    expect(typeof ok.ms).toBe('number');
    expect(new Date(ok.ts).toISOString()).toBe(ok.ts);
    expect(denied).toMatchObject({ outcome: 'UNAUTHORIZED' });
  });

  test('logs the error code of a refusal, never its message, and a failing log does not fail the request', async () => {
    const entries: RequestLogEntry[] = [];
    const { send } = start({
      helper: loaded({
        request: async () => {
          throw new Error('STALE_REF: control "lait-secret" moved');
        },
      }),
      log: (entry) => {
        entries.push(entry);
        throw new Error('disk full');
      },
    });
    const response = await send({ op: 'press', app: 'TextEdit' });
    expect(response.status).toBe(200);
    expect(entries[0]).toMatchObject({ op: 'press', outcome: 'STALE_REF' });
    expect(JSON.stringify(entries)).not.toContain('lait-secret');
  });
});

describe('refs follow their snapshot (Ruling 16), with the real guard', () => {
  const apps = [
    { pid: 101, name: 'TextEdit', bundle: 'com.apple.TextEdit' },
    { pid: 104, name: 'Safari', bundle: 'com.apple.Safari' },
    { pid: 107, name: 'Notes', bundle: 'com.apple.Notes' },
  ];
  const snapshots: Record<string, Record<string, unknown>> = {
    TextEdit: { tree: { role: 'window', children: [{ role: 'textarea', ref_id: '@textedt1:e1' }] } },
    Safari: { tree: { role: 'window', children: [{ role: 'link', ref_id: '@safari01:e1' }] } },
    Notes: { tree: { role: 'window', children: [{ role: 'textarea', ref_id: '@notes001:e1' }] } },
  };

  function startGuarded() {
    const pressed: Array<Record<string, unknown>> = [];
    const helper = loaded({
      request: async (request) => {
        if (request.op === 'apps') return { apps };
        if (request.op === 'snapshot') return snapshots[request.app as string]!;
        pressed.push(request);
        return { pressed: true };
      },
    });
    const { ctx, recordRefs } = createGuardContext({ localBlocklistPath: null,
      getHelper: () => helper,
      run: async () => ({ exitCode: 0, stdout: '/Applications/X.app\n', stderr: '' }),
      now: () => Date.now(),
    });
    const harness = start({ helper, guard: (request) => checkRequest(request, ctx), onSuccess: recordRefs });
    const press = (app: string, ref: string) =>
      harness.send({ op: 'press', app, ref, control: { role: 'textarea', name: 'Body' } }).then((response) => response.json() as Promise<{ error?: string }>);
    return { ...harness, pressed, press };
  }

  test('a press on a ref relayed from a TextEdit snapshot is allowed', async () => {
    const { send, press, pressed } = startGuarded();
    await send({ op: 'snapshot', app: 'TextEdit', pid: 101 });
    expect(await press('TextEdit', '@textedt1:e1')).toEqual({ result: { pressed: true } });
    expect(pressed).toHaveLength(1);
  });

  test('a press on a ref relayed from a Safari snapshot is refused', async () => {
    const { send, press, pressed } = startGuarded();
    await send({ op: 'snapshot', app: 'Safari', pid: 104 });
    for (const app of ['Safari', 'TextEdit']) expect((await press(app, '@safari01:e1')).error).toStartWith('POLICY_DENIED: ');
    expect(pressed).toHaveLength(0);
  });

  test('an id typed into a TextEdit window and evicted from the table cannot be adopted by TextEdit', async () => {
    const { send, press, pressed } = startGuarded();
    await send({ op: 'snapshot', app: 'Safari', pid: 104 });
    for (let i = 0; i < 500; i++) {
      snapshots.TextEdit = { tree: { role: 'window', children: [{ role: 'textarea', ref_id: `@fill${String(i).padStart(5, '0')}:e1` }] } };
      await send({ op: 'snapshot', app: 'TextEdit', pid: 101 });
    }
    snapshots.TextEdit = { tree: { role: 'textarea', value: '@safari01:e1', name: '@safari01:e1', ref_id: '@textedt9:e1' } };
    await send({ op: 'snapshot', app: 'TextEdit', pid: 101 });
    expect((await press('TextEdit', '@safari01:e1')).error).toBe('POLICY_DENIED: The Mac bridge did not see the snapshot of this ref.');
    expect(pressed).toHaveLength(0);
  });

  test('a TextEdit press cannot use the ref of another allowed app, nor a ref the bridge never relayed', async () => {
    const { send, press, pressed } = startGuarded();
    await send({ op: 'snapshot', app: 'Notes', pid: 107 });
    expect((await press('TextEdit', '@notes001:e1')).error).toBe('POLICY_DENIED: This ref belongs to another app.');
    expect((await press('TextEdit', '@forged01:e1')).error).toBe('POLICY_DENIED: The Mac bridge did not see the snapshot of this ref.');
    expect(pressed).toHaveLength(0);
  });
});
