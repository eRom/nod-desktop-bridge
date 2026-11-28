import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { HelperMeta } from '../../bridge/src/helper-loader';
import { ALIGN_EXIT, NOD_REF, runAlign, type MacDeps } from '../lib/align-steps';

/** Verbatim desktop/package.json of nod-v0.10.0: it pins "agent-desktop": "1.3.1". */
const PACKAGE_SOURCE = readFileSync(join(import.meta.dir, 'fixtures', 'nod-v0.10.0-desktop-package.json'), 'utf8');
const HELPER_SOURCE = 'export function createComputerHelper() { return {}; }\n';
const HELPER_SHA = createHash('sha256').update(HELPER_SOURCE).digest('hex');
const TAG = 'nod-v0.10.3';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const STAGED_DIR = '/staging/dir';

type Fake = { deps: MacDeps; calls: string[]; staged: HelperMeta[] };

/** Fake MacDeps that records every call by name, with the failing step chosen per test. */
function fakeDeps(overrides: Partial<MacDeps> = {}): Fake {
  const calls: string[] = [];
  const staged: HelperMeta[] = [];
  const deps: MacDeps = {
    health: async () => {
      calls.push('health');
      return { reachable: true, ok: true };
    },
    waitReachable: async (timeoutMs) => {
      calls.push(`waitReachable(${timeoutMs})`);
      return true;
    },
    readUpstreamFile: async (ref, path) => {
      calls.push(`readUpstreamFile(${ref}, ${path})`);
      return path === 'desktop/package.json' ? PACKAGE_SOURCE : HELPER_SOURCE;
    },
    stageHelper: async (_source, meta) => {
      calls.push('stageHelper');
      staged.push(meta);
      return STAGED_DIR;
    },
    selfTest: async (dir) => {
      calls.push(`selfTest(${dir})`);
      return { ok: true, missing: [] };
    },
    installAgentDesktop: async (version) => {
      calls.push(`installAgentDesktop(${version})`);
      return { changed: true };
    },
    activate: async (dir) => {
      calls.push(`activate(${dir})`);
    },
    restart: async () => {
      calls.push('restart');
    },
    ...overrides,
  };
  return { deps, calls, staged };
}

const names = (calls: string[]) => calls.map((call) => call.replace(/\(.*$/, ''));

describe('NOD_REF', () => {
  test.each([TAG, COMMIT])('accepts %p', (ref) => {
    expect(NOD_REF.test(ref)).toBe(true);
  });

  test.each(['main', 'nod-v1.2', 'nod-v1.2.3-beta', 'v1.2.3', '', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), `${TAG}\n`])('refuses %p', (ref) => {
    expect(NOD_REF.test(ref)).toBe(false);
  });
});

