import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendRequestLog, type RequestLogEntry } from '../src/request-log';

const root = mkdtempSync(join(tmpdir(), 'nod-request-log-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const entry = (outcome: string): RequestLogEntry => ({ ts: '2026-11-27T10:00:00.000Z', op: 'snapshot', bundle: 'com.apple.TextEdit', outcome, ms: 12 });

describe('appendRequestLog', () => {
  test('creates the folder and appends one JSON line per entry', () => {
    const path = join(root, 'logs', 'requests.jsonl');
    appendRequestLog(path, entry('ok'));
    appendRequestLog(path, entry('STALE_REF'));
    const lines = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(lines).toEqual([entry('ok'), entry('STALE_REF')]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test('writes only the five known fields', () => {
    const path = join(root, 'fields.jsonl');
    appendRequestLog(path, { ...entry('ok'), text: 'lait-secret' } as RequestLogEntry);
    expect(readFileSync(path, 'utf8')).not.toContain('lait-secret');
  });

  test('rotates once to .1 past 5 MB and overwrites an older .1', () => {
    const path = join(root, 'rotate.jsonl');
    writeFileSync(path, 'x'.repeat(5 * 1024 * 1024 + 1));
    writeFileSync(path + '.1', 'older generation');
    appendRequestLog(path, entry('ok'));
    expect(readFileSync(path + '.1', 'utf8')).toBe('x'.repeat(5 * 1024 * 1024 + 1));
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(existsSync(path + '.2')).toBe(false);
  });

  test('does not rotate below the limit', () => {
    const path = join(root, 'small.jsonl');
    writeFileSync(path, 'x'.repeat(1000) + '\n');
    appendRequestLog(path, entry('ok'));
    expect(existsSync(path + '.1')).toBe(false);
  });
});
