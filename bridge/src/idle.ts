/** Extracts HIDIdleTime (in nanoseconds) from the ioreg output and returns it in seconds. */
export function parseHidIdleTime(output: string): number {
  const match = /"HIDIdleTime" = (\d+)/.exec(output);
  if (!match) throw new Error('HIDIdleTime not found in ioreg output');
  return Number(match[1]) / 1e9;
}

/** Keyboard/mouse idle time in seconds. Synchronous: the helper calls it every 250 ms. */
export function idleSeconds(): number {
  const result = Bun.spawnSync(['/usr/sbin/ioreg', '-c', 'IOHIDSystem', '-d', '4']);
  if (result.exitCode !== 0) throw new Error(`ioreg exited with code ${result.exitCode}`);
  return parseHidIdleTime(result.stdout.toString());
}
