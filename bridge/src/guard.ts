// Defense-in-depth filter of the bridge. The Nod server carries the real policy;
// this filter additionally refuses, on the Mac side, what should never reach the helper.
import {
  appKey,
  blockedApps,
  bridgeBlockedApps,
  bridgeViewOnlyApps,
  leaf,
  systemMenu,
  systemShortcut,
  viewOnlyApps,
} from './guard-rules';

export type RunningApp = { name: string; bundle: string; pid: number };

export type GuardContext = {
  runningApps(): Promise<RunningApp[]>;
  /** True if this bundle id exists on the Mac (exact match). */
  isInstalledBundle(id: string): Promise<boolean>;
  /** Display names (name of the .app without extension) of the installed apps for this bundle id; throws if the search fails. */
  installedAppNames(id: string): Promise<string[]>;
  /** Bundles of the app the snapshot came from, `undefined` if the bridge did not see it go through. */
  refOwner(snapshotId: string): string[] | undefined;
  /** Identifiers (bundle id or app name) from the local forbidden-apps file; throws `LocalBlocklistError` if unreadable or invalid. */
  localBlockedApps(): Promise<string[]>;
};

/** The local forbidden-apps file exists but cannot be read: the filter then refuses every targeted request. */
export class LocalBlocklistError extends Error {
  constructor(
    readonly path: string,
    detail: string,
  ) {
    super(`LOCAL_BLOCKLIST_UNREADABLE: ${path}: ${detail}`);
  }
}

const KNOWN_OPS = new Set([
  'apps',
  'windows',
  'locate',
  'open',
  'snapshot',
  'inspect',
  'find',
  'screenshot',
  'press',
  'focus',
  'select',
  'set_value',
  'type',
  'key',
  'permissions',
  'request',
  'cancel',
]);

// Ops with no target app: nothing to resolve.
const UNTARGETED_OPS = new Set(['apps', 'permissions', 'request', 'cancel']);
// Ops that launch or locate an app by bundle id (the helper ignores `app`).
const LAUNCH_OPS = new Set(['open', 'locate']);
// Ops that act on an app: forbidden on a view-only app.
const ACTING_OPS = new Set(['press', 'focus', 'select', 'set_value', 'type', 'key']);
// Ops that act on a ref coming from a snapshot (no --app on the helper side).
const REF_OPS = new Set(['press', 'focus', 'select', 'set_value', 'type']);
const PERMISSIONS = new Set(['accessibility', 'screen']);
const REF_PATTERN = /^@([a-z0-9]{6,32}):e\d{1,7}$/;
const HEX_64 = /^[0-9a-f]{64}$/i;
const BUNDLE_SHAPE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const MISSING_CONTROL = 'POLICY_DENIED: This step is missing its checked control.';
const cannotIdentify = (what: unknown) =>
  `POLICY_DENIED: The Mac bridge cannot identify the app ${String(what)}.`;

function matchesAny(id: string, rules: Array<[RegExp, string]>) {
  const names = [appKey(id), leaf(id)];
  return rules.some(([pattern]) => names.some((name) => pattern.test(name)));
}

// Tolerant comparison like agent-desktop: case ignored, Unicode normalized (NFC).
const fold = (text: string) => text.normalize('NFC').toLowerCase();

/** `names`: names of the resolved running apps, compared only to the by-name entries of the local file. */
export type Resolution = { ids: string[]; names: string[] } | { refusal: string };

// Open/locate: the bundle alone decides, it must have the shape of a bundle id AND be installed
// (otherwise the helper would accept an app name or a path). The names (for the by-name entries of the local file) come
// from `app` if provided, from the running apps that carry this bundle and from the name of the installed .app: a failing search refuses.
async function resolveLaunchTarget(
  request: Record<string, unknown>,
  ctx: GuardContext,
): Promise<Resolution> {
  const bundle = request.bundle;
  if (typeof bundle !== 'string' || !BUNDLE_SHAPE.test(bundle))
    return { refusal: cannotIdentify(bundle ?? request.app) };
  if (!(await ctx.isInstalledBundle(bundle))) return { refusal: cannotIdentify(bundle) };
  const wanted = fold(bundle);
  const names = typeof request.app === 'string' ? [request.app] : [];
  names.push(...(await ctx.runningApps()).filter((item) => fold(item.bundle) === wanted).map((item) => item.name));
  names.push(...(await ctx.installedAppNames(bundle)));
  return { ids: [bundle], names };
}

