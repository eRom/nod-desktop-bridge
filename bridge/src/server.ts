import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { contractGaps, inspectHelperSource } from './helper-contract';
import type { LoadedHelper } from './helper-loader';
import type { RequestLogEntry } from './request-log';

export type BridgeDeps = {
  token: string;
  /** Root of the staged helpers: `<stagingRoot>/<sha256>/`. */
  stagingRoot: string;
  getHelper(): LoadedHelper | undefined;
  loadStaged(dir: string): Promise<LoadedHelper>;
  /** `undefined` = allowed; otherwise the `POLICY_DENIED: ...` string relayed as is. */
  guard(request: Record<string, unknown>): Promise<string | undefined>;
  log(entry: RequestLogEntry): void;
  /** Called after every successful helper response, before replying (the filter learns the ref owners there). */
  onSuccess?(request: Record<string, unknown>, result: Record<string, unknown>): Promise<void> | void;
};

type Reply = { status: number; body: Record<string, unknown>; op: string; bundle?: string };

/** A request can last 120 s, well beyond the default `idleTimeout` of Bun.serve (10 s). */
const REQUEST_TIMEOUT_SECONDS = 130;
/** /v1/health reads the permissions from the helper, which can exceed the default 10 s. */
const HEALTH_TIMEOUT_SECONDS = 30;
const MAX_BODY_BYTES = 1024 * 1024;
const STAGING_DIR_NAME = /^[0-9a-f]{64}$/;
const HELPER_SHA_HEADER = /^[0-9a-f]{64}$/i;
const ERROR_CODE = /^([A-Z][A-Z0-9_]*):/;

const sha256 = (text: string) => createHash('sha256').update(text).digest();

const bad = (message: string): Record<string, unknown> => ({ error: `BAD_REQUEST: ${message}` });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Stable code of a result for the log: never the message, which may quote content. */
const outcomeOf = (body: Record<string, unknown>) =>
  typeof body.error === 'string' ? (ERROR_CODE.exec(body.error)?.[1] ?? 'ERROR') : 'ok';

/**
 * Staging folder requested by the alignment self-test, or `undefined`. Only `<stagingRoot>/<64 hex>` is accepted,
 * without a symbolic link (compared after realpath): nothing else must ever be loaded by `import()`.
 */
