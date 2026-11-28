import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_BLOCKLIST_PATH } from '../src/config';
import { checkRequest } from '../src/guard';
import { createGuardContext, realLocalBlocklistFs, type LocalBlocklistFs } from '../src/guard-context';
import type { LoadedHelper } from '../src/helper-loader';

const meta = { nodRef: 'nod-v0.10.0', sha256: 'a'.repeat(64), agentDesktopVersion: '1.3.1' };

function makeHelper(apps: unknown[], calls: Array<Record<string, unknown>> = []): LoadedHelper {
  return {
    meta,
    helper: {
      request: async (request) => {
        calls.push(request);
        return { apps };
      },
      cancel: async () => {},
    },
  };
}

describe('runningApps', () => {
  test('maps bundle_id and bundle to RunningApp, skipping malformed items', async () => {
    const helper = makeHelper([
      { pid: 1, name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
      { pid: 2, name: 'Notes', bundle: 'com.apple.Notes' },
      { pid: 3, name: 'NoBundle' },
      { name: 'NoPid', bundle: 'x.y' },
      'junk',
    ]);
    const { ctx } = createGuardContext({ localBlocklistPath: null, getHelper: () => helper, run: async () => ({ exitCode: 0, stdout: '', stderr: '' }), now: () => 0 });
    expect(await ctx.runningApps()).toEqual([
      { pid: 1, name: 'TextEdit', bundle: 'com.apple.TextEdit' },
      { pid: 2, name: 'Notes', bundle: 'com.apple.Notes' },
    ]);
  });

  test('caches for one second, then asks the helper again', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const helper = makeHelper([], calls);
    let now = 1000;
    const { ctx } = createGuardContext({ localBlocklistPath: null, getHelper: () => helper, run: async () => ({ exitCode: 0, stdout: '', stderr: '' }), now: () => now });
    await ctx.runningApps();
    now += 999;
    await ctx.runningApps();
    expect(calls).toEqual([{ op: 'apps' }]);
    now += 2;
    await ctx.runningApps();
    expect(calls).toHaveLength(2);
  });

  test('does not cache a failure and rejects when no helper is loaded', async () => {
    let fail = true;
    const helper: LoadedHelper = {
      meta,
      helper: {
        request: async () => {
          if (fail) throw new Error('boom');
          return { apps: [] };
        },
        cancel: async () => {},
      },
    };
    const { ctx } = createGuardContext({ localBlocklistPath: null, getHelper: () => helper, run: async () => ({ exitCode: 0, stdout: '', stderr: '' }), now: () => 0 });
    await expect(ctx.runningApps()).rejects.toThrow('boom');
    fail = false;
    await expect(ctx.runningApps()).resolves.toEqual([]);
    const none = createGuardContext({ localBlocklistPath: null, getHelper: () => undefined, run: async () => ({ exitCode: 0, stdout: '', stderr: '' }), now: () => 0 });
    await expect(none.ctx.runningApps()).rejects.toThrow('PAUSED');
  });
});

