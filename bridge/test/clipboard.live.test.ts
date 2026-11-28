import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createClipboard } from '../src/clipboard';

// Live test: it replaces the real clipboard for a few seconds, so it only runs on demand.
const live = process.env.NOD_BRIDGE_LIVE === '1';
const liveTest = live ? test : test.skip;

const TOOL_PATH = resolve(import.meta.dir, '..', '..', 'dist', 'NodDesktopBridge.app', 'Contents', 'Helpers', 'nod-pasteboard');
// Valid 1x1 PNG.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const scratch = live ? mkdtempSync(join(tmpdir(), 'nod-clip-live-')) : '';
const clipboard = createClipboard({ toolPath: TOOL_PATH, tmpRoot: scratch });

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

type ItemsFile = Array<{ types: string[]; files: string[] }>;

function readItems(dir: string): ItemsFile {
  return JSON.parse(readFileSync(join(dir, 'items.json'), 'utf8')) as ItemsFile;
}

async function osascript(script: string): Promise<void> {
  const proc = Bun.spawn(['/usr/bin/osascript', '-e', script], { stdout: 'pipe', stderr: 'pipe' });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) throw new Error(`osascript failed: ${stderr}`);
}

async function pasteText(): Promise<string> {
  const proc = Bun.spawn(['/usr/bin/pbpaste'], { stdout: 'pipe', stderr: 'pipe' });
  return new Response(proc.stdout).text();
}

/** Saves the real clipboard, runs fn, and restores it whatever happens. */
async function preservingRealClipboard(fn: () => Promise<void>): Promise<void> {
  const real = await clipboard.save();
  try {
    await fn();
  } finally {
    await clipboard.restore(real);
  }
}

describe('nod-pasteboard through createClipboard (live)', () => {
  liveTest('keeps public.png across save, write and restore', async () => {
    await preservingRealClipboard(async () => {
      const png = join(scratch, 'pixel.png');
      writeFileSync(png, Buffer.from(PNG_BASE64, 'base64'));
      await osascript(`set the clipboard to (read (POSIX file "${png}") as «class PNGf»)`);

      const saved = await clipboard.save();
      expect(readItems(saved.dir).flatMap((item) => item.types)).toContain('public.png');

      await clipboard.write('nod test');
      expect(await pasteText()).toBe('nod test');

      await clipboard.restore(saved);
      const after = await clipboard.save();
      try {
        expect(readItems(after.dir).flatMap((item) => item.types)).toContain('public.png');
      } finally {
        await clipboard.restore(after);
      }
    });
  });

  liveTest('keeps a public.file-url identical across save, write and restore', async () => {
    await preservingRealClipboard(async () => {
      const target = join(scratch, 'target.txt');
      writeFileSync(target, 'hello');
      // Only the Finder variant leaves public.file-url; without Finder, osascript leaves an empty clipboard or an alias.
      await osascript(`tell application "Finder" to set the clipboard to (POSIX file "${target}")`);

      const before = await clipboard.save();
      const beforeItems = readItems(before.dir);
      const urlIndex = beforeItems.findIndex((item) => item.types.includes('public.file-url'));
      expect(urlIndex).toBeGreaterThanOrEqual(0);
      const urlBytes = (dir: string, items: ItemsFile) =>
        readFileSync(join(dir, items[urlIndex].files[items[urlIndex].types.indexOf('public.file-url')]));
      const urlBefore = urlBytes(before.dir, beforeItems).toString('utf8');
      expect(urlBefore).toContain('target.txt');
      // the snapshot folder is trashed by restore: so the value read beforehand is kept.
      const typesBefore = [...beforeItems[urlIndex].types].sort();

      await clipboard.write('nod test');
      await clipboard.restore(before);

      const after = await clipboard.save();
      try {
        const afterItems = readItems(after.dir);
        expect([...afterItems[urlIndex].types].sort()).toEqual(typesBefore);
        expect(urlBytes(after.dir, afterItems).toString('utf8')).toBe(urlBefore);
      } finally {
        await clipboard.restore(after);
      }
    });
  });
});
