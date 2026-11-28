import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { appPath, LABEL, LOCAL_PORT, logPath, SERVE_PORT, supportDir } from '../bridge/src/config';
import { KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE, readToken } from '../bridge/src/token';
import { agentDesktopPin } from './lib/agent-desktop-pin';
import { ALIGN_EXIT, type AlignResult, NOD_REF, runAlign } from './lib/align-steps';
import { buildBundle } from './lib/bundle';
import { codedError, run, type RunResult } from './lib/exec';
import { createMacDeps } from './lib/mac';
import { ensureSigningIdentity } from './lib/signing';

const REPO_ROOT = resolve(import.meta.dir, '..');
const PLIST_TEMPLATE = join(REPO_ROOT, 'launchd', `${LABEL}.plist`);
const PLIST_TARGET = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const SERVE_TARGET = `http://127.0.0.1:${LOCAL_PORT}`;
/** Time given to each tailscale command before the install gives up on it. */
const TAILSCALE_TIMEOUT_MS = 30_000;

export const USAGE = `Usage: bun scripts/install.ts <nod-ref> [--dry-run]
       bun scripts/install.ts --bridge-only [--dry-run]

Installs the bridge on this Mac (first installation or resume: it can be run again safely),
aligns its helper with a Nod tag or commit, then publishes it on your tailnet.

  <nod-ref>      Nod release tag (nod-vX.Y.Z) or full 40-character commit sha
  --bridge-only  redeploys the Mac service only (certificate, token, bundle, directories, LaunchAgent, health),
                 without aligning the helper or touching tailscale serve
  --dry-run      prints the plan without executing anything
  --help         prints this message`;

/** Exit code of a refused reference or an unsupported Mac, same value as the alignment preflight. */
const EXIT_PREFLIGHT = ALIGN_EXIT.PREFLIGHT;

/**
 * What stops a full install before any step: a reference that is neither a Nod tag nor a full commit sha, or a Mac
 * that is not Apple silicon (the agent-desktop binaries are arm64 only). Null when nothing stops it.
 */
export function preflightProblem(ref: string, arch: string = process.arch): string | null {
  if (!NOD_REF.test(ref)) return `unexpected reference "${ref}" (expected a tag nod-vX.Y.Z or a full 40-character commit sha), nothing was done`;
  if (arch !== 'arm64') return `UNSUPPORTED_ARCH: this Mac reports ${arch}, but the bridge needs an Apple silicon Mac (arm64), nothing was done`;
  return null;
}

/** The steps, in order; --dry-run prints them as they are. */
export const PLAN = [
  'signing certificate nod-desktop-bridge-cert (create and trust it when missing)',
  `token in the macOS keychain (service ${KEYCHAIN_SERVICE}, account ${KEYCHAIN_ACCOUNT}), created through security -i when missing`,
  'build the signed NodDesktopBridge.app and copy it to ~/Applications when it differs',
  'data directories in 0700 (support dir, bin, helper/staging, computer-use, tmp, logs)',
  'agent-desktop, at the version pinned by the Nod reference on GitHub',
  `LaunchAgent ${LABEL} (plist rendered for this home in ~/Library/LaunchAgents, launchctl bootstrap of that label only)`,
  'align the helper on the Nod reference: read it from GitHub, stage and self-test it, activate it, restart the service',
  `tailscale serve --bg --https=${SERVE_PORT} ${SERVE_TARGET} (needs a connected Tailscale with HTTPS enabled)`,
  'print the bridge URL and the steps left to do on the server and in Settings (the token is never printed)',
] as const;

