import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

/** One line per request. Never the typed text nor the content of a window: only these five fields exist. */
export type RequestLogEntry = { ts: string; op: string; bundle?: string; outcome: string; ms: number };

const MAX_BYTES = 5 * 1024 * 1024;

/** Appends a line to the log; beyond 5 MB, the old file becomes `.1` (a single generation, the previous `.1` is overwritten). */
export function appendRequestLog(path: string, entry: RequestLogEntry): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if (statSync(path).size > MAX_BYTES) renameSync(path, `${path}.1`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const { ts, op, bundle, outcome, ms } = entry;
  appendFileSync(path, JSON.stringify({ ts, op, bundle, outcome, ms }) + '\n', { mode: 0o600 });
}
