import { codedError } from './exec';

type PackageManifest = { devDependencies?: Record<string, string>; dependencies?: Record<string, string> };

/**
 * Exact agent-desktop version pinned by the desktop/package.json of Nod.
 * Nod declares it in devDependencies (nod-v0.10.0); dependencies is the fallback if upstream moves it.
 * installAgentDesktop downloads exactly this version: a range, a tag or a URL must never reach it.
 */
export function agentDesktopPin(packageSource: string): string {
  const manifest = JSON.parse(packageSource) as PackageManifest;
  const pinned = manifest.devDependencies?.['agent-desktop'] ?? manifest.dependencies?.['agent-desktop'];
  if (!pinned) throw codedError('AGENT_DESKTOP_VERSION_MISSING', 'no agent-desktop dependency in desktop/package.json');
  if (!/^\d+\.\d+\.\d+$/.test(pinned)) throw codedError('AGENT_DESKTOP_VERSION_INVALID', `agent-desktop is pinned to "${pinned}" in desktop/package.json, an exact x.y.z version is required`);
  return pinned;
}