/** Plan of --bridge-only: the Mac service alone, never the alignment nor tailscale serve. */
export const BRIDGE_ONLY_PLAN = [
  'signing certificate nod-desktop-bridge-cert (checked, created only when missing)',
  `token in the macOS keychain (service ${KEYCHAIN_SERVICE}, account ${KEYCHAIN_ACCOUNT}), checked, created through security -i when missing`,
  'build the signed NodDesktopBridge.app and copy it to ~/Applications when it differs',
  'data directories in 0700 (support dir, bin, helper/staging, computer-use, tmp, logs)',
  `LaunchAgent ${LABEL} (plist ensured, service restarted when the bundle was replaced)`,
  'wait for a healthy /v1/health on the local service',
] as const;

const say = (message: string) => console.log(message);

/** Directory in mode 0700, created when missing (the mode is set again on an existing directory). */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/**
 * Keychain token: reused when it exists, created otherwise. The commands go through the stdin of security -i, the
 * token never appears in an argv. A token that exists but is malformed stops everything: it is not silently overwritten.
 */
export async function ensureKeychainToken(deps: { readToken?: () => string; run?: typeof run } = {}): Promise<'existing' | 'created'> {
  const read = deps.readToken ?? readToken;
  const exec = deps.run ?? run;
  try {
    read();
    return 'existing';
  } catch (error) {
    // Code 44: item not found. Any other failure (locked keychain, access denied) must never trigger a -U that would overwrite the token.
    if (!(error as Error).message.startsWith('TOKEN_UNAVAILABLE: security exited with 44')) throw error;
  }
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const result = await exec(['security', '-i'], { stdin: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -w ${token}\n` });
  if (result.exitCode !== 0) throw codedError('KEYCHAIN_WRITE_FAILED', `security -i exited with ${result.exitCode}`);
  read();
  return 'created';
}

/**
 * Digest of the whole bundle: relative path, type and content of every entry of Contents/ (executable, Helpers,
 * Info.plist, _CodeSignature). A changed helper or plist changes the digest even when the main executable is identical.
 */
export function bundleDigest(appDir: string): string {
  const hash = createHash('sha256');
  const walk = (relative: string): void => {
    for (const name of readdirSync(join(appDir, relative)).sort()) {
      const entry = join(relative, name);
      const stat = lstatSync(join(appDir, entry));
      if (stat.isDirectory()) {
        hash.update(`d ${entry}\0`);
        walk(entry);
      } else if (stat.isSymbolicLink()) {
        hash.update(`l ${entry} ${readlinkSync(join(appDir, entry))}\0`);
      } else {
        hash.update(`f ${entry} ${stat.mode & 0o111 ? 'x' : '-'}\0`);
        hash.update(readFileSync(join(appDir, entry)));
        hash.update('\0');
      }
    }
  };
  walk('Contents');
  return hash.digest('hex');
}

/** The service data directories, in 0700. */
function ensureDataDirs(): void {
  const data = supportDir();
  for (const dir of [data, join(data, 'bin'), join(data, 'helper'), join(data, 'helper', 'staging'), join(data, 'computer-use'), join(data, 'tmp'), dirname(logPath())]) ensurePrivateDir(dir);
}

/** Copies the built bundle to ~/Applications when it differs (digest of the whole bundle); the old one goes to the trash. */
async function installBundle(): Promise<'installed' | 'unchanged'> {
  const built = await buildBundle(join(REPO_ROOT, 'dist'));
  const target = appPath();
  if (existsSync(join(target, 'Contents')) && bundleDigest(built) === bundleDigest(target)) return 'unchanged';
  mkdirSync(dirname(target), { recursive: true });
  const incoming = `${target}.incoming`;
  const copied = await run(['ditto', built, incoming]);
  if (copied.exitCode !== 0) throw codedError('BUNDLE_COPY_FAILED', copied.stderr.trim());
  if (existsSync(target)) {
    const trashed = await run(['trash', target]);
    if (trashed.exitCode !== 0) throw codedError('TRASH_FAILED', `${target}: ${trashed.stderr.trim()}`);
  }
  renameSync(incoming, target);
  return 'installed';
}

/** Fills the __HOME__ placeholders of the LaunchAgent template with the home directory, escaped for XML. */
export function renderPlist(template: string, home: string): string {
  const escaped = home.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return template.replaceAll('__HOME__', escaped);
}

export type LaunchAgentDeps = {
  run?: typeof run;
  plistTemplate?: string;
  plistTarget?: string;
  home?: string;
  uid?: number;
  /** Restart of a service that is already loaded (kickstart -k, then wait for its answer). */
  restart?: () => Promise<void>;
};

/**
 * Writes the plist (service) and loads it; only this label is touched. A loaded service whose plist did not change
 * still runs from the old bundle when `bundleInstalled` is true: it is then restarted, otherwise the alignment
 * of the next step would talk to the old process.
 */
export async function installLaunchAgent(bundleInstalled: boolean, deps: LaunchAgentDeps = {}): Promise<string> {
  const exec = deps.run ?? run;
  const template = deps.plistTemplate ?? PLIST_TEMPLATE;
  const target = deps.plistTarget ?? PLIST_TARGET;
  const uid = deps.uid ?? process.getuid!();
  const wanted = renderPlist(readFileSync(template, 'utf8'), deps.home ?? homedir());
  const changed = !existsSync(target) || readFileSync(target, 'utf8') !== wanted;
  if (changed) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, wanted);
  }

  const loaded = (await exec(['launchctl', 'print', `gui/${uid}/${LABEL}`])).exitCode === 0;
  if (loaded && !changed) {
    if (!bundleInstalled) return 'already loaded';
    await (deps.restart ?? (() => createMacDeps().restart({ allowPaused: true })))();
    return 'already loaded, restarted on the new bundle';
  }
  if (loaded) {
    const out = await exec(['launchctl', 'bootout', `gui/${uid}/${LABEL}`]);
    if (out.exitCode !== 0) throw codedError('LAUNCHCTL_FAILED', `bootout: ${out.stderr.trim()}`);
  }
  const boot = await exec(['launchctl', 'bootstrap', `gui/${uid}`, target]);
  if (boot.exitCode !== 0) throw codedError('LAUNCHCTL_FAILED', `bootstrap: ${boot.stderr.trim()}`);
  return loaded ? 'reloaded' : 'loaded';
}

type TailscaleStatus = { BackendState?: string; Self?: { DNSName?: string }; CertDomains?: string[] };

function parseTailscaleStatus(statusJson: string): TailscaleStatus {
  try {
    return JSON.parse(statusJson) as TailscaleStatus;
  } catch {
    throw codedError('TAILSCALE_NOT_CONNECTED', 'tailscale status --json did not return JSON: is the Tailscale daemon running?');
  }
}

function requireRunning(status: TailscaleStatus): void {
  if (status.BackendState !== 'Running') throw codedError('TAILSCALE_NOT_CONNECTED', `the Tailscale backend state is ${status.BackendState ?? 'unknown'}, not Running`);
}

/** Public URL of the bridge on the tailnet: the DNS name of this machine (without its trailing dot) and the published port. */
export function bridgeUrlFrom(statusJson: string, port: number): string {
  const status = parseTailscaleStatus(statusJson);
  requireRunning(status);
  const dnsName = status.Self?.DNSName?.replace(/\.$/, '');
  if (!dnsName) throw codedError('TAILSCALE_NOT_CONNECTED', 'tailscale does not report a DNS name for this machine (enable MagicDNS)');
  return `https://${dnsName}:${port}`;
}

export type TailscaleDeps = { run?: typeof run; timeoutMs?: number };

/** Runs one tailscale command, limited in time: a command that never answers is TAILSCALE_SERVE_FAILED. */
async function tailscale(args: string[], deps: TailscaleDeps): Promise<RunResult> {
  const exec = deps.run ?? run;
  const limit = deps.timeoutMs ?? TAILSCALE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(codedError('TAILSCALE_SERVE_FAILED', `tailscale ${args.join(' ')} did not answer within ${limit / 1000} s`)), limit);
  });
  try {
    return await Promise.race([exec(['tailscale', ...args]), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** The raw output of tailscale status --json; an absent command is TAILSCALE_MISSING, an unreachable daemon TAILSCALE_NOT_CONNECTED. */
async function readTailscaleStatus(deps: TailscaleDeps): Promise<string> {
  let result: RunResult;
  try {
    result = await tailscale(['status', '--json'], deps);
  } catch (error) {
    if ((error as { code?: string }).code === 'TAILSCALE_SERVE_FAILED') throw error;
    throw codedError('TAILSCALE_MISSING', 'the tailscale command line tool is not available: install Tailscale and make sure `tailscale` is on the PATH');
  }
  if (result.exitCode !== 0) throw codedError('TAILSCALE_NOT_CONNECTED', `tailscale status exited with ${result.exitCode}: is the Tailscale daemon running?`);
  return result.stdout;
}

/**
 * Tailnet publication of the local port. Checks first that Tailscale runs and has HTTPS certificates; skips when the
 * port is already published to the same target, refuses when it serves something else.
 */
export async function ensureTailscaleServe(deps: TailscaleDeps = {}): Promise<string> {
  const status = parseTailscaleStatus(await readTailscaleStatus(deps));
  requireRunning(status);
  if (!status.CertDomains || status.CertDomains.length === 0) {
    throw codedError('TAILSCALE_HTTPS_DISABLED', 'this tailnet has no HTTPS certificate domain: enable MagicDNS and HTTPS certificates in the Tailscale admin console');
  }
  const current = (await tailscale(['serve', 'status'], deps)).stdout;
  if (current.includes(`:${SERVE_PORT}`)) {
    if (current.includes(SERVE_TARGET)) return 'already published';
    throw codedError('SERVE_PORT_TAKEN', `https port ${SERVE_PORT} already serves something else, check: tailscale serve status`);
  }
  const served = await tailscale(['serve', '--bg', `--https=${SERVE_PORT}`, SERVE_TARGET], deps);
  if (served.exitCode !== 0) throw codedError('TAILSCALE_SERVE_FAILED', served.stderr.trim());
  return 'published';
}

/** The only dependencies of --bridge-only: none reaches the alignment or tailscale. */
export type BridgeOnlyDeps = {
  ensureSigningIdentity: () => Promise<{ status: string; sha1: string }>;
  ensureKeychainToken: () => Promise<'existing' | 'created'>;
  installBundle: () => Promise<'installed' | 'unchanged'>;
  ensureDataDirs: () => void;
  installLaunchAgent: (bundleInstalled: boolean) => Promise<string>;
  health: () => Promise<{ ok: boolean }>;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Time given to the service to answer healthy; 30 s by default. */
  healthWaitMs?: number;
};

/**
 * Redeploys the Mac service alone: same gestures as steps 1 to 4 and 6 of the full install, then waits for a healthy
 * /v1/health. Touches neither the alignment nor tailscale serve.
 */
export async function installBridgeOnly(deps: BridgeOnlyDeps): Promise<number> {
  const total = BRIDGE_ONLY_PLAN.length;
  const log = deps.log ?? say;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const step = (n: number, message: string) => log(`[${n}/${total}] ${message}`);

  const identity = await deps.ensureSigningIdentity();
  step(1, `signing identity ${identity.status} (${identity.sha1})`);
  step(2, `keychain token ${await deps.ensureKeychainToken()}`);
  const bundle = await deps.installBundle();
  step(3, `bundle ${bundle}`);
  deps.ensureDataDirs();
  step(4, 'data directories in place (0700)');
  step(5, `launch agent: ${await deps.installLaunchAgent(bundle === 'installed')}`);

  const waitMs = deps.healthWaitMs ?? 30_000;
  const deadline = Date.now() + waitMs;
  while (!(await deps.health()).ok) {
    if (Date.now() >= deadline) throw codedError('BRIDGE_UNHEALTHY', `the service did not answer healthy within ${waitMs / 1000} s (a paused service has no active helper: run bun scripts/align.ts <nod-ref>)`);
    await sleep(1000);
  }
  step(6, 'service healthy on /v1/health');
  return 0;
}

/** Real dependencies of --bridge-only. */
function createBridgeOnlyDeps(): BridgeOnlyDeps {
  const mac = createMacDeps();
  return {
    ensureSigningIdentity: () => ensureSigningIdentity(),
    ensureKeychainToken: () => ensureKeychainToken(),
    installBundle,
    ensureDataDirs,
    installLaunchAgent: (bundleInstalled) => installLaunchAgent(bundleInstalled, { restart: () => mac.restart({ allowPaused: true }) }),
    health: () => mac.health(),
  };
}

export type InstallDeps = {
  /** Architecture of this Mac, process.arch by default; injected by the tests. */
  arch?: string;
  ensureSigningIdentity(): Promise<{ status: string; sha1: string }>;
  ensureKeychainToken(): Promise<'existing' | 'created'>;
  installBundle(): Promise<'installed' | 'unchanged'>;
  ensureDataDirs(): void;
  /** Installs the agent-desktop version pinned by the Nod reference (read from the official GitHub repository). */
  installAgentDesktop(ref: string): Promise<{ version: string; changed: boolean }>;
  installLaunchAgent(bundleInstalled: boolean): Promise<string>;
  align(ref: string): Promise<AlignResult>;
  ensureTailscaleServe(): Promise<string>;
  bridgeUrl(): Promise<string>;
  log?: (message: string) => void;
};

/**
 * Full installation on this Mac, in this order: certificate, token, bundle, directories, agent-desktop, LaunchAgent,
 * alignment, tailscale serve. A run that stopped (Tailscale not connected) is resumed by running the same command again:
 * each step only changes what differs, except the bundle, which is rebuilt and the service restarted on every run (the
 * code signature carries a signing time). Returns 0; 2 for an invalid reference or an unsupported architecture; the exit
 * code of the alignment when it fails (2, 4 or 6); or 1 when Tailscale fails.
 */
export async function install(ref: string, deps: InstallDeps): Promise<number> {
  const total = PLAN.length;
  const log = deps.log ?? say;
  const step = (n: number, message: string) => log(`[${n}/${total}] ${message}`);

  const problem = preflightProblem(ref, deps.arch);
  if (problem) {
    log(problem);
    return EXIT_PREFLIGHT;
  }

  const identity = await deps.ensureSigningIdentity();
  step(1, `signing identity ${identity.status} (${identity.sha1})`);
  step(2, `keychain token ${await deps.ensureKeychainToken()}`);
  const bundle = await deps.installBundle();
  step(3, `bundle ${bundle}`);
  deps.ensureDataDirs();
  step(4, 'data directories in place (0700)');
  const agent = await deps.installAgentDesktop(ref);
  step(5, `agent-desktop ${agent.version} ${agent.changed ? 'installed and signed' : 'already in place'}`);
  step(6, `launch agent: ${await deps.installLaunchAgent(bundle === 'installed')}`);

  const aligned = await deps.align(ref);
  if (aligned.code !== ALIGN_EXIT.OK) {
    log(`alignment on ${ref} failed with exit code ${aligned.code}: see the lines above, nothing was published`);
    return aligned.code;
  }
  step(7, `helper aligned on ${ref}`);

  let url: string;
  try {
    step(8, `tailscale serve: ${await deps.ensureTailscaleServe()}`);
    url = await deps.bridgeUrl();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.startsWith('TAILSCALE_')) throw error;
    log(message);
    log(`The bridge is installed and aligned, only Tailscale is left. Run \`tailscale up\` (and enable MagicDNS and HTTPS certificates in the Tailscale admin console if asked), then run the same command again: bun scripts/install.ts ${ref}`);
    return 1;
  }
  step(9, 'done on the Mac side');

  log('');
  log(`Bridge URL: ${url}`);
  log('Next steps:');
  log('  1. Copy the token to the clipboard (it is never printed): bun scripts/token.ts --copy');
  log(`  2. In the .env of the Nod server stack, add NOD_DESKTOP_BRIDGE_URL=${url} and NOD_DESKTOP_BRIDGE_TOKEN=<the pasted token>`);
  log('  3. On the server: sh server/nod-desktop-bridge.sh apply <nod-source-dir>, then rebuild Nod the official way');
  log('  4. In Nod, open Settings > Computer use and turn it on, then on this Mac allow Accessibility and Screen Recording for NodDesktopBridge.app');
  log('  5. On the server, once both permissions are granted: sh server/nod-desktop-bridge.sh check <nod-source-dir>');
  return 0;
}

/** Real dependencies of the full installation. */
function createInstallDeps(): InstallDeps {
  const mac = createMacDeps();
  return {
    ensureSigningIdentity: () => ensureSigningIdentity(),
    ensureKeychainToken: () => ensureKeychainToken(),
    installBundle,
    ensureDataDirs,
    // The pinned version comes from the official Nod repository at the reference, never from the server: a compromised server must not choose what runs on this Mac.
    installAgentDesktop: async (ref) => {
      const version = agentDesktopPin(await mac.readUpstreamFile(ref, 'desktop/package.json'));
      const installed = await mac.installAgentDesktop(version);
      return { version, changed: installed.changed };
    },
    installLaunchAgent: (bundleInstalled) => installLaunchAgent(bundleInstalled, { restart: () => mac.restart({ allowPaused: true }) }),
    align: (ref) => runAlign(ref, mac, { log: (message) => say(`  [align] ${message}`) }),
    ensureTailscaleServe: () => ensureTailscaleServe(),
    bridgeUrl: async () => bridgeUrlFrom(await readTailscaleStatus({}), SERVE_PORT),
  };
}

type InstallArgs = { mode: 'full'; ref: string; dryRun: boolean } | { mode: 'bridge-only'; dryRun: boolean } | { mode: 'help' };

/** Parses the command line; throws an Error carrying the usage problem on a wrong argument. */
export function parseInstallArgs(argv: string[]): InstallArgs {
  let bridgeOnly = false;
  let dryRun = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') return { mode: 'help' };
    if (arg === '--bridge-only') bridgeOnly = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else positional.push(arg);
  }
  if (bridgeOnly) {
    if (positional.length > 0) throw new Error('--bridge-only does not take a <nod-ref>');
    return { mode: 'bridge-only', dryRun };
  }
  if (positional.length !== 1) throw new Error(positional.length === 0 ? 'missing <nod-ref>' : 'expected exactly one <nod-ref>');
  return { mode: 'full', ref: positional[0]!, dryRun };
}

if (import.meta.main) {
  let parsed: InstallArgs;
  try {
    parsed = parseInstallArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(64);
  }
  if (parsed.mode === 'help') {
    say(USAGE);
  } else if (parsed.dryRun && parsed.mode === 'full' && preflightProblem(parsed.ref)) {
    console.error(preflightProblem(parsed.ref));
    process.exit(EXIT_PREFLIGHT);
  } else if (parsed.dryRun) {
    const plan = parsed.mode === 'full' ? PLAN : BRIDGE_ONLY_PLAN;
    say(parsed.mode === 'full' ? `plan for ${parsed.ref} (nothing is executed):` : 'bridge-only plan (nothing is executed, the alignment and tailscale are never touched):');
    plan.forEach((line, index) => say(`  ${index + 1}. ${line}`));
  } else {
    try {
      process.exit(parsed.mode === 'full' ? await install(parsed.ref, createInstallDeps()) : await installBridgeOnly(createBridgeOnlyDeps()));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  }
}
