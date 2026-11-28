import { homedir } from 'node:os';
import { join } from 'node:path';

export const LABEL = 'io.github.erom.nod-desktop-bridge';
export const BUNDLE_ID = LABEL;
export const LOCAL_PORT = 7912;
export const SERVE_PORT = 8456;
/** Admin listener for the alignment self-test: on the loopback interface, never published by tailscale serve. */
export const ADMIN_PORT = 7913;

/** Bridge data folder (0700 permissions set on creation). */
export function supportDir(): string {
  return join(homedir(), 'Library', 'Application Support', 'nod-desktop-bridge');
}

/**
 * Local list of forbidden apps (outside the repository, one app per line), read live by the filter. It lives outside the
 * user's folder and belongs to root: the bridge does not trust a file that its own user (or a stolen token
 * driving an app, through its Save panel) could rewrite.
 */
export const LOCAL_BLOCKLIST_PATH = '/Library/Application Support/nod-desktop-bridge/blocked-apps.txt';

/** Request log, one JSON line per request. */
export function logPath(): string {
  return join(homedir(), 'Library', 'Logs', 'nod-desktop-bridge', 'requests.jsonl');
}

/** Probe S1/S5 log, one JSON line every 30 s. */
export function probeLogPath(): string {
  return join(homedir(), 'Library', 'Logs', 'nod-desktop-bridge', 'probe.jsonl');
}

/** Install location of the bundle. */
export function appPath(): string {
  return join(homedir(), 'Applications', 'NodDesktopBridge.app');
}
