import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClipboard } from '../src/clipboard';

const root = mkdtempSync(join(tmpdir(), 'nod-clip-unit-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Fake native tool: writes a file into the save folder, and exits with the requested code for the other commands. */
function fakeTool(name: string, restoreExit: number): string {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\ncase "$1" in save) echo secret > "$2/0-public.utf8-plain-text.bin"; echo '[]' > "$2/items.json";; restore) exit ${restoreExit};; esac\n`);
  chmodSync(path, 0o755);
  return path;
}

describe('createClipboard snapshot cleanup', () => {
  test('restore deletes the snapshot directory after success, without using the Trash', async () => {
    const clipboard = createClipboard({ toolPath: fakeTool('ok-tool', 0), tmpRoot: join(root, 'tmp-ok') });
    const saved = await clipboard.save();
    expect(existsSync(join(saved.dir, 'items.json'))).toBe(true);
    await clipboard.restore(saved);
    expect(existsSync(saved.dir)).toBe(false);
  });

  test('restore deletes the snapshot directory and rethrows when the tool fails', async () => {
    const clipboard = createClipboard({ toolPath: fakeTool('failing-tool', 3), tmpRoot: join(root, 'tmp-fail') });
    const saved = await clipboard.save();
    await expect(clipboard.restore(saved)).rejects.toThrow('PASTEBOARD_TOOL_FAILED');
    expect(existsSync(saved.dir)).toBe(false);
  });

  test('restore resolves even when the snapshot directory is already gone', async () => {
    const clipboard = createClipboard({ toolPath: fakeTool('ok-tool-2', 0), tmpRoot: join(root, 'tmp-gone') });
    const saved = await clipboard.save();
    rmSync(saved.dir, { recursive: true, force: true });
    await expect(clipboard.restore(saved)).resolves.toBeUndefined();
  });

  test('restore refuses a directory that save() did not create under tmpRoot, and leaves it untouched', async () => {
    const clipboard = createClipboard({ toolPath: fakeTool('ok-tool-3', 0), tmpRoot: join(root, 'tmp-guard') });
    const foreign = mkdtempSync(join(root, 'foreign-'));
    await expect(clipboard.restore({ dir: foreign })).rejects.toThrow('INVALID_SNAPSHOT');
    expect(existsSync(foreign)).toBe(true);
  });
});
