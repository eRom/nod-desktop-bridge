import { lstatSync, readFileSync } from 'node:fs';
import { LocalBlocklistError, resolveAppTarget, type GuardContext, type RunningApp } from './guard';
import type { LoadedHelper } from './helper-loader';
import type { ProbeRunResult } from './probe';

const APPS_TTL_MS = 1_000;
const LOCAL_BLOCKLIST_TTL_MS = 1_000;
const INSTALLED_TTL_MS = 60_000;
const MAX_INSTALLED_CACHE = 256;
const MDFIND_TIMEOUT_MS = 5_000;
/** Maximum number of snapshots whose owner is kept; the oldest are evicted. */
const MAX_REF_OWNERS = 500;
/** Maximum number of snapshot ids ever assigned, evicted or not: an id seen once is never assigned again. */
const MAX_SEEN_IDS = 20_000;
/** A whole ref_id, never a pattern searched in free text. */
const REF_ID = /^@([a-z0-9]{6,32}):e\d{1,7}$/;
/** Only snapshot (tree) and find (matches) carry refs that Nod keeps; inspect never provides any. */
const REF_OPS = new Set(['snapshot', 'find']);
/** Reverse-DNS form already required by the filter; repeated here so a quote can never slip into the mdfind query. */
const SAFE_BUNDLE = /^[A-Za-z0-9.-]+$/;

/** A valid line: a bundle id, or an app name without a line break, NUL or hash. */
const BUNDLE_LINE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
/** An app name: never a `/` (a path would match nothing and block nothing, silently). */
const NAME_LINE = /^[^\0\r\n#/]{1,200}$/;

/** What the trust check reads from a path, without following symbolic links (lstat). */
export type LocalBlocklistStat = { uid: number; mode: number; isFile: boolean; isDirectory: boolean; isSymbolicLink: boolean };

/** Disk access for the local file, injectable so tests can simulate a root owner. */
export type LocalBlocklistFs = {
  /** `undefined` = the path does not exist (ENOENT); any other error is thrown. */
  lstat(path: string): LocalBlocklistStat | undefined;
  readFile(path: string): string;
};

export const realLocalBlocklistFs: LocalBlocklistFs = {
  lstat(path) {
    try {
      const stat = lstatSync(path);
      return { uid: stat.uid, mode: stat.mode, isFile: stat.isFile(), isDirectory: stat.isDirectory(), isSymbolicLink: stat.isSymbolicLink() };
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return undefined;
      throw error;
    }
  },
  readFile: (path) => readFileSync(path, 'utf8'),
};

export type GuardContextDeps = {
  getHelper(): LoadedHelper | undefined;
  /** Runs a command by argv (never through a shell). */
  run(cmd: string[], opts: { timeoutMs: number }): Promise<ProbeRunResult>;
  now(): number;
  /** Path of the local forbidden-apps file; `null` = no file, no local rule (never omitted: an omission would disable the list). */
  localBlocklistPath: string | null;
  /** Disk of the local file; the real `node:fs` when omitted. Unused when `localBlocklistPath` is `null`. */
  fs?: LocalBlocklistFs;
  /** Receives the detail of a local-list read error, once per distinct error (never the content of the file). */
  logError?(message: string): void;
};

/** Lines of the local file: blanks and comments (#) are ignored, anything else must be a bundle id or an app name. */
function parseLocalBlocklist(path: string, text: string): string[] {
  const entries: string[] = [];
  const lines = text.split('\n');
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (!BUNDLE_LINE.test(line) && !NAME_LINE.test(line)) throw new LocalBlocklistError(path, `invalid line ${index + 1}`);
    entries.push(line);
    // "Name.app" also designates the app "Name" (display name without the extension); the original entry stays (some bundle ids end in .app).
    const bare = line.replace(/\.app$/i, '');
    if (bare !== line && bare !== '') entries.push(bare);
  }
  return entries;
}

