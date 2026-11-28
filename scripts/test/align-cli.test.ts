import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { run } from '../lib/exec';

const script = join(import.meta.dir, '..', 'align.ts');

describe('align command line', () => {
  test.each([[[]], [['nod-v0.10.3', 'nod-v0.10.4']], [['nod-v0.10.3', '--force']], [['--check']]] as const)('arguments %p exit 64 with the usage', async (args) => {
    const result = await run(['bun', script, ...args]);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('Usage: bun scripts/align.ts');
  });

  test('an invalid reference exits 2 before touching the service', async () => {
    const result = await run(['bun', script, 'main']);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain('unexpected reference "main"');
    expect(result.stdout).not.toContain('{');
  });
});
