import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { copyToken } from '../token';
import { ensureKeychainToken } from '../install';
import { run, type RunResult } from '../lib/exec';

/** A 43 character base64url token, the shape of the real one. */
const TOKEN = 'AbCdEfGh_-'.repeat(4) + 'xyz';

describe('copyToken', () => {
  test('hands the token to pbcopy on stdin only, and logs without it', async () => {
    expect(TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const calls: Array<{ cmd: string[]; stdin?: string }> = [];
    const logs: string[] = [];
    const exec: typeof run = async (cmd, opts) => {
      calls.push({ cmd, stdin: opts?.stdin });
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    await copyToken({ readToken: () => TOKEN, run: exec, log: (message) => logs.push(message) });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toEqual(['pbcopy']);
    expect(calls[0]!.stdin).toBe(TOKEN);
    expect(calls[0]!.cmd.join(' ')).not.toContain(TOKEN);
    expect(logs).toEqual(['token copied to the clipboard']);
  });

  test('a failing pbcopy raises an error that does not contain the token', async () => {
    const exec: typeof run = async () => ({ exitCode: 1, stdout: '', stderr: `pbcopy failed on ${TOKEN}` });
    const error = await copyToken({ readToken: () => TOKEN, run: exec, log: () => {} }).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain('CLIPBOARD_COPY_FAILED');
    expect(error!.message).not.toContain(TOKEN);
  });

  test('an unreadable keychain token stops before pbcopy runs', async () => {
    const exec: typeof run = async () => {
      throw new Error('must not be called');
    };
    const missing = () => {
      throw new Error('TOKEN_UNAVAILABLE: security exited with 44');
    };
    await expect(copyToken({ readToken: missing, run: exec, log: () => {} })).rejects.toThrow('TOKEN_UNAVAILABLE');
  });
});

describe('the token never leaves through argv, logs or error messages of the keychain write', () => {
  test('security -i receives the generated token on stdin only', async () => {
    let stdin = '';
    const calls: string[][] = [];
    const exec: typeof run = async (cmd, opts) => {
      calls.push(cmd);
      stdin = opts?.stdin ?? '';
      return { exitCode: 0, stdout: '', stderr: '' } satisfies RunResult;
    };
    const missing = () => {
      if (!stdin) throw new Error('TOKEN_UNAVAILABLE: security exited with 44');
      return 'x'.repeat(43);
    };
    await ensureKeychainToken({ readToken: missing, run: exec });
    const generated = /-w (\S+)/.exec(stdin)?.[1];
    expect(generated).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(calls).toEqual([['security', '-i']]);
    expect(calls.flat().join(' ')).not.toContain(generated!);
  });

  test('a failing security -i raises an error that does not contain the token', async () => {
    let stdin = '';
    const exec: typeof run = async (_cmd, opts) => {
      stdin = opts?.stdin ?? '';
      return { exitCode: 1, stdout: '', stderr: stdin };
    };
    const missing = () => {
      throw new Error('TOKEN_UNAVAILABLE: security exited with 44');
    };
    const error = await ensureKeychainToken({ readToken: missing, run: exec }).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );
    const generated = /-w (\S+)/.exec(stdin)![1]!;
    expect(error!.message).toContain('KEYCHAIN_WRITE_FAILED');
    expect(error!.message).not.toContain(generated);
  });
});

describe('token command line', () => {
  const script = join(import.meta.dir, '..', 'token.ts');

  test('--help prints the usage and exits 0', async () => {
    const result = await run(['bun', script, '--help']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage: bun scripts/token.ts --copy');
  });

  test.each([[[]], [['--show']], [['--copy', 'extra']]] as const)('arguments %p exit 64 with the usage', async (args) => {
    const result = await run(['bun', script, ...args]);
    expect(result.exitCode).toBe(64);
    expect(result.stderr).toContain('Usage: bun scripts/token.ts --copy');
  });
});
