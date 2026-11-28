import { mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';

export type SavedClipboard = { dir: string };

export type ClipboardOptions = {
  /** Path of the native nod-pasteboard tool (Contents/Helpers in the bundle). */
  toolPath: string;
  /** Parent folder of the snapshots (clip-<uuid>, 0700). */
  tmpRoot: string;
};

/** Runs the native tool; only the exit code is authoritative (it may print "sandbox_extension_consume failed" even on success). */
async function runTool(toolPath: string, args: string[], stdin?: string): Promise<void> {
  const proc = Bun.spawn([toolPath, ...args], {
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) throw new Error(`PASTEBOARD_TOOL_FAILED: ${args[0]} exited with ${exitCode}: ${stderr.trim()}`);
}

/** True only for a clip-<uuid> folder created by save() directly under tmpRoot. */
function isSnapshotDir(tmpRoot: string, dir: string): boolean {
  const resolved = resolve(dir);
  return dirname(resolved) === resolve(tmpRoot) && /^clip-[0-9a-f-]{36}$/.test(basename(resolved));
}

export function createClipboard(opts: ClipboardOptions) {
  /** Deletes a snapshot folder; never throws (a failure is logged on stderr). */
  function deleteSnapshot(dir: string): void {
    if (!isSnapshotDir(opts.tmpRoot, dir)) return;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      console.error(`clipboard snapshot cleanup failed: ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    /** Saves the whole clipboard (every item, every type) into a fresh folder. */
    async save(): Promise<SavedClipboard> {
      mkdirSync(opts.tmpRoot, { recursive: true, mode: 0o700 });
      const dir = join(opts.tmpRoot, `clip-${randomUUID()}`);
      mkdirSync(dir, { mode: 0o700 });
      try {
        await runTool(opts.toolPath, ['save', dir]);
      } catch (error) {
        deleteSnapshot(dir);
        throw error;
      }
      return { dir };
    },

    /** Replaces the clipboard with UTF-8 text. */
    async write(text: string): Promise<void> {
      await runTool(opts.toolPath, ['write-text'], text);
    },

    /**
     * Restores a snapshot then deletes its folder (never the trash: it may hold secrets).
     * The folder is also deleted when the tool fails. A cleanup failure after a successful restore
     * is logged on stderr and never makes restore() throw, otherwise the caller would wipe the restored clipboard.
     */
    async restore(saved: SavedClipboard): Promise<void> {
      if (!isSnapshotDir(opts.tmpRoot, saved.dir)) throw new Error(`INVALID_SNAPSHOT: ${saved.dir} is not a snapshot under tmpRoot`);
      try {
        await runTool(opts.toolPath, ['restore', saved.dir]);
      } catch (error) {
        deleteSnapshot(saved.dir);
        throw error;
      }
      deleteSnapshot(saved.dir);
    },
  };
}
