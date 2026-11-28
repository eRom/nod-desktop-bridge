import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { createClipboard, SavedClipboard } from './clipboard';

export type ProbeRunResult = { exitCode: number; stdout: string; stderr: string; timedOut?: boolean };

export type ProbeDeps = {
  /** Folder of the agent-desktop and agent-desktop-macos-helper binaries. */
  binDir: string;
  version: string;
  pid: number;
  execPath: string;
  now: () => Date;
  fileExists: (path: string) => boolean;
  /** Runs a command (argv, no shell). May throw (spawn impossible); returns timedOut when the deadline is exceeded. */
  run: (cmd: string[], opts: { timeoutMs: number }) => Promise<ProbeRunResult>;
  idleSeconds: () => number;
  clipboard: Pick<ReturnType<typeof createClipboard>, 'save' | 'write' | 'restore'>;
  /** UTI types of each item of a snapshot (read from items.json). Throws when the manifest is unreadable. */
  readClipboardTypes: (dir: string) => string[][];
};

export type ProbeLine = {
  ts: string;
  pid: number;
  execPath: string;
  version: string;
  permissions: unknown;
  idleSeconds: number | { error: string };
  clipboardRoundTrip: string;
  tokenRead: string;
};

const PROBE_TEXT = 'nod probe';
const AGENT_DESKTOP_TIMEOUT_MS = 15_000;
const SECURITY_TIMEOUT_MS = 10_000;
const OUTPUT_LIMIT = 500;
/** Exit code of security when the keychain item does not exist. */
const SECURITY_ITEM_NOT_FOUND = 44;

function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

/** Stable code of an error: code property, else the UPPERCASE prefix of the message, else the fallback. */
function errorCode(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code;
  const match = /^([A-Z][A-Z0-9_]+)(?::|$)/.exec(error instanceof Error ? error.message : '');
  return match ? match[1] : fallback;
}

async function readPermissions(deps: ProbeDeps): Promise<unknown> {
  const tool = join(deps.binDir, 'agent-desktop');
  const helper = join(deps.binDir, 'agent-desktop-macos-helper');
  if (!deps.fileExists(tool) || !deps.fileExists(helper)) return { error: 'AGENT_DESKTOP_MISSING' };
  let result: ProbeRunResult;
  try {
    result = await deps.run([tool, 'permissions'], { timeoutMs: AGENT_DESKTOP_TIMEOUT_MS });
  } catch {
    return { error: 'AGENT_DESKTOP_SPAWN_FAILED' };
  }
  if (result.timedOut) return { error: 'AGENT_DESKTOP_TIMEOUT' };
  if (result.exitCode === 0) {
    try {
      return JSON.parse(result.stdout);
    } catch {
      // Non-JSON output: kept as is, that is exactly what the probe must show.
    }
  }
  return { exitCode: result.exitCode, output: (result.stdout.trim() || result.stderr.trim()).slice(0, OUTPUT_LIMIT) };
}

function readIdle(deps: ProbeDeps): number | { error: string } {
  try {
    return deps.idleSeconds();
  } catch {
    return { error: 'IDLE_FAILED' };
  }
}

function readTypes(deps: ProbeDeps, dir: string): string[][] {
  try {
    return deps.readClipboardTypes(dir);
  } catch {
    throw codedError('CLIPBOARD_TYPES_UNREADABLE');
  }
}

/** Comparable form of the types: item order kept, order of the types inside an item ignored. */
function typeSignature(items: string[][]): string {
  return JSON.stringify(items.map((types) => [...types].sort()));
}

/**
 * Clipboard round trip: save, write, restore, then a second snapshot whose types
 * must equal those of the first. Returns `ok` or an error code; never throws.
 */