/**
 * Reads the local file only if every existing component of the path is trustworthy: owned by root, not a symbolic
 * link, not writable by the group or others (an ordinary user then cannot change anything in it). A missing
 * component is not an error: an ordinary user cannot create it, so there is no personal rule.
 */
function readTrustedBlocklist(path: string, fs: LocalBlocklistFs): string[] {
  const parts = path.split('/').filter((part) => part !== '');
  let current = '';
  for (const [index, part] of parts.entries()) {
    current += `/${part}`;
    const stat = fs.lstat(current);
    if (!stat) return [];
    if (stat.isSymbolicLink) throw new LocalBlocklistError(path, `${current}: symlink`);
    if (stat.uid !== 0) throw new LocalBlocklistError(path, `${current}: not owned by root`);
    if ((stat.mode & 0o022) !== 0) throw new LocalBlocklistError(path, `${current}: group or other writable`);
    const isLast = index === parts.length - 1;
    if (isLast ? !stat.isFile : !stat.isDirectory) throw new LocalBlocklistError(path, `${current}: not a ${isLast ? 'regular file' : 'directory'}`);
  }
  return parseLocalBlocklist(path, fs.readFile(path));
}

/** Items of `{ op: 'apps' }`: `pid`, `name` and the bundle (`bundle`, or the raw `bundle_id` of agent-desktop). */
function parseApps(result: Record<string, unknown>): RunningApp[] {
  const items = Array.isArray(result.apps) ? (result.apps as unknown[]) : [];
  const apps: RunningApp[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const entry = item as Record<string, unknown>;
    const bundle = typeof entry.bundle_id === 'string' && entry.bundle_id !== '' ? entry.bundle_id : entry.bundle;
    if (typeof entry.pid !== 'number' || typeof entry.name !== 'string' || typeof bundle !== 'string') continue;
    apps.push({ pid: entry.pid, name: entry.name, bundle });
  }
  return apps;
}

/**
 * Snapshot ids carried by the `ref_id` property of the nodes: `tree` for snapshot, `matches` for find, children
 * included. Text shown in the window (name, value, description...) is never read: the page controls it.
 */
function snapshotIdsOf(op: string, result: Record<string, unknown>): string[] {
  const stack: unknown[] = op === 'snapshot' ? [result.tree] : Array.isArray(result.matches) ? [...result.matches] : [];
  const ids: string[] = [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node !== 'object' || node === null) continue;
    const { ref_id: refId, children } = node as { ref_id?: unknown; children?: unknown };
    const id = typeof refId === 'string' ? REF_ID.exec(refId)?.[1] : undefined;
    if (id) ids.push(id);
    if (Array.isArray(children)) stack.push(...children);
  }
  return ids;
}

/**
 * Filter context: running apps (one-second cache), installed bundle (mdfind, one-minute cache) and the table
 * of ref owners, filled by `recordRefs` after every successful snapshot, find or inspect.
 */
