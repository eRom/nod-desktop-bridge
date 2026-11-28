import { describe, expect, test } from 'bun:test';
import { readToken } from '../src/token';

const token = 'A'.repeat(43);

describe('readToken', () => {
  test('reads the token of service nod-desktop-bridge, account token, through argv', () => {
    let argv: string[] = [];
    const value = readToken((cmd) => {
      argv = cmd;
      return { exitCode: 0, stdout: token + '\n' };
    });
    expect(value).toBe(token);
    expect(argv).toEqual(['/usr/bin/security', 'find-generic-password', '-s', 'nod-desktop-bridge', '-a', 'token', '-w']);
  });

  test('throws when the keychain item is missing', () => {
    expect(() => readToken(() => ({ exitCode: 44, stdout: '' }))).toThrow('TOKEN_UNAVAILABLE');
  });

  test('throws on a value that is not 43 base64url characters, without quoting it', () => {
    const wrong = 'not-the-right-length-secret';
    let message = '';
    try {
      readToken(() => ({ exitCode: 0, stdout: wrong }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('TOKEN_MALFORMED');
    expect(message).not.toContain(wrong);
    expect(() => readToken(() => ({ exitCode: 0, stdout: '+'.repeat(43) }))).toThrow('TOKEN_MALFORMED');
  });
});
