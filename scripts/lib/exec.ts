export type RunOptions = { stdin?: string; cwd?: string; env?: Record<string, string> };
export type RunResult = { exitCode: number; stdout: string; stderr: string };

/** Runs a command (argv, no shell) and returns its output; does not throw on a non-zero code. */
export async function run(cmd: string[], opts: RunOptions = {}): Promise<RunResult> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/** Error with a stable code: the message starts with the code, the `code` property carries it too. */
export function codedError(code: string, detail = ''): Error & { code: string } {
  return Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code });
}