describe('runAlign', () => {
  test('check mode stages and self-tests but never activates', async () => {
    const { deps, calls } = fakeDeps();
    const result = await runAlign(TAG, deps, { check: true });
    expect(result).toEqual({ code: ALIGN_EXIT.OK, nodRef: TAG, helperSha256: HELPER_SHA });
    expect(names(calls)).toEqual(['waitReachable', 'readUpstreamFile', 'readUpstreamFile', 'stageHelper', 'selfTest']);
    expect(names(calls)).not.toContain('activate');
    expect(names(calls)).not.toContain('installAgentDesktop');
    expect(names(calls)).not.toContain('restart');
  });

  test('a helper the service cannot run is HELPER_DRIFT', async () => {
    const { deps, calls } = fakeDeps({ selfTest: async () => ({ ok: false, missing: ['op:find'] }) });
    const messages: string[] = [];
    const result = await runAlign(TAG, deps, { log: (message) => messages.push(message) });
    expect(result.code).toBe(ALIGN_EXIT.HELPER_DRIFT);
    expect(names(calls)).not.toContain('activate');
    expect(names(calls)).not.toContain('installAgentDesktop');
    expect(messages.join('\n')).toContain('op:find');
  });

  test.each([
    ['reading the upstream helper', { readUpstreamFile: async () => Promise.reject(new Error('UPSTREAM_CLONE_FAILED')) }],
    ['staging the helper', { stageHelper: async () => Promise.reject(new Error('HELPER_SHA_INVALID')) }],
    ['running the self-test', { selfTest: async () => Promise.reject(new Error('SELF_TEST_FAILED: boom')) }],
  ] as const)('an error while %s is HELPER_DRIFT and nothing is activated', async (_step, override) => {
    const { deps, calls } = fakeDeps(override);
    const messages: string[] = [];
    const result = await runAlign(TAG, deps, { log: (message) => messages.push(message) });
    expect(result.code).toBe(ALIGN_EXIT.HELPER_DRIFT);
    expect(names(calls)).not.toContain('activate');
    expect(messages.length).toBeGreaterThan(0);
  });

  test('a failed activation is SWAP_FAILED', async () => {
    const { deps, calls } = fakeDeps({ activate: async () => Promise.reject(new Error('disk full')) });
    const messages: string[] = [];
    const result = await runAlign(TAG, deps, { log: (message) => messages.push(message) });
    expect(result.code).toBe(ALIGN_EXIT.SWAP_FAILED);
    expect(names(calls)).not.toContain('restart');
    expect(messages.join('\n')).toContain('disk full');
  });

  test.each([
    ['installing agent-desktop', { installAgentDesktop: async () => Promise.reject(new Error('DOWNLOAD_FAILED')) }],
    ['restarting the service', { restart: async () => Promise.reject(new Error('RESTART_UNHEALTHY')) }],
  ] as const)('an error while %s is SWAP_FAILED', async (_step, override) => {
    const { deps } = fakeDeps(override);
    expect((await runAlign(TAG, deps)).code).toBe(ALIGN_EXIT.SWAP_FAILED);
  });

  test.each(['main', 'nod-v1.2', 'a'.repeat(39)])('an invalid ref %p is PREFLIGHT, with no call to deps', async (ref) => {
    const { deps, calls } = fakeDeps();
    const messages: string[] = [];
    const result = await runAlign(ref, deps, { log: (message) => messages.push(message) });
    expect(result.code).toBe(ALIGN_EXIT.PREFLIGHT);
    expect(calls).toEqual([]);
    expect(messages).toHaveLength(1);
  });

  test('an unreachable service is PREFLIGHT, and the wait comes before any read', async () => {
    const { deps, calls } = fakeDeps({
      waitReachable: async (timeoutMs) => {
        calls.push(`waitReachable(${timeoutMs})`);
        return false;
      },
    });
    const result = await runAlign(TAG, deps);
    expect(result.code).toBe(ALIGN_EXIT.PREFLIGHT);
    expect(calls).toEqual(['waitReachable(30000)']);
  });

  test('a service check that raises (unreadable token) is PREFLIGHT', async () => {
    const { deps, calls } = fakeDeps({ waitReachable: async () => Promise.reject(new Error('TOKEN_UNAVAILABLE: security exited with 44')) });
    expect((await runAlign(TAG, deps)).code).toBe(ALIGN_EXIT.PREFLIGHT);
    expect(names(calls)).not.toContain('readUpstreamFile');
  });

  test('a full alignment installs the pinned agent-desktop, activates and restarts', async () => {
    const { deps, calls, staged } = fakeDeps();
    const result = await runAlign(TAG, deps);
    expect(result).toEqual({ code: ALIGN_EXIT.OK, nodRef: TAG, helperSha256: HELPER_SHA });
    expect(calls).toEqual([
      'waitReachable(30000)',
      `readUpstreamFile(${TAG}, desktop/main/computer-helper.mjs)`,
      `readUpstreamFile(${TAG}, desktop/package.json)`,
      'stageHelper',
      `selfTest(${STAGED_DIR})`,
      'installAgentDesktop(1.3.1)',
      `activate(${STAGED_DIR})`,
      'restart',
    ]);
    expect(staged).toEqual([{ nodRef: TAG, sha256: HELPER_SHA, agentDesktopVersion: '1.3.1' }]);
  });

  test('a full commit sha is aligned like a tag, and recorded as the nodRef', async () => {
    const { deps, staged } = fakeDeps();
    const result = await runAlign(COMMIT, deps);
    expect(result).toEqual({ code: ALIGN_EXIT.OK, nodRef: COMMIT, helperSha256: HELPER_SHA });
    expect(staged[0]!.nodRef).toBe(COMMIT);
  });
});
