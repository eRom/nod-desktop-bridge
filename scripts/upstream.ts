import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run } from './lib/exec';

const root = resolve(import.meta.dir, '..');
const defaultDir = join(root, '.upstream', 'nod');
const patchPath = join(root, 'server', 'desktop-bridge.patch');
export const repoUrl = 'https://github.com/n8n-io/nod.git';
const lockName = 'remote-desktop.lock.json';

async function git(dir: string, args: string[]) {
  const result = await run(['git', '-C', dir, ...args]);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** Shallow clone of the Nod tag, then applies the patch if it exists; an existing folder goes to the trash. */
export async function checkout(tag: string, dir = defaultDir) {
  if (!/^nod-v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`unexpected tag: ${tag}`);
  if (existsSync(dir)) {
    const trashed = await run(['trash', dir]);
    if (trashed.exitCode !== 0) throw new Error(`trash ${dir} failed: ${trashed.stderr.trim()}`);
  }
  const cloned = await run(['git', 'clone', '--depth', '1', '--branch', tag, repoUrl, dir]);
  if (cloned.exitCode !== 0) throw new Error(`git clone failed: ${cloned.stderr.trim()}`);
  if (existsSync(patchPath)) await git(dir, ['apply', patchPath]);
}

/** Captures the changes of src and tests (new files included) in the patch, excluding the version lock. */
export async function save(dir = defaultDir) {
  const untracked = (await git(dir, ['ls-files', '--others', '--exclude-standard', '--', 'src', 'tests']))
    .split('\n')
    .filter((path) => path !== '' && !path.endsWith(lockName));
  if (untracked.length > 0) await git(dir, ['add', '-N', '--', ...untracked]);
  const diff = await git(dir, ['diff', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--', 'src', 'tests', `:(exclude)**/${lockName}`]);
  await Bun.write(patchPath, diff);
}

/** Runs the patch tests with the node of the machine (native type stripping). */
export async function test(dir = defaultDir) {
  const proc = Bun.spawn(['node', '--test', 'tests/remote-desktop.test.ts'], {
    cwd: dir,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return proc.exited;
}

if (import.meta.main) {
  const [command, arg, dirArg] = process.argv.slice(2);
  if (command === 'checkout' && arg) await checkout(arg, dirArg ? resolve(dirArg) : undefined);
  else if (command === 'save') await save(arg ? resolve(arg) : undefined);
  else if (command === 'test') process.exit(await test(arg ? resolve(arg) : undefined));
  else {
    console.error('usage: bun scripts/upstream.ts checkout <tag> [dir] | save [dir] | test [dir]');
    process.exit(2);
  }
}
