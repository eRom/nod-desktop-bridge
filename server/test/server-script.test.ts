import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The script targets a Linux server whose sh is dash; macOS sh is bash 3.2, which hides bashisms.
const SH = '/bin/dash';
const SCRIPT = resolve(import.meta.dir, '..', 'nod-desktop-bridge.sh');

const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'server-script-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
const freshDir = (name: string) => {
  const dir = join(scratch, `${name}-${counter++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

function git(repo: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', repo, ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

const HELPER = 'export const helper = 1;\n';
const lines = Array.from({ length: 12 }, (_, index) => `line${index + 1}`);
// A 12-line file, so that a patch on line 2 leaves line 11 outside its hunk context.
const withLines = (replacements: Record<number, string> = {}) =>
  lines.map((line, index) => replacements[index + 1] ?? line).join('\n') + '\n';
const COMPOSITION = withLines();

type Repo = { dir: string; patchA: string; patchB: string; patchC: string; patchDelete: string };

/** A fake Nod checkout: one commit tagged nod-v0.0.1, plus patches produced the way upstream.ts save does. */
function makeRepo(): Repo {
  const dir = freshDir('nod');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  mkdirSync(join(dir, 'desktop/main'), { recursive: true });
  mkdirSync(join(dir, 'src/server'), { recursive: true });
  writeFileSync(join(dir, 'desktop/main/computer-helper.mjs'), HELPER);
  writeFileSync(join(dir, 'src/server/composition.ts'), COMPOSITION);
  writeFileSync(join(dir, 'src/legacy.ts'), 'legacy\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'release');
  git(dir, 'tag', 'nod-v0.0.1');

  const patches = freshDir('patches');
  const capture = (name: string, edit: () => void) => {
    edit();
    const untracked = git(dir, 'ls-files', '--others', '--exclude-standard', '--', 'src').split('\n').filter((path) => path !== '');
    if (untracked.length > 0) git(dir, 'add', '-N', '--', ...untracked);
    const diff = git(dir, 'diff', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--', 'src');
    writeFileSync(join(patches, name), diff);
    git(dir, 'reset', '-q');
    git(dir, 'checkout', '-q', '--', '.');
    git(dir, 'clean', '-fdq');
  };
  const editWith = (marker: string) => () => {
    writeFileSync(join(dir, 'src/server/composition.ts'), withLines({ 2: marker }));
    mkdirSync(join(dir, 'src/providers'), { recursive: true });
    writeFileSync(join(dir, 'src/providers/remote-desktop.ts'), `export const marker = '${marker}';\n`);
  };
  capture('a.patch', editWith('PATCHED_A'));
  capture('b.patch', editWith('PATCHED_B'));
  capture('delete.patch', () => {
    writeFileSync(join(dir, 'src/server/composition.ts'), withLines({ 2: 'PATCHED_DELETE' }));
    rmSync(join(dir, 'src/legacy.ts'));
  });
  const patchC = join(patches, 'c.patch');
  writeFileSync(
    patchC,
    [
      'diff --git a/src/server/composition.ts b/src/server/composition.ts',
      'index 1111111..2222222 100644',
      '--- a/src/server/composition.ts',
      '+++ b/src/server/composition.ts',
      '@@ -1,3 +1,3 @@',
      ' other1',
      '-other2',
      '+PATCHED_C',
      ' other3',
      '',
    ].join('\n'),
  );
  return {
    dir,
    patchA: join(patches, 'a.patch'),
    patchB: join(patches, 'b.patch'),
    patchC,
    patchDelete: join(patches, 'delete.patch'),
  };
}

type Run = { code: number; output: string };

function run(args: string[], env: Record<string, string> = {}): Run {
  const result = Bun.spawnSync([SH, SCRIPT, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    env: { ...process.env, ...env },
  });
  return { code: result.exitCode ?? -1, output: result.stdout.toString() + result.stderr.toString() };
}

const apply = (repo: Repo, patch = repo.patchA, dir = repo.dir) => run(['apply', dir, '--patch', patch]);
const porcelain = (dir: string) =>
  git(dir, 'status', '--porcelain', '--untracked-files=all')
    .split('\n')
    .filter((line) => line !== '')
    .sort();
const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8');
const deployedCopy = (dir: string) => resolve(dir, git(dir, 'rev-parse', '--git-path', 'nod-desktop-bridge.deployed.patch').trim());
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const LOCK = 'src/providers/remote-desktop.lock.json';
const lockFor = (nodRef: string) => `{"nodRef":"${nodRef}","helperSha256":"${sha256(HELPER)}"}\n`;

describe('apply', () => {
  test('apply patches a clean tagged tree and writes the lock', () => {
    const repo = makeRepo();
    const result = apply(repo);
    expect(result.code).toBe(0);
    expect(porcelain(repo.dir)).toEqual(
      [' M src/server/composition.ts', '?? src/providers/remote-desktop.ts', `?? ${LOCK}`].sort(),
    );
    expect(read(repo.dir, LOCK)).toBe(lockFor('nod-v0.0.1'));
    expect(read(repo.dir, 'src/server/composition.ts')).toContain('PATCHED_A');
    expect(readFileSync(deployedCopy(repo.dir), 'utf8')).toBe(readFileSync(repo.patchA, 'utf8'));
    for (const line of result.output.trim().split('\n')) expect(line.startsWith('nod-desktop-bridge:')).toBe(true);
  });

  test('a second apply of the same patch changes nothing', () => {
    const repo = makeRepo();
    expect(apply(repo).code).toBe(0);
    const before = { status: porcelain(repo.dir), composition: read(repo.dir, 'src/server/composition.ts'), lock: read(repo.dir, LOCK) };
    const past = new Date(Date.now() - 86_400_000);
    for (const path of [join(repo.dir, LOCK), deployedCopy(repo.dir)]) utimesSync(path, past, past);
    expect(apply(repo).code).toBe(0);
    expect(porcelain(repo.dir)).toEqual(before.status);
    expect(read(repo.dir, 'src/server/composition.ts')).toBe(before.composition);
    expect(read(repo.dir, LOCK)).toBe(before.lock);
    expect(statSync(join(repo.dir, LOCK)).mtimeMs).toBe(past.getTime());
    expect(statSync(deployedCopy(repo.dir)).mtimeMs).toBe(past.getTime());
  });

  test('apply replaces an older deployed patch', () => {
    const repo = makeRepo();
    expect(apply(repo, repo.patchA).code).toBe(0);
    const result = apply(repo, repo.patchB);
    expect(result.code).toBe(0);
    expect(read(repo.dir, 'src/server/composition.ts')).toBe(withLines({ 2: 'PATCHED_B' }));
    expect(read(repo.dir, 'src/providers/remote-desktop.ts')).toContain('PATCHED_B');
    expect(readFileSync(deployedCopy(repo.dir), 'utf8')).toBe(readFileSync(repo.patchB, 'utf8'));
  });

  test('a patch that no longer applies leaves the deployed one in place', () => {
    const repo = makeRepo();
    expect(apply(repo, repo.patchA).code).toBe(0);
    const diffBefore = git(repo.dir, 'diff');
    const statusBefore = porcelain(repo.dir);
    const result = apply(repo, repo.patchC);
    expect(result.code).toBe(3);
    expect(result.output).toContain('PATCH_DRIFT');
    expect(git(repo.dir, 'diff')).toBe(diffBefore);
    expect(porcelain(repo.dir)).toEqual(statusBefore);
    expect(read(repo.dir, 'src/providers/remote-desktop.ts')).toContain('PATCHED_A');
    expect(readFileSync(deployedCopy(repo.dir), 'utf8')).toBe(readFileSync(repo.patchA, 'utf8'));
    expect(read(repo.dir, LOCK)).toBe(lockFor('nod-v0.0.1'));
  });

  test('a patch that does not apply to a clean tree exits 3 without touching it', () => {
    const repo = makeRepo();
    const result = apply(repo, repo.patchC);
    expect(result.code).toBe(3);
    expect(porcelain(repo.dir)).toEqual([]);
    expect(existsSync(join(repo.dir, LOCK))).toBe(false);
  });

  test('an unrelated local change is refused', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'desktop/main/computer-helper.mjs'), 'export const helper = 2;\n');
    const result = apply(repo);
    expect(result.code).toBe(2);
    expect(result.output).toContain('PREFLIGHT');
    expect(porcelain(repo.dir)).toEqual([' M desktop/main/computer-helper.mjs']);
    expect(read(repo.dir, 'src/server/composition.ts')).toBe(COMPOSITION);
  });

  test('a local change on top of the deployed patch is refused and nothing is reverted', () => {
    const repo = makeRepo();
    expect(apply(repo).code).toBe(0);
    writeFileSync(join(repo.dir, 'src/legacy.ts'), 'edited\n');
    const before = porcelain(repo.dir);
    expect(apply(repo, repo.patchB).code).toBe(2);
    expect(porcelain(repo.dir)).toEqual(before);
    expect(read(repo.dir, 'src/server/composition.ts')).toContain('PATCHED_A');
  });

  test('a hand edit outside the hunks of a patched file is refused by apply, twice', () => {
    const repo = makeRepo();
    expect(apply(repo).code).toBe(0);
    const edited = withLines({ 2: 'PATCHED_A', 11: 'FOREIGN' });
    writeFileSync(join(repo.dir, 'src/server/composition.ts'), edited);
    const statusBefore = porcelain(repo.dir);
    for (const patch of [repo.patchA, repo.patchB]) {
      const result = apply(repo, patch);
      expect(result.code).toBe(2);
      expect(result.output).toContain('PREFLIGHT');
      expect(read(repo.dir, 'src/server/composition.ts')).toBe(edited);
      expect(porcelain(repo.dir)).toEqual(statusBefore);
      expect(read(repo.dir, LOCK)).toBe(lockFor('nod-v0.0.1'));
      expect(readFileSync(deployedCopy(repo.dir), 'utf8')).toBe(readFileSync(repo.patchA, 'utf8'));
    }
  });

  test('an untagged HEAD is referenced by its commit sha', () => {
    const repo = makeRepo();
    git(repo.dir, 'commit', '-q', '--allow-empty', '-m', 'after the release');
    const sha = git(repo.dir, 'rev-parse', 'HEAD').trim();
    expect(apply(repo).code).toBe(0);
    expect(read(repo.dir, LOCK)).toBe(`{"nodRef":"${sha}","helperSha256":"${sha256(HELPER)}"}\n`);
  });

  test('apply from a subdirectory is refused', () => {
    const repo = makeRepo();
    const result = apply(repo, repo.patchA, join(repo.dir, 'src/server'));
    expect(result.code).toBe(2);
    expect(porcelain(repo.dir)).toEqual([]);
    expect(read(repo.dir, 'src/server/composition.ts')).toBe(COMPOSITION);
  });

  test('a non-release tag on HEAD does not become the ref', () => {
    const repo = makeRepo();
    git(repo.dir, 'tag', '-a', 'desktop-v0.1.18', '-m', 'desktop release');
    expect(apply(repo).code).toBe(0);
    expect(read(repo.dir, LOCK)).toBe(lockFor('nod-v0.0.1'));

    const bare = makeRepo();
    git(bare.dir, 'tag', '-d', 'nod-v0.0.1');
    git(bare.dir, 'tag', '-a', 'desktop-v0.1.18', '-m', 'desktop release');
    const sha = git(bare.dir, 'rev-parse', 'HEAD').trim();
    expect(apply(bare).code).toBe(0);
    expect(read(bare.dir, LOCK)).toBe(`{"nodRef":"${sha}","helperSha256":"${sha256(HELPER)}"}\n`);
  });

  test('a malformed nod tag falls back to the commit sha', () => {
    const repo = makeRepo();
    git(repo.dir, 'tag', '-d', 'nod-v0.0.1');
    git(repo.dir, 'tag', 'nod-v0.0.1-rc1');
    const sha = git(repo.dir, 'rev-parse', 'HEAD').trim();
    expect(apply(repo).code).toBe(0);
    expect(read(repo.dir, LOCK)).toBe(`{"nodRef":"${sha}","helperSha256":"${sha256(HELPER)}"}\n`);
  });

  test('a tree without the computer helper is refused before any write', () => {
    const repo = makeRepo();
    git(repo.dir, 'rm', '-q', '--cached', 'desktop/main/computer-helper.mjs');
    git(repo.dir, 'commit', '-q', '-m', 'drop helper');
    git(repo.dir, 'tag', 'nod-v0.0.2');
    rmSync(join(repo.dir, 'desktop/main/computer-helper.mjs'));
    expect(apply(repo).code).toBe(2);
    expect(porcelain(repo.dir)).toEqual([]);
  });

  test('a patch that deletes a file is recognised as deployed', () => {
    const repo = makeRepo();
    expect(apply(repo, repo.patchDelete).code).toBe(0);
    expect(porcelain(repo.dir)).toEqual([' D src/legacy.ts', ' M src/server/composition.ts', `?? ${LOCK}`].sort());
    expect(apply(repo, repo.patchA).code).toBe(0);
    expect(existsSync(join(repo.dir, 'src/legacy.ts'))).toBe(true);
    expect(read(repo.dir, 'src/server/composition.ts')).toContain('PATCHED_A');
  });

  test('works in a linked worktree where .git is a file', () => {
    const repo = makeRepo();
    const worktree = join(freshDir('wt'), 'checkout');
    git(repo.dir, 'worktree', 'add', '-q', '--detach', worktree, 'nod-v0.0.1');
    expect(statSync(join(worktree, '.git')).isFile()).toBe(true);
    expect(apply(repo, repo.patchA, worktree).code).toBe(0);
    expect(read(worktree, LOCK)).toBe(lockFor('nod-v0.0.1'));
    expect(readFileSync(deployedCopy(worktree), 'utf8')).toBe(readFileSync(repo.patchA, 'utf8'));
    expect(porcelain(repo.dir)).toEqual([]);
    expect(run(['revert', worktree]).code).toBe(0);
    expect(porcelain(worktree)).toEqual([]);
  });
});

describe('revert', () => {
  test('revert returns to the clean tag', () => {
    const repo = makeRepo();
    expect(apply(repo).code).toBe(0);
    const result = run(['revert', repo.dir]);
    expect(result.code).toBe(0);
    expect(porcelain(repo.dir)).toEqual([]);
    expect(existsSync(join(repo.dir, LOCK))).toBe(false);
    expect(existsSync(deployedCopy(repo.dir))).toBe(false);
    expect(read(repo.dir, 'src/server/composition.ts')).toBe(COMPOSITION);
  });

  test('revert on a clean tree succeeds', () => {
    const repo = makeRepo();
    expect(run(['revert', repo.dir]).code).toBe(0);
    expect(porcelain(repo.dir)).toEqual([]);
  });

  test('revert refuses a hand edit outside the hunks of a patched file and removes nothing', () => {
    const repo = makeRepo();
    expect(apply(repo).code).toBe(0);
    const edited = withLines({ 2: 'PATCHED_A', 11: 'FOREIGN' });
    writeFileSync(join(repo.dir, 'src/server/composition.ts'), edited);
    const result = run(['revert', repo.dir]);
    expect(result.code).toBe(2);
    expect(read(repo.dir, 'src/server/composition.ts')).toBe(edited);
    expect(read(repo.dir, LOCK)).toBe(lockFor('nod-v0.0.1'));
    expect(readFileSync(deployedCopy(repo.dir), 'utf8')).toBe(readFileSync(repo.patchA, 'utf8'));
    expect(existsSync(join(repo.dir, 'src/providers/remote-desktop.ts'))).toBe(true);
  });

  test('revert refuses a tree with an unrelated change', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'src/legacy.ts'), 'edited\n');
    expect(run(['revert', repo.dir]).code).toBe(2);
    expect(read(repo.dir, 'src/legacy.ts')).toBe('edited\n');
  });
});

describe('usage', () => {
  test('an unknown command exits 64', () => {
    expect(run(['frobnicate']).code).toBe(64);
    expect(run([]).code).toBe(64);
  });
});

describe('check', () => {
  const SMOKE_OK = '{"ok":true,"detail":"enabled, darwin, accessibility granted, 3 apps"}';

  const FAKE_DOCKER = `#!/bin/sh
# Fake docker: answers by service and command, records every call and the -e payloads.
# argv: compose --file compose.yaml --env-file .env exec -T <service> <command...>
{ printf '%s\\n' '--call--'; printf '%s\\n' "$@"; } >> "$FAKE_DIR/calls.log"
service=$8
shift 8
case "$service $1" in
  "server node")
    if [ "$2" = "--import" ]; then
      while [ "$#" -gt 0 ]; do
        if [ "$1" = "-e" ]; then printf '%s' "$2" > "$FAKE_DIR/smoke-payload.js"; fi
        shift
      done
      printf '%s\\n' "\${FAKE_SMOKE:-$FAKE_SMOKE_OK}"
      exit 0
    fi
    if [ -n "\${FAKE_JS_RUNTIME-}" ]; then
      # Runs the exact lookup payload the script sent, with a real runtime, against the real resolver.
      shift 2
      payload=$1
      shift
      exec "$FAKE_JS_RUNTIME" -e "$payload" "$@"
    fi
    if [ -n "\${FAKE_IP-10.0.0.9}" ]; then printf '%s\\n' "\${FAKE_IP-10.0.0.9}"; exit 0; fi
    exit 1 ;;
  "workspace curl")
    printf '%s' "\${FAKE_CURL_TIME:-0.000000}"
    exit "\${FAKE_CURL_RC:-7}" ;;
