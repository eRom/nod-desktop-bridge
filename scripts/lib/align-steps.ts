import { createHash } from 'node:crypto';
import type { HelperMeta } from '../../bridge/src/helper-loader';
import { agentDesktopPin } from './agent-desktop-pin';

/** A Nod reference: a release tag or a full commit sha (never a branch name). */
export const NOD_REF = /^(nod-v\d+\.\d+\.\d+|[0-9a-f]{40})$/;

/** Exit codes of the align command, shared with the rest of the tool (64 is reserved for usage errors). */
export const ALIGN_EXIT = {
  OK: 0,
  PREFLIGHT: 2,
  HELPER_DRIFT: 4,
  SWAP_FAILED: 6,
} as const;

/** What the Mac side offers to the alignment: the local service, the helper areas, launchd. */
export type MacDeps = {
  health(): Promise<{ reachable: boolean; ok: boolean; body?: Record<string, unknown> }>;
  /** Polls the health endpoint once per second until it answers (a paused service counts) or the timeout passes. */
  waitReachable(timeoutMs: number): Promise<boolean>;
  /** File of the official Nod repository at a tag or commit, read from a GitHub clone made on this Mac. */
  readUpstreamFile(ref: string, path: string): Promise<string>;
  stageHelper(source: string, meta: HelperMeta): Promise<string>;
  selfTest(dir: string): Promise<{ ok: boolean; missing: string[] }>;
  installAgentDesktop(version: string): Promise<{ changed: boolean }>;
  activate(dir: string): Promise<void>;
  restart(options?: { allowPaused?: boolean }): Promise<void>;
};

export type AlignResult = { code: number; nodRef: string; helperSha256?: string };

const HELPER_PATH = 'desktop/main/computer-helper.mjs';
const PACKAGE_PATH = 'desktop/package.json';
/** Time given to the service to answer before the alignment gives up (launchd may relaunch it after its throttle interval). */
const SERVICE_WAIT_MS = 30_000;

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Aligns the Mac helper with a Nod tag or commit: reads the helper and the agent-desktop pin from the official
 * repository, stages and self-tests the helper through the service, then (unless `check`) installs agent-desktop,
 * activates the helper and restarts the service. No I/O here, everything goes through `deps`.
 * Returns the exit code; every early exit logs one line saying why.
 */
export async function runAlign(ref: string, deps: MacDeps, opts: { check?: boolean; log?: (message: string) => void } = {}): Promise<AlignResult> {
  const log = opts.log ?? (() => {});

  if (!NOD_REF.test(ref)) {
    log(`unexpected reference "${ref}" (expected a tag nod-vX.Y.Z or a full 40-character commit sha), nothing was done`);
    return { code: ALIGN_EXIT.PREFLIGHT, nodRef: ref };
  }

  try {
    log('waiting for the bridge service');
    if (!(await deps.waitReachable(SERVICE_WAIT_MS))) {
      log(`the bridge service did not answer within ${SERVICE_WAIT_MS / 1000} s: nothing was done (install the bridge first)`);
      return { code: ALIGN_EXIT.PREFLIGHT, nodRef: ref };
    }
  } catch (error) {
    log(`preflight failed: ${describeError(error)}`);
    return { code: ALIGN_EXIT.PREFLIGHT, nodRef: ref };
  }

  let stagedDir: string;
  let helperSha256: string;
  let agentDesktopVersion: string;
  try {
    log(`staging the helper of ${ref}, read from the official GitHub repository`);
    const helperSource = await deps.readUpstreamFile(ref, HELPER_PATH);
    const packageSource = await deps.readUpstreamFile(ref, PACKAGE_PATH);
    agentDesktopVersion = agentDesktopPin(packageSource);
    helperSha256 = createHash('sha256').update(helperSource).digest('hex');
    stagedDir = await deps.stageHelper(helperSource, { nodRef: ref, sha256: helperSha256, agentDesktopVersion });
    log(`self-testing the staged helper ${helperSha256}`);
    const selfTest = await deps.selfTest(stagedDir);
    if (!selfTest.ok || selfTest.missing.length > 0) {
      log(`the helper of ${ref} needs what the service does not provide (missing: ${selfTest.missing.join(', ') || 'unspecified'}): the active helper is untouched`);
      return { code: ALIGN_EXIT.HELPER_DRIFT, nodRef: ref };
    }
  } catch (error) {
    log(`helper staging or self-test failed: ${describeError(error)}: the active helper is untouched`);
    return { code: ALIGN_EXIT.HELPER_DRIFT, nodRef: ref };
  }

  if (opts.check) {
    log(`check passed: the helper of ${ref} (${helperSha256}) runs on this service, nothing was activated`);
    return { code: ALIGN_EXIT.OK, nodRef: ref, helperSha256 };
  }

  try {
    log(`installing agent-desktop ${agentDesktopVersion}, activating the helper, restarting the service`);
    const installed = await deps.installAgentDesktop(agentDesktopVersion);
    log(installed.changed ? `agent-desktop ${agentDesktopVersion} installed and re-signed` : `agent-desktop ${agentDesktopVersion} already in place`);
    await deps.activate(stagedDir);
    await deps.restart();
  } catch (error) {
    log(`swap failed: ${describeError(error)}. Fix the Mac side by hand (activate the helper in ${stagedDir}, restart the service), then run align again`);
    return { code: ALIGN_EXIT.SWAP_FAILED, nodRef: ref, helperSha256 };
  }
  log(`aligned on ${ref}`);
  return { code: ALIGN_EXIT.OK, nodRef: ref, helperSha256 };
}
