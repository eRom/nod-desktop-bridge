import { describe, expect, test } from 'bun:test';
import { idleSeconds, parseHidIdleTime } from '../src/idle';

describe('parseHidIdleTime', () => {
  test('converts the nanosecond HIDIdleTime of a real ioreg line into seconds', () => {
    expect(parseHidIdleTime('    | |     "HIDIdleTime" = 136860416')).toBeCloseTo(0.136860416, 9);
  });

  test('throws when HIDIdleTime is absent', () => {
    expect(() => parseHidIdleTime('nothing')).toThrow('HIDIdleTime');
  });
});

describe('idleSeconds', () => {
  test('reads the real idle time from ioreg as a finite non-negative number', () => {
    const seconds = idleSeconds();
    expect(Number.isFinite(seconds)).toBe(true);
    expect(seconds).toBeGreaterThanOrEqual(0);
  });
});