describe('isInstalledBundle', () => {
  test('passes the query as one argv item and is true when a .app path comes back', async () => {
    const seen: string[][] = [];
    const { ctx } = createGuardContext({ localBlocklistPath: null,
      getHelper: () => undefined,
      run: async (cmd) => {
        seen.push(cmd);
        return { exitCode: 0, stdout: '/System/Applications/TextEdit.app\n', stderr: '' };
      },
      now: () => 0,
    });
    expect(await ctx.isInstalledBundle('com.apple.TextEdit')).toBe(true);
    expect(seen).toEqual([['/usr/bin/mdfind', 'kMDItemCFBundleIdentifier == "com.apple.TextEdit"']]);
  });

  test('is false on empty output or a non-app path, and caches for 60 s', async () => {
    let calls = 0;
    let stdout = '';
    let now = 0;
    const { ctx } = createGuardContext({ localBlocklistPath: null,
      getHelper: () => undefined,
      run: async () => {
        calls++;
        return { exitCode: 0, stdout, stderr: '' };
      },
      now: () => now,
    });
    expect(await ctx.isInstalledBundle('com.example.none')).toBe(false);
    stdout = '/Users/x/notes.txt\n';
    now = 59_999;
    expect(await ctx.isInstalledBundle('com.example.none')).toBe(false);
    expect(calls).toBe(1);
    now = 60_001;
    stdout = '/Applications/None.app\n';
    expect(await ctx.isInstalledBundle('com.example.none')).toBe(true);
    expect(calls).toBe(2);
  });

  test('never spawns for an id that could break the query', async () => {
    let calls = 0;
    const { ctx } = createGuardContext({ localBlocklistPath: null,
      getHelper: () => undefined,
      run: async () => {
        calls++;
        return { exitCode: 0, stdout: '/A.app\n', stderr: '' };
      },
      now: () => 0,
    });
    expect(await ctx.isInstalledBundle('com.x" || kMDItemKind == "*')).toBe(false);
    expect(calls).toBe(0);
  });

  test('throws when mdfind fails, so the filter fails closed', async () => {
    const { ctx } = createGuardContext({ localBlocklistPath: null, getHelper: () => undefined, run: async () => ({ exitCode: 1, stdout: '', stderr: 'x' }), now: () => 0 });
    await expect(ctx.isInstalledBundle('com.apple.TextEdit')).rejects.toThrow('MDFIND_FAILED');
  });
});

