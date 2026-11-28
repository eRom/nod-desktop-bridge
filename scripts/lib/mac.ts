import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_PORT, LABEL, LOCAL_PORT, supportDir } from '../../bridge/src/config';
import type { HelperMeta } from '../../bridge/src/helper-loader';
import { readToken } from '../../bridge/src/token';
import { repoUrl as defaultRepoUrl } from '../upstream';
import { installAgentDesktop } from './agent-desktop';
import { NOD_REF, type MacDeps } from './align-steps';
import { codedError, run } from './exec';

const SHA256 = /^[0-9a-f]{64}$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
/** Time given to the service to answer after a restart (launchd may relaunch it after its throttle interval). */
const RESTART_WAIT_MS = 30_000;

export type MacOverrides = {
  fetch?: typeof fetch;
  readToken?: () => string;
  run?: typeof run;
  supportDir?: string;
  uid?: number;
  /** Pause between two polls of the service, one second by default. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock used to measure the wait for the service, Date.now by default. */
  now?: () => number;
  /** Address of the service, the production port by default. */
  baseUrl?: string;
  /** Address of the second listener, never published (self-test), the admin port by default. */
  adminBaseUrl?: string;
  /** Non-blocking warning (trash failing after the swap), console.warn by default. */
  warn?: (message: string) => void;
  restartWaitMs?: number;
  /** Official Nod repository, cloned or fetched to read a helper. */
  repoUrl?: string;
};

