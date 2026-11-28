import type { createClipboard } from './clipboard';

/** Members of the presence object read by the Nod helper (taken from computer-overlay.mjs on 2026-11-27). */
export const PRESENCE_MEMBERS = [
  'ownPid',
  'show',
  'hide',
  'focusSelf',
  'idleSeconds',
  'clipboard.save',
  'clipboard.write',
  'clipboard.restore',
] as const;

export type Presence = {
  ownPid: number;
  show(state: unknown): void;
  hide(): void;
  focusSelf(): void;
  idleSeconds(): number;
  clipboard: ReturnType<typeof createClipboard>;
};

export type PresenceDeps = {
  idleSeconds: () => number;
  clipboard: ReturnType<typeof createClipboard>;
  log: (event: string, data?: Record<string, unknown>) => void;
};

/** Presence without a UI: the overlay is a logged no-op, only idle time and the clipboard are real. */
export function createPresence(deps: PresenceDeps): Presence {
  return {
    ownPid: process.pid,
    show: (state) => {
      deps.log('presence.show', { state });
    },
    hide: () => {
      deps.log('presence.hide');
    },
    focusSelf: () => {},
    // When in doubt return 0: focus is never stolen.
    idleSeconds: () => {
      try {
        return deps.idleSeconds();
      } catch {
        return 0;
      }
    },
    clipboard: deps.clipboard,
  };
}