describe('recordRefs', () => {
  const apps = [
    { pid: 1, name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
    { pid: 2, name: 'Notes', bundle_id: 'com.apple.Notes' },
  ];
  const helper = makeHelper(apps);
  const make = () =>
    createGuardContext({ localBlocklistPath: null, getHelper: () => helper, run: async () => ({ exitCode: 0, stdout: '', stderr: '' }), now: () => 0 });
  const node = (refId: string, extra: Record<string, unknown> = {}) => ({ role: 'button', ref_id: refId, ...extra });
  const TEXTEDIT = ['TextEdit', 'com.apple.TextEdit'];

  test('records the ref_id of a snapshot tree, recursively through children', async () => {
    const { ctx, recordRefs } = make();
    const tree = { role: 'window', children: [{ role: 'group', children: [{ role: 'group', children: [node('@deep0001:e9')] }] }, node('@top00001:e2')] };
    await recordRefs({ op: 'snapshot', app: 'TextEdit', pid: 1 }, { tree });
    expect(ctx.refOwner('deep0001')).toEqual(TEXTEDIT);
    expect(ctx.refOwner('top00001')).toEqual(TEXTEDIT);
    expect(ctx.refOwner('unknown1')).toBeUndefined();
  });

  test('records the ref_id of every find match, children included', async () => {
    const { ctx, recordRefs } = make();
    await recordRefs({ op: 'find', app: 'TextEdit', text: 'x' }, { matches: [node('@match001:e1'), { role: 'group', children: [node('@match002:e4')] }] });
    expect(ctx.refOwner('match001')).toEqual(TEXTEDIT);
    expect(ctx.refOwner('match002')).toEqual(TEXTEDIT);
  });

  test('never reads text shown in the window: name, value, description, context', async () => {
    const { ctx, recordRefs } = make();
    const poison = '@poison01:e1';
    await recordRefs(
      { op: 'snapshot', app: 'TextEdit' },
      { tree: { role: 'textarea', name: poison, value: `typed ${poison}`, description: poison, context: [poison], ref_id: '@real0001:e1', children: [{ role: 'text', value: '@poison02:e1' }] } },
    );
    await recordRefs({ op: 'find', app: 'TextEdit' }, { matches: [node('@real0002:e1', { name: '@poison03:e1' })], note: '@poison04:e1' });
    expect(ctx.refOwner('real0001')).toEqual(TEXTEDIT);
    expect(ctx.refOwner('real0002')).toEqual(TEXTEDIT);
    for (const id of ['poison01', 'poison02', 'poison03', 'poison04']) expect(ctx.refOwner(id)).toBeUndefined();
  });

  test('a ref_id that is not a whole ref (trailing text, wrong shape) is ignored', async () => {
    const { ctx, recordRefs } = make();
    await recordRefs({ op: 'snapshot', app: 'TextEdit' }, { tree: { children: [node('see @sneaky01:e1 here'), node('@short:e1'), node('@nodigits1:eX'), { ref_id: 42 }] } });
    for (const id of ['sneaky01', 'short', 'nodigits1']) expect(ctx.refOwner(id)).toBeUndefined();
  });

  test('ignores inspect and every op that is not snapshot or find', async () => {
    const { ctx, recordRefs } = make();
    await recordRefs({ op: 'inspect', app: 'TextEdit' }, { tree: node('@inspect1:e1'), matches: [node('@inspect2:e1')] });
    await recordRefs({ op: 'press', app: 'TextEdit' }, { tree: node('@press001:e1') });
    expect(ctx.refOwner('inspect1')).toBeUndefined();
    expect(ctx.refOwner('inspect2')).toBeUndefined();
    expect(ctx.refOwner('press001')).toBeUndefined();
  });

  test('never reassigns a known id, nor records an id the request itself carried', async () => {
    const { ctx, recordRefs } = make();
    await recordRefs({ op: 'snapshot', app: 'Notes' }, { tree: node('@notes001:e1') });
    await recordRefs({ op: 'snapshot', app: 'TextEdit', ref: '@notes001:e1' }, { tree: node('@notes001:e1') });
    expect(ctx.refOwner('notes001')).toEqual(['Notes', 'com.apple.Notes']);
    await recordRefs({ op: 'snapshot', app: 'TextEdit', ref: '@forged01:e1' }, { tree: node('@forged01:e1') });
    expect(ctx.refOwner('forged01')).toBeUndefined();
  });

  test('a snapshot that targets a view-only browser by bundle records that browser as owner, so a later press is refused', async () => {
    const running = [
      { pid: 1, name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
      { pid: 2, name: 'Safari', bundle_id: 'com.apple.Safari' },
    ];
    const { ctx, recordRefs } = createGuardContext({ localBlocklistPath: null, getHelper: () => makeHelper(running), run: async () => ({ exitCode: 0, stdout: '', stderr: '' }), now: () => 0 });
    const snapshot = { op: 'snapshot', app: 'TextEdit', bundle: 'com.apple.Safari' };
    expect(await checkRequest(snapshot, ctx)).toBeUndefined();
    await recordRefs(snapshot, { tree: node('@safsnap1:e5') });
    expect(ctx.refOwner('safsnap1')).toContain('com.apple.Safari');
    const press = { op: 'press', app: 'TextEdit', ref: '@safsnap1:e5', role: 'button', control: { role: 'button', name: 'x' } };
    expect(await checkRequest(press, ctx)).toBe('POLICY_DENIED: com.apple.Safari is view-only on this Mac.');
  });

  test('records nothing when the request app does not resolve', async () => {
    const { ctx, recordRefs } = make();
    await recordRefs({ op: 'snapshot', app: 'Ghost' }, { tree: node('@ghost001:e1') });
    expect(ctx.refOwner('ghost001')).toBeUndefined();
  });

  test('keeps 500 owners and evicts the oldest', async () => {
    const { ctx, recordRefs } = make();
    for (let i = 0; i < 501; i++) await recordRefs({ op: 'snapshot', app: 'TextEdit' }, { tree: node(`@id${String(i).padStart(6, '0')}:e1`) });
    expect(ctx.refOwner('id000000')).toBeUndefined();
    expect(ctx.refOwner('id000001')).toBeDefined();
    expect(ctx.refOwner('id000500')).toBeDefined();
  });

  test('an id evicted from the owner map is not re-recorded by a later snapshot of another app', async () => {
    const { ctx, recordRefs } = make();
    await recordRefs({ op: 'snapshot', app: 'Notes' }, { tree: node('@victim01:e1') });
    for (let i = 0; i < 500; i++) await recordRefs({ op: 'snapshot', app: 'TextEdit' }, { tree: node(`@fill${String(i).padStart(5, '0')}:e1`) });
    expect(ctx.refOwner('victim01')).toBeUndefined();
    // A TextEdit snapshot whose ref_id reuses the evicted id (even structured) does not assign it to TextEdit.
    await recordRefs({ op: 'snapshot', app: 'TextEdit' }, { tree: { children: [node('@victim01:e1')] } });
    await recordRefs({ op: 'find', app: 'TextEdit' }, { matches: [node('@victim01:e3')] });
    expect(ctx.refOwner('victim01')).toBeUndefined();
  });
});

// Simulated disk: `root` for the owner, realistic modes (folders 0755, file 0644). A test alters one entry to build a violation.
type FakeEntry = { kind: 'dir' | 'file' | 'symlink'; uid: number; mode: number; content?: string };
const BLOCKLIST_DIR = LOCAL_BLOCKLIST_PATH.slice(0, LOCAL_BLOCKLIST_PATH.lastIndexOf('/'));
const BLOCKLIST_PARENT = BLOCKLIST_DIR.slice(0, BLOCKLIST_DIR.lastIndexOf('/'));

function trustedTree(content?: string): Map<string, FakeEntry> {
  const tree = new Map<string, FakeEntry>([
    ['/Library', { kind: 'dir', uid: 0, mode: 0o40755 }],
    [BLOCKLIST_PARENT, { kind: 'dir', uid: 0, mode: 0o40755 }],
    [BLOCKLIST_DIR, { kind: 'dir', uid: 0, mode: 0o40755 }],
  ]);
  if (content !== undefined) tree.set(LOCAL_BLOCKLIST_PATH, { kind: 'file', uid: 0, mode: 0o100644, content });
  return tree;
}

function fakeFs(tree: Map<string, FakeEntry>): LocalBlocklistFs {
  return {
    lstat(path) {
      const entry = tree.get(path);
      if (!entry) return undefined;
      return { uid: entry.uid, mode: entry.mode, isFile: entry.kind === 'file', isDirectory: entry.kind === 'dir', isSymbolicLink: entry.kind === 'symlink' };
    },
    readFile(path) {
      const entry = tree.get(path);
      if (entry?.content === undefined) throw new Error(`EACCES: ${path}`);
      return entry.content;
    },
  };
}

describe('local blocklist file', () => {
  const personalApps = [
    { pid: 1, name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
    { pid: 2, name: 'Personal App', bundle_id: 'com.example.personal' },
  ];
  const makeGuarded = (tree: Map<string, FakeEntry>, now: () => number = () => 0, logError?: (message: string) => void) => {
    const helper = makeHelper(personalApps);
    const { ctx } = createGuardContext({
      getHelper: () => helper,
      logError,
      run: async () => ({ exitCode: 0, stdout: '/Applications/X.app\n', stderr: '' }),
      now,
      localBlocklistPath: LOCAL_BLOCKLIST_PATH,
      fs: fakeFs(tree),
    });
    return ctx;
  };
  const reason = (id: string) => `POLICY_DENIED: ${id} is on this Mac's local blocklist.`;
  const unreadable = `POLICY_DENIED: The Mac bridge could not read its local blocklist (${LOCAL_BLOCKLIST_PATH}).`;

  test('an absent parent directory adds no rule', async () => {
    const tree = trustedTree();
    tree.delete(BLOCKLIST_DIR);
    const ctx = makeGuarded(tree);
    expect(await ctx.localBlockedApps()).toEqual([]);
    expect(await checkRequest({ op: 'snapshot', app: 'Personal App' }, ctx)).toBeUndefined();
  });

  test('an absent file inside a trusted directory adds no rule', async () => {
    const ctx = makeGuarded(trustedTree());
    expect(await ctx.localBlockedApps()).toEqual([]);
    expect(await checkRequest({ op: 'snapshot', app: 'Personal App' }, ctx)).toBeUndefined();
  });

  test('reads a trusted file: blocks by bundle id and by app name, ignoring comments, blank lines and spaces', async () => {
    const ctx = makeGuarded(trustedTree('# apps perso\n\n  com.example.personal  \r\n  Some Name  \n#com.apple.TextEdit\n'));
    expect(await ctx.localBlockedApps()).toEqual(['com.example.personal', 'Some Name']);
    expect(await checkRequest({ op: 'snapshot', app: 'Personal App' }, ctx)).toBe(reason('com.example.personal'));
    expect(await checkRequest({ op: 'snapshot', app: 'TextEdit' }, ctx)).toBeUndefined();
    const byName = makeGuarded(trustedTree('personal app\n'));
    expect(await checkRequest({ op: 'snapshot', app: 'Personal App' }, byName)).toBe(reason('Personal App'));
  });

  test('blocks open of an entry by bundle id through the real context', async () => {
    const ctx = makeGuarded(trustedTree('com.example.personal\n'));
    expect(await checkRequest({ op: 'open', bundle: 'com.example.personal' }, ctx)).toBe(reason('com.example.personal'));
  });

  test('an invalid line fails closed for targeted ops and keeps apps and cancel working', async () => {
    const ctx = makeGuarded(trustedTree('com.example.personal\nbad\u0000line\n'));
    expect(await checkRequest({ op: 'snapshot', app: 'TextEdit' }, ctx)).toBe(unreadable);
    expect(await checkRequest({ op: 'apps' }, ctx)).toBeUndefined();
    expect(await checkRequest({ op: 'cancel' }, ctx)).toBeUndefined();
  });

  describe('entries that could never match', () => {
    test('a line with a slash (a path) is invalid, with its line number', async () => {
      const ctx = makeGuarded(trustedTree('com.example.personal\n/Applications/Personal App.app\n'));
      await expect(ctx.localBlockedApps()).rejects.toThrow('invalid line 2');
      expect(await checkRequest({ op: 'snapshot', app: 'TextEdit' }, ctx)).toBe(unreadable);
    });

    test('a name longer than 200 characters is an invalid line, 200 is accepted', async () => {
      await expect(makeGuarded(trustedTree(`ok\n${'a'.repeat(201)}\n`)).localBlockedApps()).rejects.toThrow('invalid line 2');
      expect(await makeGuarded(trustedTree(`${'a'.repeat(200)}\n`)).localBlockedApps()).toEqual(['a'.repeat(200)]);
    });

    test('a name ending in .app also blocks the app without the extension, and keeps the original entry', async () => {
      const ctx = makeGuarded(trustedTree('Personal App.app\n'));
      expect(await ctx.localBlockedApps()).toEqual(['Personal App.app', 'Personal App']);
      expect(await checkRequest({ op: 'snapshot', app: 'Personal App' }, ctx)).toBe(reason('Personal App'));
    });
  });

  describe('trust check on every component of the path', () => {
    const expectRefusedWith = async (tree: Map<string, FakeEntry>, detail: string) => {
      const logged: string[] = [];
      const ctx = makeGuarded(tree, () => 0, (message) => logged.push(message));
      expect(await checkRequest({ op: 'snapshot', app: 'TextEdit' }, ctx)).toBe(unreadable);
      expect(await checkRequest({ op: 'apps' }, ctx)).toBeUndefined();
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain(detail);
    };
    const file = (tree: Map<string, FakeEntry>) => tree.get(LOCAL_BLOCKLIST_PATH)!;

    test('a file owned by the user is refused', async () => {
      const tree = trustedTree('com.example.personal\n');
      file(tree).uid = 501;
      await expectRefusedWith(tree, `${LOCAL_BLOCKLIST_PATH}: not owned by root`);
    });

    test('a group-writable or world-writable file is refused', async () => {
      for (const mode of [0o100664, 0o100646]) {
        const tree = trustedTree('com.example.personal\n');
        file(tree).mode = mode;
        await expectRefusedWith(tree, 'group or other writable');
      }
    });

    test('a symlinked file is refused, even when its target would be trusted', async () => {
      const tree = trustedTree('com.example.personal\n');
      Object.assign(file(tree), { kind: 'symlink', mode: 0o120755 });
      await expectRefusedWith(tree, `${LOCAL_BLOCKLIST_PATH}: symlink`);
    });

    test('a symlinked directory is refused', async () => {
      const tree = trustedTree('com.example.personal\n');
      Object.assign(tree.get(BLOCKLIST_DIR)!, { kind: 'symlink', mode: 0o120755 });
      await expectRefusedWith(tree, `${BLOCKLIST_DIR}: symlink`);
    });

    test('a parent directory owned by the user is refused', async () => {
      const tree = trustedTree('com.example.personal\n');
      tree.get(BLOCKLIST_DIR)!.uid = 501;
      await expectRefusedWith(tree, `${BLOCKLIST_DIR}: not owned by root`);
    });

    test('a higher directory that others can write is refused', async () => {
      const tree = trustedTree('com.example.personal\n');
      tree.get(BLOCKLIST_PARENT)!.mode = 0o40777;
      await expectRefusedWith(tree, `${BLOCKLIST_PARENT}: group or other writable`);
    });

    test('a path that is a directory instead of a regular file is refused', async () => {
      const tree = trustedTree();
      tree.set(LOCAL_BLOCKLIST_PATH, { kind: 'dir', uid: 0, mode: 0o40755 });
      await expectRefusedWith(tree, 'not a regular file');
    });

    test('a read error on a trusted file fails closed', async () => {
      const tree = trustedTree();
      tree.set(LOCAL_BLOCKLIST_PATH, { kind: 'file', uid: 0, mode: 0o100644 });
      await expectRefusedWith(tree, 'EACCES');
    });

    test('a component turning untrusted after a good read is refused once the one-second cache expires', async () => {
      const tree = trustedTree('com.example.personal\n');
      let now = 1000;
      const ctx = makeGuarded(tree, () => now);
      expect(await ctx.localBlockedApps()).toEqual(['com.example.personal']);
      tree.get(BLOCKLIST_DIR)!.uid = 501;
      now += 999;
      expect(await ctx.localBlockedApps()).toEqual(['com.example.personal']);
      now += 2;
      await expect(ctx.localBlockedApps()).rejects.toThrow('not owned by root');
      expect(await checkRequest({ op: 'snapshot', app: 'TextEdit' }, ctx)).toBe(unreadable);
    });
  });

  test('caches for one second, then picks up an edit; a failure is not cached', async () => {
    const tree = trustedTree('Other App\n');
    let now = 1000;
    const ctx = makeGuarded(tree, () => now);
    const setContent = (content: string) => {
      tree.get(LOCAL_BLOCKLIST_PATH)!.content = content;
    };
    expect(await ctx.localBlockedApps()).toEqual(['Other App']);
    setContent('com.example.personal\n');
    now += 999;
    expect(await ctx.localBlockedApps()).toEqual(['Other App']);
    now += 2;
    expect(await ctx.localBlockedApps()).toEqual(['com.example.personal']);
    setContent('bad\u0000\n');
    now += 1001;
    await expect(ctx.localBlockedApps()).rejects.toThrow('LOCAL_BLOCKLIST_UNREADABLE');
    setContent('Fixed App\n');
    expect(await ctx.localBlockedApps()).toEqual(['Fixed App']);
  });

  describe('on the real disk', () => {
    test('a file the current user owns is refused (the real fs is wired by default)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'nod-local-policy-'));
      try {
        const path = join(dir, 'blocked-apps.txt');
        writeFileSync(path, 'com.example.personal\n');
        const { ctx } = createGuardContext({
          localBlocklistPath: path,
          getHelper: () => undefined,
          run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
          now: () => 0,
        });
        await expect(ctx.localBlockedApps()).rejects.toThrow('LOCAL_BLOCKLIST_UNREADABLE');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('lstat reports a missing path as undefined and a symlink as a symlink', () => {
      const dir = mkdtempSync(join(tmpdir(), 'nod-local-policy-'));
      try {
        expect(realLocalBlocklistFs.lstat(join(dir, 'missing'))).toBeUndefined();
        symlinkSync(dir, join(dir, 'link'));
        expect(realLocalBlocklistFs.lstat(join(dir, 'link'))?.isSymbolicLink).toBe(true);
        expect(realLocalBlocklistFs.lstat(dir)?.isDirectory).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('local blocklist diagnostics', () => {
  test('a problem is reported with its detail, once per distinct error, never with the file content', async () => {
    const tree = trustedTree('com.example.personal\n\nsecret\u0000text\n');
    let now = 0;
    const logged: string[] = [];
    const { ctx } = createGuardContext({
      localBlocklistPath: LOCAL_BLOCKLIST_PATH,
      fs: fakeFs(tree),
      getHelper: () => undefined,
      run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      now: () => now,
      logError: (message) => logged.push(message),
    });
    const setContent = (content: string) => {
      tree.get(LOCAL_BLOCKLIST_PATH)!.content = content;
    };
    for (let i = 0; i < 3; i++) {
      now += 1001;
      await expect(ctx.localBlockedApps()).rejects.toThrow('invalid line 3');
    }
    expect(logged).toEqual([`LOCAL_BLOCKLIST_UNREADABLE: ${LOCAL_BLOCKLIST_PATH}: invalid line 3`]);
    expect(logged.join('')).not.toContain('secret');
    setContent('com.example.personal\n');
    now += 1001;
    expect(await ctx.localBlockedApps()).toEqual(['com.example.personal']);
    setContent('bad\u0000\n');
    now += 1001;
    await expect(ctx.localBlockedApps()).rejects.toThrow('invalid line 1');
    expect(logged).toHaveLength(2);
    tree.get(LOCAL_BLOCKLIST_PATH)!.uid = 501;
    now += 1001;
    await expect(ctx.localBlockedApps()).rejects.toThrow('not owned by root');
    expect(logged).toHaveLength(3);
    expect(logged[2]).toBe(`LOCAL_BLOCKLIST_UNREADABLE: ${LOCAL_BLOCKLIST_PATH}: ${LOCAL_BLOCKLIST_PATH}: not owned by root`);
  });
});

describe('installedAppNames', () => {
  test('returns the .app names without extension from the same mdfind query as isInstalledBundle', async () => {
    let calls = 0;
    const { ctx } = createGuardContext({
      localBlocklistPath: null,
      getHelper: () => undefined,
      run: async () => {
        calls++;
        return { exitCode: 0, stdout: '/Applications/Personal App.app\n/Users/x/Applications/Other.app\n/Users/x/notes.txt\n', stderr: '' };
      },
      now: () => 0,
    });
    expect(await ctx.installedAppNames('com.example.personal')).toEqual(['Personal App', 'Other']);
    expect(await ctx.isInstalledBundle('com.example.personal')).toBe(true);
    expect(calls).toBe(1);
  });

  test('is empty for an id that could break the query and throws when mdfind fails', async () => {
    const failing = createGuardContext({ localBlocklistPath: null, getHelper: () => undefined, run: async () => ({ exitCode: 1, stdout: '', stderr: 'x' }), now: () => 0 }).ctx;
    expect(await failing.installedAppNames('com.x" || kMDItemKind == "*')).toEqual([]);
    await expect(failing.installedAppNames('com.apple.TextEdit')).rejects.toThrow('MDFIND_FAILED');
  });
});