async function confinedStagingDir(stagingRoot: string, dir: unknown): Promise<string | undefined> {
  if (typeof dir !== 'string' || dir === '' || dir.includes('\0')) return undefined;
  const resolved = resolve(dir);
  if (dirname(resolved) !== resolve(stagingRoot) || !STAGING_DIR_NAME.test(basename(resolved))) return undefined;
  try {
    const real = await realpath(resolved);
    return real === join(await realpath(stagingRoot), basename(resolved)) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One HTTP listener of the bridge. Two roles, two ports: the public listener (/v1/request, /v1/health) is the one
 * that tailscale serve publishes; the administration listener (`admin: true`, /v1/self-test, /v1/health) stays on the
 * loopback interface and is never published, so the self-test is not reachable from the tailnet.
 */
export function createBridgeServer(deps: BridgeDeps, options: { port: number; admin?: boolean }) {
  const admin = options.admin === true;
  const expectedDigest = sha256(deps.token);
  let selfTestRunning = false;

  /** Constant-time comparison: the SHA-256 digests are compared, of equal length whatever the input. */
  function isAuthorized(request: Request): boolean {
    const match = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '');
    return match !== null && timingSafeEqual(sha256(match[1]!), expectedDigest);
  }

  async function handleRequest(request: Request): Promise<Reply> {
    const helperHandle = deps.getHelper();
    const op = 'request';
    if (!helperHandle) return { status: 503, body: { error: 'PAUSED: The Mac bridge is paused, no helper is loaded.' }, op };
    const sent = request.headers.get('x-nod-helper-sha256') ?? '';
    if (!HELPER_SHA_HEADER.test(sent) || sent.toLowerCase() !== helperHandle.meta.sha256.toLowerCase()) {
      return { status: 409, body: { error: 'VERSION_MISMATCH: The Mac bridge runs another helper version than the server expects.' }, op };
    }

    let step: Record<string, unknown>;
    try {
      const parsed = JSON.parse(await request.text()) as { request?: unknown };
      const inner = parsed?.request;
      if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) {
        return { status: 400, body: bad('the body must be { "request": { ... } }'), op };
      }
      step = inner as Record<string, unknown>;
    } catch {
      return { status: 400, body: bad('the body is not valid JSON'), op };
    }
    const stepOp = typeof step.op === 'string' ? step.op.slice(0, 32) : 'unknown';
    const bundle = typeof step.bundle === 'string' ? step.bundle.slice(0, 128) : undefined;
    const reply = (status: number, body: Record<string, unknown>): Reply => ({ status, body, op: stepOp, bundle });

    let denial: string | undefined;
    try {
      denial = await deps.guard(step);
    } catch {
      // The filter cannot conclude (unreadable apps, failing mdfind): refuse, never let it through.
      denial = 'POLICY_DENIED: The Mac bridge could not check this step, so it did not run.';
    }
    if (denial !== undefined) return reply(200, { error: denial });

    const { helper } = helperHandle;
    try {
      if (step.op === 'cancel') {
        if (step.step !== undefined && typeof step.step !== 'string') return reply(400, bad('step must be a string'));
        await helper.cancel(step.step);
        return reply(200, { result: {} });
      }
      const result = await helper.request(step);
      try {
        await deps.onSuccess?.(step, result);
      } catch {
        // Without a recorded owner, a later ref will be refused: the failure stays closed.
      }
      return reply(200, { result });
    } catch (error) {
      return reply(200, { error: messageOf(error) });
    }
  }

  async function handleHealth(): Promise<Reply> {
    const helperHandle = deps.getHelper();
    const op = 'health';
    if (!helperHandle) return { status: 200, body: { ok: false, paused: true }, op };
    let permissions: unknown;
    try {
      permissions = await helperHandle.helper.request({ op: 'permissions' });
    } catch (error) {
      permissions = { error: messageOf(error) };
    }
    const { sha256: helperSha256, nodRef, agentDesktopVersion } = helperHandle.meta;
    return { status: 200, body: { ok: true, helperSha256, nodRef, agentDesktopVersion, paused: false, permissions }, op };
  }

  async function handleSelfTest(request: Request): Promise<Reply> {
    const op = 'self-test';
    let dirField: unknown;
    try {
      dirField = (JSON.parse(await request.text()) as { dir?: unknown })?.dir;
    } catch {
      return { status: 400, body: bad('the body is not valid JSON'), op };
    }
    const dir = await confinedStagingDir(deps.stagingRoot, dirField);
    if (!dir) return { status: 400, body: bad('dir must be an existing <stagingRoot>/<sha256> folder'), op };
    if (selfTestRunning) return { status: 409, body: { error: 'BUSY: another self-test is running.' }, op };
    selfTestRunning = true;
    try {
      // Static check first: a helper that falls outside the contract is never imported.
      let source: string;
      try {
        source = await readFile(join(dir, 'computer-helper.mjs'), 'utf8');
      } catch (error) {
        return { status: 200, body: { ok: false, missing: [], error: `HELPER_UNREADABLE: ${messageOf(error)}` }, op };
      }
      const missing = contractGaps(inspectHelperSource(source));
      if (missing.length > 0) return { status: 200, body: { ok: false, missing }, op };
      let permissionDenied = false;
      try {
        const loaded = await deps.loadStaged(dir);
        await loaded.helper.request({ op: 'permissions' });
        try {
          await loaded.helper.request({ op: 'apps' });
        } catch (error) {
          // PERM_DENIED means the helper loaded and ran, only the macOS permission is missing: the helper is fit.
          if (!messageOf(error).startsWith('PERM_DENIED:')) throw error;
          permissionDenied = true;
        }
      } catch (error) {
        return { status: 200, body: { ok: false, missing: [], error: messageOf(error) }, op };
      }
      return { status: 200, body: permissionDenied ? { ok: true, missing: [], permission: 'denied' } : { ok: true, missing: [] }, op };
    } finally {
      selfTestRunning = false;
    }
  }

  async function route(request: Request, server: Bun.Server<undefined>): Promise<Reply> {
    const { pathname } = new URL(request.url);
    if (!isAuthorized(request)) {
      return { status: 401, body: { error: 'UNAUTHORIZED: missing or wrong token.' }, op: 'auth' };
    }
    if (!admin && pathname === '/v1/request' && request.method === 'POST') {
      server.timeout(request, REQUEST_TIMEOUT_SECONDS);
      return handleRequest(request);
    }
    if (pathname === '/v1/health' && request.method === 'GET') {
      server.timeout(request, HEALTH_TIMEOUT_SECONDS);
      return handleHealth();
    }
    if (admin && pathname === '/v1/self-test' && request.method === 'POST') {
      server.timeout(request, REQUEST_TIMEOUT_SECONDS);
      return handleSelfTest(request);
    }
    const known = pathname === '/v1/health' || pathname === (admin ? '/v1/self-test' : '/v1/request');
    return {
      status: known ? 405 : 404,
      body: { error: known ? 'METHOD_NOT_ALLOWED: wrong method for this route.' : 'NOT_FOUND: unknown route.' },
      op: 'route',
    };
  }

  return Bun.serve({
    hostname: '127.0.0.1',
    port: options.port,
    maxRequestBodySize: MAX_BODY_BYTES,
    async fetch(request, server) {
      const started = performance.now();
      let reply: Reply;
      try {
        reply = await route(request, server);
      } catch (error) {
        // Detail never sent back: an unexpected error may quote window content.
        console.error(`bridge request failed: ${messageOf(error)}`);
        reply = { status: 500, body: { error: 'INTERNAL: the Mac bridge failed on this request.' }, op: 'internal' };
      }
      try {
        deps.log({
          ts: new Date().toISOString(),
          op: reply.op,
          bundle: reply.bundle,
          outcome: outcomeOf(reply.body),
          ms: Math.round(performance.now() - started),
        });
      } catch {
        // A broken log must not make the request fail.
      }
      return Response.json(reply.body, { status: reply.status });
    },
  });
}
