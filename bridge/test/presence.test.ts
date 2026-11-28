import { describe, expect, test } from 'bun:test';
import type { createClipboard } from '../src/clipboard';
import { PRESENCE_MEMBERS, createPresence } from '../src/presence';

type Clipboard = ReturnType<typeof createClipboard>;

function setup(idleSeconds: () => number = () => 12) {
  const events: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const clipboard: Clipboard = {
    save: async () => ({ dir: '/tmp/fake' }),
    write: async () => {},
    restore: async () => {},
  };
  const presence = createPresence({
    idleSeconds,
    clipboard,
    log: (event, data) => events.push({ event, data }),
  });
  return { presence, events, clipboard };
}

describe('createPresence', () => {
  test('ownPid is the pid of the current process', () => {
    expect(setup().presence.ownPid).toBe(process.pid);
  });

  test('show and hide only log an event and never throw', () => {
    const { presence, events } = setup();
    expect(() => presence.show({ anything: true })).not.toThrow();
    expect(() => presence.hide()).not.toThrow();
    expect(events.map((e) => e.event)).toEqual(['presence.show', 'presence.hide']);
  });

  test('focusSelf has no effect and logs nothing', () => {
    const { presence, events } = setup();
    expect(presence.focusSelf()).toBeUndefined();
    expect(events).toEqual([]);
  });

  test('every PRESENCE_MEMBERS entry resolves to a function or a number', () => {
    const { presence } = setup();
    for (const member of PRESENCE_MEMBERS) {
      const value = member.split('.').reduce<unknown>((target, key) => (target as Record<string, unknown>)[key], presence);
      expect(['function', 'number']).toContain(typeof value);
    }
  });

  test('idleSeconds delegates to the dependency', () => {
    expect(setup(() => 42).presence.idleSeconds()).toBe(42);
  });

  test('idleSeconds returns 0 when the dependency throws, so focus is never stolen', () => {
    const { presence } = setup(() => {
      throw new Error('ioreg failed');
    });
    expect(presence.idleSeconds()).toBe(0);
  });

  test('clipboard members call through to the injected clipboard', async () => {
    const { presence, clipboard } = setup();
    const saved = await presence.clipboard.save();
    expect(saved).toEqual({ dir: '/tmp/fake' });
    expect(presence.clipboard.write).toBe(clipboard.write);
    expect(presence.clipboard.restore).toBe(clipboard.restore);
  });
});
