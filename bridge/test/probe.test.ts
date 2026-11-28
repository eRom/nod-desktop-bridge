import { describe, expect, test } from 'bun:test';
import { buildProbeLine, runWithTimeout, type ProbeDeps, type ProbeRunResult } from '../src/probe';

const SECRET = 'fake-token-for-probe-tests-NOT-A-SECRET';

type Overrides = Partial<ProbeDeps> & { security?: (cmd: string[]) => ProbeRunResult | Promise<ProbeRunResult> };

/** Healthy dependencies by default; each test breaks only one. */
function makeDeps(overrides: Overrides = {}): ProbeDeps {
  const { security, ...rest } = overrides;
  const calls: string[][] = [];
  const deps: ProbeDeps = {
    binDir: '/fake/bin',
    version: '9.9.9',
    pid: 4242,
    execPath: '/fake/app/nod-desktop-bridge',
    now: () => new Date('2026-11-27T10:00:00.000Z'),
    fileExists: () => true,
    run: async (cmd) => {
      calls.push(cmd);
      if (cmd[0] === '/usr/bin/security') {
        return security ? security(cmd) : { exitCode: 0, stdout: SECRET + '\n', stderr: '' };
      }
      return { exitCode: 0, stdout: JSON.stringify({ accessibility: 'granted', screenRecording: 'granted' }), stderr: '' };
    },
    idleSeconds: () => 12.5,
    clipboard: {
      save: async () => ({ dir: '/fake/tmp/clip-1' }),
      write: async () => {},
      restore: async () => {},
    },
    readClipboardTypes: () => [['public.utf8-plain-text']],
    ...rest,
  };
  (deps as ProbeDeps & { calls: string[][] }).calls = calls;
  return deps;
}

