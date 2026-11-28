import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Presence } from './presence';

export type HelperMeta = { nodRef: string; sha256: string; agentDesktopVersion: string };

export type LoadedHelper = {
  helper: {
    request(request: Record<string, unknown>): Promise<Record<string, unknown>>;
    cancel(step?: string): Promise<void>;
  };
  meta: HelperMeta;
};

export type HelperLoaderDeps = { presence: Presence; binDir: string; home: string };

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Loads computer-helper.mjs from a version folder (staging/<sha256>/ or active/) with our presence.
 * Each version lives in its own folder: the dynamic import by absolute path is never served from the cache.
 * requestPermission is not passed: the helper falls back to `agent-desktop permissions --request`, a child of the service.
 */
export async function loadHelper(dir: string, deps: HelperLoaderDeps): Promise<LoadedHelper> {
  const modulePath = join(dir, 'computer-helper.mjs');
  const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as HelperMeta;
  const actual = createHash('sha256').update(await readFile(modulePath)).digest('hex');
  if (actual !== meta.sha256) {
    throw failure('HELPER_SHA_MISMATCH', `computer-helper.mjs is ${actual}, meta.json declares ${meta.sha256}`);
  }
  const imported = (await import(modulePath)) as { createComputerHelper?: unknown };
  if (typeof imported.createComputerHelper !== 'function') {
    throw failure('HELPER_INVALID', 'computer-helper.mjs does not export createComputerHelper');
  }
  const helper = imported.createComputerHelper({
    binary: join(deps.binDir, 'agent-desktop'),
    helper: join(deps.binDir, 'agent-desktop-macos-helper'),
    home: deps.home,
    presence: deps.presence,
  }) as LoadedHelper['helper'];
  return { helper, meta };
}