// Other targeted ops: since nod-v0.10.3 the helper targets `--app request.bundle` as soon as it is present
// (otherwise `request.app`), name or bundle id regardless of case. So the app AND the bundle must both
// resolve to a running app, and every candidate counts: requested name, matching running apps,
// declared bundle and the running apps it designates, app of the pid.
export async function resolveAppTarget(
  request: Record<string, unknown>,
  ctx: GuardContext,
): Promise<Resolution> {
  const app = request.app;
  if (typeof app !== 'string' || app.trim() === '')
    return { refusal: cannotIdentify(request.app ?? request.pid) };
  const running = await ctx.runningApps();
  const wanted = fold(app);
  const named = running.filter((item) => fold(item.name) === wanted || fold(item.bundle) === wanted);
  if (named.length === 0) return { refusal: cannotIdentify(app) };
  const ids = [app, ...named.map((item) => item.bundle)];
  const names = named.map((item) => item.name);
  if (typeof request.pid === 'number') {
    const owned = running.filter((item) => item.pid === request.pid);
    if (owned.length === 0) return { refusal: cannotIdentify(request.pid) };
    ids.push(...owned.map((item) => item.bundle));
    names.push(...owned.map((item) => item.name));
  }
  if (request.bundle) {
    // The helper acts on this bundle: it must designate a running app, never a name or an id that escapes the rules.
    if (typeof request.bundle !== 'string') return { refusal: cannotIdentify(request.bundle) };
    const wantedBundle = fold(request.bundle);
    const bundled = running.filter(
      (item) => fold(item.bundle) === wantedBundle || fold(item.name) === wantedBundle,
    );
    if (bundled.length === 0) return { refusal: cannotIdentify(request.bundle) };
    ids.push(request.bundle, ...bundled.map((item) => item.bundle));
    names.push(...bundled.map((item) => item.name));
  }
  return { ids, names };
}

function hasCheckedControl(request: Record<string, unknown>) {
  const control = request.control as Record<string, unknown> | null | undefined;
  return (
    typeof request.ref === 'string' &&
    REF_PATTERN.test(request.ref) &&
    typeof control === 'object' &&
    control !== null &&
    typeof control.role === 'string' &&
    typeof control.name === 'string'
  );
}

const blockedRules = [...blockedApps, ...bridgeBlockedApps];
const viewOnlyRules = [...viewOnlyApps, ...bridgeViewOnlyApps];
const blockedReason = (id: string) => `POLICY_DENIED: The Mac bridge never lets Nod use ${id}.`;
const viewOnlyReason = (id: string) => `POLICY_DENIED: ${id} is view-only on this Mac.`;
const localReason = (id: string) => `POLICY_DENIED: ${id} is on this Mac's local blocklist.`;
const localUnreadable = (path: string) =>
  `POLICY_DENIED: The Mac bridge could not read its local blocklist (${path}).`;

/** `undefined` = allowed; otherwise a `POLICY_DENIED: ...` string relayed as is to the server. */
export async function checkRequest(
  request: Record<string, unknown>,
  ctx: GuardContext,
): Promise<string | undefined> {
  const op = request.op;
  if (typeof op !== 'string' || !KNOWN_OPS.has(op))
    return `POLICY_DENIED: The Mac bridge does not know the step ${String(op)}.`;

  if (op === 'request')
    return typeof request.which === 'string' && PERMISSIONS.has(request.which)
      ? undefined
      : `POLICY_DENIED: The Mac bridge does not allow requesting ${String(request.which)}.`;
  if (UNTARGETED_OPS.has(op)) return undefined;

  // Local forbidden-apps file: read before any resolution, unreadable or invalid = refuse everything (fail closed).
  let local: Set<string>;
  try {
    local = new Set((await ctx.localBlockedApps()).map(fold));
  } catch (error) {
    return localUnreadable(error instanceof LocalBlocklistError ? error.path : 'unknown path');
  }

  const target = LAUNCH_OPS.has(op)
    ? await resolveLaunchTarget(request, ctx)
    : await resolveAppTarget(request, ctx);
  if ('refusal' in target) return target.refusal;
  const ids = target.ids;

  const blocked = ids.find((id) => matchesAny(id, blockedRules));
  if (blocked) return blockedReason(blocked);

  const localBlocked = [...ids, ...target.names].find((id) => local.has(fold(id)));
  if (localBlocked) return localReason(localBlocked);

  if (ACTING_OPS.has(op)) {
    const viewOnly = ids.find((id) => matchesAny(id, viewOnlyRules));
    if (viewOnly) return viewOnlyReason(viewOnly);
  }

  if (REF_OPS.has(op)) {
    if (!hasCheckedControl(request)) return MISSING_CONTROL;
    const control = request.control as { role: string; name: string };
    const snapshotId = REF_PATTERN.exec(request.ref as string)![1]!;
    const owners = ctx.refOwner(snapshotId);
    if (!owners) return 'POLICY_DENIED: The Mac bridge did not see the snapshot of this ref.';
    const ownerBlocked = owners.find((id) => matchesAny(id, blockedRules));
    if (ownerBlocked) return blockedReason(ownerBlocked);
    const ownerLocal = owners.find((id) => local.has(fold(id)));
    if (ownerLocal) return localReason(ownerLocal);
    const ownerViewOnly = owners.find((id) => matchesAny(id, viewOnlyRules));
    if (ownerViewOnly) return viewOnlyReason(ownerViewOnly);
    const known = new Set(ids.map(fold));
    if (!owners.some((id) => known.has(fold(id))))
      return 'POLICY_DENIED: This ref belongs to another app.';
    if (/menu/i.test(control.role) && systemMenu.test(control.name.trim()))
      return `POLICY_DENIED: ${control.name.trim()} is a system menu item.`;
  }

  if (op === 'key') {
    // `key` has neither ref nor control: `expected` carries the verification.
    if (typeof request.expected !== 'string' || !HEX_64.test(request.expected))
      return MISSING_CONTROL;
    if (typeof request.keys !== 'string' || systemShortcut(request.keys, 'darwin'))
      return `POLICY_DENIED: ${String(request.keys)} is a system shortcut.`;
  }
  return undefined;
}