esac
echo "unexpected fake docker call: $service $*" >&2
exit 99
`;

  function makeStack(env: string | null = 'NOD_DESKTOP_BRIDGE_URL=http://bridge.example.net:7913\n') {
    const dir = freshDir('stack');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
    chmodSync(join(bin, 'docker'), 0o755);
    const stack = join(dir, 'src/deployment/self-host');
    mkdirSync(stack, { recursive: true });
    writeFileSync(join(stack, 'compose.yaml'), 'name: nod-server\n');
    if (env !== null) writeFileSync(join(stack, '.env'), env);
    return { dir, bin, src: join(dir, 'src'), stack };
  }

  const check = (fixture: ReturnType<typeof makeStack>, env: Record<string, string> = {}, args: string[] = []) =>
    run(['check', fixture.src, ...args], {
      PATH: `${fixture.bin}:${process.env.PATH}`,
      FAKE_DIR: fixture.dir,
      FAKE_SMOKE_OK: SMOKE_OK,
      ...env,
    });
  const calls = (fixture: ReturnType<typeof makeStack>) =>
    readFileSync(join(fixture.dir, 'calls.log'), 'utf8').split('--call--\n').filter((call) => call !== '');

  test('check passes when the smoke test is ok and the sandbox cannot reach the bridge', () => {
    const fixture = makeStack();
    const result = check(fixture);
    expect(result.code).toBe(0);
    const curl = calls(fixture).find((call) => call.includes('\ncurl\n'));
    expect(curl).toBeDefined();
    expect(curl).toContain('--resolve\nbridge.example.net:7913:10.0.0.9\n');
    expect(curl).toContain('\ncurl\n-q\n');
    expect(curl).toContain('--noproxy\n*\n');
    expect(curl).toContain('http://bridge.example.net:7913/v1/health\n');
    for (const line of result.output.trim().split('\n')) expect(line.startsWith('nod-desktop-bridge:')).toBe(true);
  });

  test('the smoke payload transpiles as an ES module', () => {
    const fixture = makeStack();
    expect(check(fixture).code).toBe(0);
    const payload = readFileSync(join(fixture.dir, 'smoke-payload.js'), 'utf8');
    expect(payload).toContain('/api/computer-use');
    expect(() => new Bun.Transpiler({ loader: 'js' }).transformSync(payload)).not.toThrow();
  });

  test('a sandbox timeout (curl 28) counts as isolated', () => {
    expect(check(makeStack(), { FAKE_CURL_RC: '28' }).code).toBe(0);
  });

  test('a timeout after the connection was established means the bridge is reachable', () => {
    const result = check(makeStack(), { FAKE_CURL_RC: '28', FAKE_CURL_TIME: '0.012345' });
    expect(result.code).toBe(7);
    expect(result.output).toContain('SANDBOX_REACHES_BRIDGE');
  });

  test('a sandbox that reaches the bridge fails with SANDBOX_REACHES_BRIDGE', () => {
    const result = check(makeStack(), { FAKE_CURL_RC: '0' });
    expect(result.code).toBe(7);
    expect(result.output).toContain('SANDBOX_REACHES_BRIDGE');
  });

  test('a curl that connected then failed also counts as reaching the bridge', () => {
    const result = check(makeStack(), { FAKE_CURL_RC: '52' });
    expect(result.code).toBe(7);
    expect(result.output).toContain('SANDBOX_REACHES_BRIDGE');
  });

  test('a missing curl (exit 127) is a failure, not an isolated sandbox', () => {
    const result = check(makeStack(), { FAKE_CURL_RC: '127' });
    expect(result.code).toBe(7);
    expect(result.output).toContain('could not test the sandbox (curl exit 127)');
  });

  test('the sandbox probe resolves the bridge name over IPv4 in the server container', () => {
    const fixture = makeStack();
    expect(check(fixture).code).toBe(0);
    const lookup = calls(fixture).find((call) => call.includes('\nnode\n-e\n'));
    expect(lookup).toBeDefined();
    expect(lookup).toContain('family:4');
    expect(lookup).toContain('\nbridge.example.net\n');
  });

  test('the lookup payload the script sends prints a dotted IPv4 address', () => {
    const fixture = makeStack('NOD_DESKTOP_BRIDGE_URL=http://localhost:7913\n');
    const result = check(fixture, { FAKE_JS_RUNTIME: process.execPath });
    expect(result.output).not.toContain('does not resolve');
    expect(result.code).toBe(0);
    const curl = calls(fixture).find((call) => call.includes('\ncurl\n'));
    expect(curl).toBeDefined();
    const resolved = /--resolve\nlocalhost:7913:([^\n]*)\n/.exec(curl!);
    expect(resolved).not.toBeNull();
    expect(resolved![1]).toMatch(/^(\d{1,3}\.){3}\d{1,3}$/);
  });

  test('an address that does not resolve in the server container fails', () => {
    const result = check(makeStack(), { FAKE_IP: '' });
    expect(result.code).toBe(7);
    expect(result.output).toContain('could not test the sandbox');
  });

  test('a failed smoke test fails with its detail', () => {
    const result = check(makeStack(), { FAKE_SMOKE: '{"ok":false,"detail":"bridge says no"}' });
    expect(result.code).toBe(7);
    expect(result.output).toContain('SMOKE_FAILED');
    expect(result.output).toContain('bridge says no');
  });

  test('a smoke test that prints no JSON fails', () => {
    const result = check(makeStack(), { FAKE_SMOKE: 'Error: boom' });
    expect(result.code).toBe(7);
    expect(result.output).toContain('SMOKE_FAILED');
  });

  test('a stack without .env is refused', () => {
    const result = check(makeStack(null));
    expect(result.code).toBe(2);
    expect(result.output).toContain('PREFLIGHT');
  });

  test('a .env without NOD_DESKTOP_BRIDGE_URL is refused', () => {
    expect(check(makeStack('PORT=4310\n')).code).toBe(2);
  });

  test('a stack without compose.yaml is refused', () => {
    const fixture = makeStack();
    rmSync(join(fixture.stack, 'compose.yaml'));
    expect(check(fixture).code).toBe(2);
  });

  test('the last value wins and quotes are stripped', () => {
    const fixture = makeStack('NOD_DESKTOP_BRIDGE_URL=http://old.example.net:1\nNOD_DESKTOP_BRIDGE_URL="http://100.64.0.5:7913"\n');
    expect(check(fixture).code).toBe(0);
    expect(calls(fixture).find((call) => call.includes('\ncurl\n'))).toContain('--resolve\n100.64.0.5:7913:10.0.0.9\n');
  });

  test('a URL that is not http(s) is refused', () => {
    expect(check(makeStack('NOD_DESKTOP_BRIDGE_URL=-o /etc/passwd\n')).code).toBe(2);
  });

  test('--stack points at another stack folder', () => {
    const fixture = makeStack();
    const other = join(fixture.dir, 'elsewhere');
    mkdirSync(other);
    writeFileSync(join(other, 'compose.yaml'), 'name: other\n');
    writeFileSync(join(other, '.env'), 'NOD_DESKTOP_BRIDGE_URL=http://other.example.net:7913\n');
    expect(check(fixture, {}, ['--stack', other]).code).toBe(0);
    expect(calls(fixture).find((call) => call.includes('\ncurl\n'))).toContain('other.example.net:7913');
  });

  test('without docker on the host, check is refused', () => {
    const fixture = makeStack();
    rmSync(join(fixture.bin, 'docker'));
    const result = run(['check', fixture.src], { PATH: '/nonexistent-nod-bin' });
    expect(result.code).toBe(2);
    expect(result.output).toContain('PREFLIGHT');
  });
});