describe('buildProbeLine', () => {
  test('reports every field when everything works', async () => {
    const line = await buildProbeLine(makeDeps());
    expect(line).toEqual({
      ts: '2026-11-27T10:00:00.000Z',
      pid: 4242,
      execPath: '/fake/app/nod-desktop-bridge',
      version: '9.9.9',
      permissions: { accessibility: 'granted', screenRecording: 'granted' },
      idleSeconds: 12.5,
      clipboardRoundTrip: 'ok',
      tokenRead: 'ok',
    });
  });

  test('runs agent-desktop from binDir and security with the exact keychain query', async () => {
    const deps = makeDeps();
    await buildProbeLine(deps);
    const calls = (deps as ProbeDeps & { calls: string[][] }).calls;
    expect(calls).toContainEqual(['/fake/bin/agent-desktop', 'permissions']);
    expect(calls).toContainEqual(['/usr/bin/security', 'find-generic-password', '-s', 'nod-desktop-bridge', '-a', 'token', '-w']);
  });

  test('never lets the token value reach the line', async () => {
    const line = await buildProbeLine(makeDeps());
    expect(JSON.stringify(line)).not.toContain(SECRET);
  });

  test('never lets the token value reach the line when security fails with output', async () => {
    const line = await buildProbeLine(makeDeps({ security: () => ({ exitCode: 51, stdout: SECRET, stderr: SECRET }) }));
    expect(JSON.stringify(line)).not.toContain(SECRET);
  });

  describe('permissions', () => {
    test('carries AGENT_DESKTOP_MISSING when agent-desktop is absent', async () => {
      const line = await buildProbeLine(makeDeps({ fileExists: (path) => !path.endsWith('/agent-desktop') }));
      expect(line.permissions).toEqual({ error: 'AGENT_DESKTOP_MISSING' });
    });

    test('carries AGENT_DESKTOP_MISSING when only the macos helper is absent', async () => {
      const line = await buildProbeLine(makeDeps({ fileExists: (path) => !path.endsWith('/agent-desktop-macos-helper') }));
      expect(line.permissions).toEqual({ error: 'AGENT_DESKTOP_MISSING' });
    });

    test('keeps the raw output when stdout is not JSON', async () => {
      const line = await buildProbeLine(
        makeDeps({ run: async (cmd) => (cmd[0] === '/usr/bin/security' ? { exitCode: 0, stdout: '', stderr: '' } : { exitCode: 0, stdout: 'accessibility: granted', stderr: '' }) }),
      );
      expect(line.permissions).toEqual({ exitCode: 0, output: 'accessibility: granted' });
    });

    test('reports the exit code and stderr when agent-desktop fails', async () => {
      const line = await buildProbeLine(
        makeDeps({ run: async (cmd) => (cmd[0] === '/usr/bin/security' ? { exitCode: 0, stdout: '', stderr: '' } : { exitCode: 3, stdout: '', stderr: 'boom' }) }),
      );
      expect(line.permissions).toEqual({ exitCode: 3, output: 'boom' });
    });

    test('carries AGENT_DESKTOP_TIMEOUT when agent-desktop hangs', async () => {
      const line = await buildProbeLine(
        makeDeps({ run: async (cmd) => (cmd[0] === '/usr/bin/security' ? { exitCode: 0, stdout: '', stderr: '' } : { exitCode: -1, stdout: '', stderr: '', timedOut: true }) }),
      );
      expect(line.permissions).toEqual({ error: 'AGENT_DESKTOP_TIMEOUT' });
    });

    test('carries AGENT_DESKTOP_SPAWN_FAILED when the spawn throws', async () => {
      const line = await buildProbeLine(
        makeDeps({
          run: async (cmd) => {
            if (cmd[0] === '/usr/bin/security') return { exitCode: 0, stdout: '', stderr: '' };
            throw new Error('spawn failed');
          },
        }),
      );
      expect(line.permissions).toEqual({ error: 'AGENT_DESKTOP_SPAWN_FAILED' });
      expect(line.tokenRead).toBe('ok');
    });
  });

  describe('idleSeconds', () => {
    test('carries an error code instead of throwing', async () => {
      const line = await buildProbeLine(
        makeDeps({
          idleSeconds: () => {
            throw new Error('ioreg exited with code 1');
          },
        }),
      );
      expect(line.idleSeconds).toEqual({ error: 'IDLE_FAILED' });
      expect(line.clipboardRoundTrip).toBe('ok');
    });
  });

  describe('clipboardRoundTrip', () => {
    test('writes the probe text between save and restore, in that order', async () => {
      const events: string[] = [];
      await buildProbeLine(
        makeDeps({
          clipboard: {
            save: async () => {
              events.push('save');
              return { dir: '/fake/tmp/clip-' + events.length };
            },
            write: async (text) => {
              events.push('write:' + text);
            },
            restore: async () => {
              events.push('restore');
            },
          },
        }),
      );
      expect(events.slice(0, 3)).toEqual(['save', 'write:nod probe', 'restore']);
    });

    test('cleans up the second snapshot too', async () => {
      const restored: string[] = [];
      let saves = 0;
      await buildProbeLine(
        makeDeps({
          clipboard: {
            save: async () => ({ dir: '/fake/tmp/clip-' + ++saves }),
            write: async () => {},
            restore: async (saved) => {
              restored.push(saved.dir);
            },
          },
        }),
      );
      expect(restored).toEqual(['/fake/tmp/clip-1', '/fake/tmp/clip-2']);
    });

    test('reports TYPES_MISMATCH when the second save lists other types', async () => {
      let reads = 0;
      const line = await buildProbeLine(makeDeps({ readClipboardTypes: () => (++reads === 1 ? [['public.png']] : [['public.utf8-plain-text']]) }));
      expect(line.clipboardRoundTrip).toBe('TYPES_MISMATCH');
    });

    test('ignores the order of types inside an item', async () => {
      let reads = 0;
      const line = await buildProbeLine(makeDeps({ readClipboardTypes: () => (++reads === 1 ? [['a', 'b']] : [['b', 'a']]) }));
      expect(line.clipboardRoundTrip).toBe('ok');
    });

    test('carries the error code of a failing save', async () => {
      const line = await buildProbeLine(
        makeDeps({
          clipboard: {
            save: async () => {
              throw new Error('PASTEBOARD_TOOL_FAILED: save exited with 1: nope');
            },
            write: async () => {},
            restore: async () => {},
          },
        }),
      );
      expect(line.clipboardRoundTrip).toBe('PASTEBOARD_TOOL_FAILED');
    });

    test('carries CLIPBOARD_FAILED when the error has no code', async () => {
      const line = await buildProbeLine(
        makeDeps({
          clipboard: {
            save: async () => {
              throw new Error('something odd happened');
            },
            write: async () => {},
            restore: async () => {},
          },
        }),
      );
      expect(line.clipboardRoundTrip).toBe('CLIPBOARD_FAILED');
    });

    test('still tries to restore the saved clipboard when write fails', async () => {
      const restored: string[] = [];
      const line = await buildProbeLine(
        makeDeps({
          clipboard: {
            save: async () => ({ dir: '/fake/tmp/clip-1' }),
            write: async () => {
              throw new Error('PASTEBOARD_TOOL_FAILED: write-text exited with 1: nope');
            },
            restore: async (saved) => {
              restored.push(saved.dir);
            },
          },
        }),
      );
      expect(line.clipboardRoundTrip).toBe('PASTEBOARD_TOOL_FAILED');
      expect(restored).toEqual(['/fake/tmp/clip-1']);
    });

    test('carries CLIPBOARD_TYPES_UNREADABLE when the snapshot manifest cannot be read', async () => {
      const line = await buildProbeLine(
        makeDeps({
          readClipboardTypes: () => {
            throw new Error('ENOENT');
          },
        }),
      );
      expect(line.clipboardRoundTrip).toBe('CLIPBOARD_TYPES_UNREADABLE');
    });
  });

  describe('tokenRead', () => {
    test('is missing when security exits 44 (item not found)', async () => {
      const line = await buildProbeLine(makeDeps({ security: () => ({ exitCode: 44, stdout: '', stderr: 'could not be found' }) }));
      expect(line.tokenRead).toBe('missing');
    });

    test('carries SECURITY_EXIT_<code> for another failure', async () => {
      const line = await buildProbeLine(makeDeps({ security: () => ({ exitCode: 36, stdout: '', stderr: 'denied' }) }));
      expect(line.tokenRead).toBe('SECURITY_EXIT_36');
    });

    test('carries SECURITY_TIMEOUT when the keychain prompt blocks', async () => {
      const line = await buildProbeLine(makeDeps({ security: () => ({ exitCode: -1, stdout: '', stderr: '', timedOut: true }) }));
      expect(line.tokenRead).toBe('SECURITY_TIMEOUT');
    });

    test('carries SECURITY_SPAWN_FAILED when the spawn throws', async () => {
      const line = await buildProbeLine(
        makeDeps({
          security: () => {
            throw new Error('spawn failed');
          },
        }),
      );
      expect(line.tokenRead).toBe('SECURITY_SPAWN_FAILED');
      expect(line.clipboardRoundTrip).toBe('ok');
    });
  });
});

describe('runWithTimeout', () => {
  test('returns the output and exit code of a command that finishes in time', async () => {
    const result = await runWithTimeout(['/bin/echo', 'hello'], { timeoutMs: 2000 });
    expect(result).toEqual({ exitCode: 0, stdout: 'hello\n', stderr: '', timedOut: false });
  });

  test('flags timedOut and returns promptly when the command outlives the timeout', async () => {
    const start = Date.now();
    const result = await runWithTimeout(['/bin/sleep', '5'], { timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  test('does not hang when the command ignores SIGTERM and a grandchild holds the pipes', async () => {
    const start = Date.now();
    const result = await runWithTimeout(['/bin/sh', '-c', 'trap "" TERM; /bin/sleep 5 & wait'], { timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});