/** Directory in mode 0700, created when missing (the mode is set again on an existing directory). */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/** Real implementation of the Mac side steps: local service, helper staging and active areas, launchd. */
export function createMacDeps(overrides: MacOverrides = {}): MacDeps {
  const doFetch = overrides.fetch ?? fetch;
  const getToken = overrides.readToken ?? readToken;
  const exec = overrides.run ?? run;
  const dataDir = overrides.supportDir ?? supportDir();
  const baseUrl = overrides.baseUrl ?? `http://127.0.0.1:${LOCAL_PORT}`;
  const adminBaseUrl = overrides.adminBaseUrl ?? `http://127.0.0.1:${ADMIN_PORT}`;
  const warn = overrides.warn ?? ((message: string) => console.warn(message));
  const upstreamUrl = overrides.repoUrl ?? defaultRepoUrl;
  /** Clones of the official repository made during this run, one per reference. */
  const upstreamClones = new Map<string, string>();
  const sleep = overrides.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = overrides.now ?? Date.now;
  const restartWaitMs = overrides.restartWaitMs ?? RESTART_WAIT_MS;
  const uid = overrides.uid ?? process.getuid!();

  const call = (path: string, init: { method: string; body?: unknown }, origin = baseUrl) =>
    doFetch(`${origin}${path}`, {
      method: init.method,
      headers: { authorization: `Bearer ${getToken()}`, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(120_000),
    });

  /**
   * Health of the service: an unreachable service is "not healthy", not an exception; an unreadable token is one,
   * and so is a service that answered but refused the request (HEALTH_REJECTED, with the server's own error text).
   */
  async function probe(): Promise<{ reachable: boolean; ok: boolean; body?: Record<string, unknown> }> {
    let response: Response;
    try {
      response = await call('/v1/health', { method: 'GET' });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('TOKEN_')) throw error;
      return { reachable: false, ok: false };
    }
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status !== 200) throw codedError('HEALTH_REJECTED', `HTTP ${response.status}${typeof body.error === 'string' ? ` ${body.error}` : ''}`);
    return { reachable: true, ok: body.ok === true, body };
  }

  /** Polls once per second until `accept` is satisfied by the service state, or until the timeout passes. */
  async function pollUntil(accept: (state: { reachable: boolean; ok: boolean }) => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = now() + timeoutMs;
    for (;;) {
      if (accept(await probe())) return true;
      if (now() >= deadline) return false;
      await sleep(1000);
    }
  }

  /** Clones the official repository at `ref` into a fresh directory of tmp/ and returns it. */
  async function cloneUpstream(ref: string): Promise<string> {
    const tmpRoot = join(dataDir, 'tmp');
    ensurePrivateDir(dataDir);
    ensurePrivateDir(tmpRoot);
    for (const name of readdirSync(tmpRoot).filter((entry) => entry.startsWith('upstream-'))) {
      const trashed = await exec(['trash', join(tmpRoot, name)]);
      if (trashed.exitCode !== 0) warn(`could not trash the old upstream clone ${name}: ${trashed.stderr.trim()}`);
    }
    const clone = join(tmpRoot, `upstream-${ref}-${crypto.randomUUID()}`);
    // A tag is cloned shallow; a commit is fetched by sha (GitHub serves any commit) then checked out.
    const steps = COMMIT_SHA.test(ref)
      ? [
          ['git', 'init', clone],
          ['git', '-C', clone, 'fetch', '--depth', '1', upstreamUrl, ref],
          ['git', '-C', clone, 'checkout', 'FETCH_HEAD'],
        ]
      : [['git', 'clone', '--depth', '1', '--branch', ref, upstreamUrl, clone]];
    for (const step of steps) {
      const result = await exec(step);
      if (result.exitCode !== 0) throw codedError('UPSTREAM_CLONE_FAILED', `${ref}: ${result.stderr.trim()}`);
    }
    return clone;
  }

  return {
    async health() {
      return probe();
    },

    waitReachable: (timeoutMs) => pollUntil((state) => state.reachable, timeoutMs),

    async stageHelper(source, meta: HelperMeta) {
      if (!SHA256.test(meta.sha256)) throw codedError('HELPER_SHA_INVALID', meta.sha256);
      const stagingRoot = join(dataDir, 'helper', 'staging');
      for (const dir of [dataDir, join(dataDir, 'helper'), stagingRoot]) ensurePrivateDir(dir);
      const dir = join(stagingRoot, meta.sha256);
      ensurePrivateDir(dir);
      writeFileSync(join(dir, 'computer-helper.mjs'), source, { mode: 0o600 });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
      return dir;
    },

    /**
     * File of the official repository at a tag or a commit, read in a clone made here on the Mac (one clone per
     * reference and per run). Clones left in tmp/ by a previous run go to the trash first.
     */
    async readUpstreamFile(ref, path) {
      if (!NOD_REF.test(ref)) throw codedError('REF_INVALID', ref);
      if (path === '' || path.startsWith('/') || path.split('/').includes('..')) throw codedError('UPSTREAM_PATH_INVALID', path);
      let clone = upstreamClones.get(ref);
      if (!clone) {
        clone = await cloneUpstream(ref);
        upstreamClones.set(ref, clone);
      }
      return readFileSync(join(clone, path), 'utf8');
    },

    async selfTest(dir) {
      // The self-test only exists on the second listener, never published on the tailnet.
      const response = await call('/v1/self-test', { method: 'POST', body: { dir } }, adminBaseUrl);
      const body = (await response.json()) as { ok?: unknown; missing?: unknown; error?: unknown };
      if (response.status !== 200) throw codedError('SELF_TEST_REJECTED', `HTTP ${response.status} ${typeof body.error === 'string' ? body.error : ''}`.trim());
      // An error without a contract gap (unreadable helper, failed import): raised with its text.
      if (typeof body.error === 'string') throw codedError('SELF_TEST_FAILED', body.error);
      return { ok: body.ok === true, missing: Array.isArray(body.missing) ? body.missing.map(String) : [] };
    },

    async installAgentDesktop(version) {
      if (!EXACT_VERSION.test(version)) throw codedError('AGENT_DESKTOP_VERSION_UNSUPPORTED', `${version} is not an exact x.y.z version`);
      return installAgentDesktop(version, join(dataDir, 'bin'));
    },

    /** active/ becomes a copy of dir: copy aside, old directory set aside, then rename. */
    async activate(dir) {
      const helperDir = join(dataDir, 'helper');
      const active = join(helperDir, 'active');
      const incoming = join(helperDir, `active.incoming-${crypto.randomUUID()}`);
      cpSync(dir, incoming, { recursive: true });
      chmodSync(incoming, 0o700);
      if (existsSync(active)) {
        const previous = join(helperDir, `active.previous-${crypto.randomUUID()}`);
        renameSync(active, previous);
        renameSync(incoming, active);
        // The new helper is already in place: a failing trash leaves an orphan directory, not a failed swap.
        const trashed = await exec(['trash', previous]);
        if (trashed.exitCode !== 0) warn(`TRASH_FAILED: the previous helper directory ${previous} is still there, trash it by hand (${trashed.stderr.trim()})`);
      } else {
        renameSync(incoming, active);
      }
    },

    /**
     * Restarts the service and waits for it to answer healthy. `allowPaused`: an answer from a paused service (no
     * active helper yet) is enough, for an installation that restarts before the first activation.
     */
    async restart(options: { allowPaused?: boolean } = {}) {
      const kicked = await exec(['launchctl', 'kickstart', '-k', `gui/${uid}/${LABEL}`]);
      if (kicked.exitCode !== 0) throw codedError('RESTART_FAILED', `launchctl kickstart: ${kicked.stderr.trim()}`);
      const answered = await pollUntil((state) => (options.allowPaused ? state.reachable : state.ok), restartWaitMs);
      if (!answered) throw codedError('RESTART_UNHEALTHY', `the service did not answer ${options.allowPaused ? '' : 'healthy '}within ${restartWaitMs / 1000} s`);
    },
  };
}