export function createGuardContext(deps: GuardContextDeps) {
  let appsCache: { helper: object; at: number; promise: Promise<RunningApp[]> } | undefined;
  let lastLocalError: string | undefined;
  let localCache: { at: number; promise: Promise<string[]> } | undefined;
  const installedCache = new Map<string, { at: number; installed: boolean; names: string[] }>();
  const refOwners = new Map<string, string[]>();
  const seenIds = new Set<string>();

  function runningApps(): Promise<RunningApp[]> {
    const helper = deps.getHelper()?.helper;
    if (!helper) return Promise.reject(new Error('PAUSED: no helper is loaded'));
    const now = deps.now();
    if (appsCache && appsCache.helper === helper && now - appsCache.at < APPS_TTL_MS) return appsCache.promise;
    const entry = { helper, at: now, promise: helper.request({ op: 'apps' }).then(parseApps) };
    appsCache = entry;
    // A failure is not kept in the cache: the next request retries.
    entry.promise.catch(() => {
      if (appsCache === entry) appsCache = undefined;
    });
    return entry.promise;
  }

  // Missing file = no rule; unreadable, invalid or untrusted = LocalBlocklistError. A failure is not kept in the cache.
  function localBlockedApps(): Promise<string[]> {
    const path = deps.localBlocklistPath;
    if (!path) return Promise.resolve([]);
    const now = deps.now();
    if (localCache && now - localCache.at < LOCAL_BLOCKLIST_TTL_MS) return localCache.promise;
    const promise = new Promise<string[]>((resolve, reject) => {
      try {
        resolve(readTrustedBlocklist(path, deps.fs ?? realLocalBlocklistFs));
      } catch (error) {
        reject(error instanceof LocalBlocklistError ? error : new LocalBlocklistError(path, error instanceof Error ? error.message : String(error)));
      }
    });
    const entry = { at: now, promise };
    localCache = entry;
    promise.then(
      () => {
        lastLocalError = undefined;
      },
      (error: unknown) => {
        if (localCache === entry) localCache = undefined;
        const message = error instanceof Error ? error.message : String(error);
        if (message !== lastLocalError) deps.logError?.(message);
        lastLocalError = message;
      },
    );
    return promise;
  }

  // One mdfind request per bundle id (one-minute cache): installed or not, and the names of the .app found.
  async function lookupBundle(id: string): Promise<{ installed: boolean; names: string[] }> {
    if (!SAFE_BUNDLE.test(id)) return { installed: false, names: [] };
    const now = deps.now();
    const cached = installedCache.get(id);
    if (cached && now - cached.at < INSTALLED_TTL_MS) return cached;
    const result = await deps.run(['/usr/bin/mdfind', `kMDItemCFBundleIdentifier == "${id}"`], { timeoutMs: MDFIND_TIMEOUT_MS });
    if (result.timedOut || result.exitCode !== 0) throw new Error(`MDFIND_FAILED: exit ${result.exitCode}`);
    const paths = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line.endsWith('.app'));
    const names = paths.map((path) => (path.split('/').at(-1) ?? '').replace(/\.app$/, '')).filter((name) => name !== '');
    const entry = { at: now, installed: paths.length > 0, names };
    if (installedCache.size >= MAX_INSTALLED_CACHE) installedCache.delete(installedCache.keys().next().value!);
    installedCache.set(id, entry);
    return entry;
  }

  const isInstalledBundle = async (id: string) => (await lookupBundle(id)).installed;
  const installedAppNames = async (id: string) => (await lookupBundle(id)).names;

  const ctx: GuardContext = {
    runningApps,
    isInstalledBundle,
    installedAppNames,
    localBlockedApps,
    refOwner: (snapshotId) => {
      const owners = refOwners.get(snapshotId);
      return owners ? [...owners] : undefined;
    },
  };

  /**
   * Attaches the snapshot ids read from the `ref_id` properties of a snapshot or find result to the candidate bundles
   * of THIS request (resolved like the filter). First come, only winner, forever: an id already seen is never
   * assigned again, even when evicted from the table (it becomes unknown again, hence refused by the filter). An id the request
   * carried itself (a snapshot limited to a ref coming from elsewhere) is never recorded.
   */
  async function recordRefs(request: Record<string, unknown>, result: Record<string, unknown>): Promise<void> {
    if (typeof request.op !== 'string' || !REF_OPS.has(request.op)) return;
    const target = await resolveAppTarget(request, ctx);
    if ('refusal' in target) return;
    const ids = [...new Set(target.ids)];
    const requestText = JSON.stringify(request);
    for (const snapshotId of snapshotIdsOf(request.op, result)) {
      if (seenIds.has(snapshotId)) continue;
      if (seenIds.size >= MAX_SEEN_IDS) seenIds.delete(seenIds.keys().next().value!);
      seenIds.add(snapshotId);
      if (requestText.includes(`@${snapshotId}:`)) continue;
      if (refOwners.size >= MAX_REF_OWNERS) refOwners.delete(refOwners.keys().next().value!);
      refOwners.set(snapshotId, ids);
    }
  }

  return { ctx, recordRefs };
}