async function clipboardRoundTrip(deps: ProbeDeps): Promise<string> {
  const { clipboard } = deps;
  const restoreQuietly = async (saved: SavedClipboard | undefined) => {
    if (saved) await clipboard.restore(saved).catch(() => {});
  };

  let first: SavedClipboard | undefined;
  let typesBefore: string[][];
  try {
    first = await clipboard.save();
    typesBefore = readTypes(deps, first.dir);
    await clipboard.write(PROBE_TEXT);
  } catch (error) {
    await restoreQuietly(first);
    return errorCode(error, 'CLIPBOARD_FAILED');
  }
  try {
    await clipboard.restore(first);
  } catch (error) {
    return errorCode(error, 'CLIPBOARD_FAILED');
  }

  let second: SavedClipboard | undefined;
  let typesAfter: string[][];
  try {
    second = await clipboard.save();
    typesAfter = readTypes(deps, second.dir);
    // Restoring the second snapshot deletes it: the folder does not linger, the content is unchanged.
    await clipboard.restore(second);
  } catch (error) {
    await restoreQuietly(second);
    return errorCode(error, 'CLIPBOARD_FAILED');
  }
  return typeSignature(typesBefore) === typeSignature(typesAfter) ? 'ok' : 'TYPES_MISMATCH';
}

/** Reads the test token: only the exit code matters, standard output is never kept. */
async function readToken(deps: ProbeDeps): Promise<string> {
  let result: ProbeRunResult;
  try {
    result = await deps.run(['/usr/bin/security', 'find-generic-password', '-s', 'nod-desktop-bridge', '-a', 'token', '-w'], { timeoutMs: SECURITY_TIMEOUT_MS });
  } catch {
    return 'SECURITY_SPAWN_FAILED';
  }
  if (result.timedOut) return 'SECURITY_TIMEOUT';
  if (result.exitCode === 0) return 'ok';
  return result.exitCode === SECURITY_ITEM_NOT_FOUND ? 'missing' : `SECURITY_EXIT_${result.exitCode}`;
}

/** Builds the probe line; each field carries an error code rather than failing the whole line. */
export async function buildProbeLine(deps: ProbeDeps): Promise<ProbeLine> {
  // Sequential: the clipboard and the keychain must not step on each other.
  const permissions = await readPermissions(deps);
  const idleSeconds = readIdle(deps);
  const clipboardResult = await clipboardRoundTrip(deps);
  const tokenRead = await readToken(deps);
  return {
    ts: deps.now().toISOString(),
    pid: deps.pid,
    execPath: deps.execPath,
    version: deps.version,
    permissions,
    idleSeconds,
    clipboardRoundTrip: clipboardResult,
    tokenRead,
  };
}

/** Delay between SIGTERM and SIGKILL, then a margin before giving up on reading the pipes. */
const KILL_GRACE_MS = 1_000;
const ABANDON_MARGIN_MS = 500;

/**
 * Runs a command with a deadline. On expiry: SIGTERM, then SIGKILL after a short grace period. If a grandchild
 * keeps the pipes open, the read is abandoned: the caller gets timedOut at the latest
 * timeoutMs + grace + margin, never a hang.
 */
export async function runWithTimeout(cmd: string[], opts: { timeoutMs: number }): Promise<ProbeRunResult> {
  const proc = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
    killTimer = setTimeout(() => proc.kill(9), KILL_GRACE_MS);
  }, opts.timeoutMs);
  let abandonTimer: ReturnType<typeof setTimeout> | undefined;
  const abandoned = new Promise<null>((resolve) => {
    abandonTimer = setTimeout(() => resolve(null), opts.timeoutMs + KILL_GRACE_MS + ABANDON_MARGIN_MS);
  });
  const finished = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
    ([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }),
  );
  try {
    const result = await Promise.race([finished, abandoned]);
    return result ? { ...result, timedOut } : { exitCode: -1, stdout: '', stderr: '', timedOut: true };
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    clearTimeout(abandonTimer);
  }
}

/** Reads the items.json manifest written by nod-pasteboard save. */
export function readClipboardTypesFromDisk(dir: string): string[][] {
  const items = JSON.parse(readFileSync(join(dir, 'items.json'), 'utf8')) as Array<{ types: string[] }>;
  return items.map((item) => item.types);
}
