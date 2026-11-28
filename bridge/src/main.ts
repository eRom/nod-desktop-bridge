import { appendFileSync, chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import pkg from '../../package.json';
import { createClipboard } from './clipboard';
import { ADMIN_PORT, LOCAL_PORT, LOCAL_BLOCKLIST_PATH, logPath, probeLogPath, supportDir } from './config';
import { checkRequest } from './guard';
import { createGuardContext, realLocalBlocklistFs } from './guard-context';
import { loadHelper, type LoadedHelper } from './helper-loader';
import { idleSeconds } from './idle';
import { createPresence } from './presence';
import { buildProbeLine, readClipboardTypesFromDisk, runWithTimeout } from './probe';
import { appendRequestLog, type RequestLogEntry } from './request-log';
import { createBridgeServer } from './server';
import { readToken } from './token';

const PROBE_INTERVAL_MS = 30_000;

const args = process.argv.slice(2);

/** Writes a probe line to probe.jsonl and to standard output (the launchd log keeps a copy). */
function emitProbeLine(line: object): void {
  const text = JSON.stringify(line);
  mkdirSync(dirname(probeLogPath()), { recursive: true, mode: 0o700 });
  appendFileSync(probeLogPath(), text + '\n');
  console.log(text);
}

async function runProbe(once: boolean): Promise<void> {
  // The tmp folder follows the data folder rule: 0700, created if missing.
  const tmpRoot = join(supportDir(), 'tmp');
  mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
  chmodSync(tmpRoot, 0o700);
  const clipboard = createClipboard({ toolPath: join(dirname(process.execPath), '..', 'Helpers', 'nod-pasteboard'), tmpRoot });

  const probeOnce = async () =>
    emitProbeLine(
      await buildProbeLine({
        binDir: join(supportDir(), 'bin'),
        version: pkg.version,
        pid: process.pid,
        execPath: process.execPath,
        now: () => new Date(),
        fileExists: existsSync,
        run: runWithTimeout,
        idleSeconds,
        clipboard,
        readClipboardTypes: readClipboardTypesFromDisk,
      }),
    );

  if (once) {
    await probeOnce();
    return;
  }
  process.on('SIGTERM', () => process.exit(0));
  for (;;) {
    await probeOnce();
    await Bun.sleep(PROBE_INTERVAL_MS);
  }
}

/** 0700 folder, created if missing (the mode is set again even on an existing folder). */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/** HTTP service: keychain token, helper from `helper/active/`, listens on 127.0.0.1:LOCAL_PORT (public) and 127.0.0.1:ADMIN_PORT (self-test, never published). */
async function runService(): Promise<void> {
  const dataDir = supportDir();
  const tmpRoot = join(dataDir, 'tmp');
  const stagingRoot = join(dataDir, 'helper', 'staging');
  for (const dir of [dataDir, tmpRoot, join(dataDir, 'helper'), stagingRoot]) ensurePrivateDir(dir);
  const log = (entry: RequestLogEntry) => appendRequestLog(logPath(), entry);
  const logQuietly = (entry: RequestLogEntry) => {
    try {
      log(entry);
    } catch (error) {
      console.error(`request log failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const token = readToken();
  const clipboard = createClipboard({ toolPath: join(dirname(process.execPath), '..', 'Helpers', 'nod-pasteboard'), tmpRoot });
  // show/hide: one line per call, never the state (it may carry the typed text).
  const presence = createPresence({
    idleSeconds,
    clipboard,
    log: (event) => console.log(JSON.stringify({ ts: new Date().toISOString(), event })),
  });
  const helperDeps = { presence, binDir: join(dataDir, 'bin'), home: dataDir };
  const loadStaged = (dir: string) => loadHelper(dir, helperDeps);

  // A helper that fails to load pauses the service (503 PAUSED) without crashing it: /v1/health says so.
  let active: LoadedHelper | undefined;
  try {
    active = await loadStaged(join(dataDir, 'helper', 'active'));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    logQuietly({ ts: new Date().toISOString(), op: 'helper-load', outcome: typeof code === 'string' ? code : 'HELPER_LOAD_FAILED', ms: 0 });
    console.error(`helper not loaded, service paused: ${error instanceof Error ? error.message : String(error)}`);
  }

  const { ctx, recordRefs } = createGuardContext({ getHelper: () => active, run: runWithTimeout, now: Date.now, localBlocklistPath: LOCAL_BLOCKLIST_PATH, fs: realLocalBlocklistFs, logError: (message) => console.error(message) });
  const bridgeDeps = {
    token,
    stagingRoot,
    getHelper: () => active,
    loadStaged,
    guard: (request: Record<string, unknown>) => checkRequest(request, ctx),
    log,
    onSuccess: recordRefs,
  };
  const server = createBridgeServer(bridgeDeps, { port: LOCAL_PORT });
  const adminServer = createBridgeServer(bridgeDeps, { port: ADMIN_PORT, admin: true });
  process.on('SIGTERM', () => {
    void Promise.all([server.stop(true), adminServer.stop(true)]).then(() => process.exit(0));
  });
  console.log(JSON.stringify({ ts: new Date().toISOString(), event: 'listening', port: server.port, adminPort: adminServer.port, paused: active === undefined }));
}

if (args.includes('--version')) {
  console.log(pkg.version);
  process.exit(0);
}

if (args.includes('--probe')) {
  await runProbe(args.includes('--once'));
  process.exit(0);
}

if (args.includes('--serve')) {
  // No process.exit: the server keeps the event loop alive until SIGTERM.
  await runService();
} else {
  console.error('usage: nod-desktop-bridge --version | --probe [--once] | --serve');
  process.exit(1);
}
