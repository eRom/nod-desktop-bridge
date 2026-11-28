import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentDesktopPin } from '../lib/agent-desktop-pin';

/** Verbatim copy of desktop/package.json at tag nod-v0.10.0 (a real artifact, not an invented shape). */
const REAL_PACKAGE = readFileSync(join(import.meta.dir, 'fixtures', 'nod-v0.10.0-desktop-package.json'), 'utf8');

describe('agentDesktopPin', () => {
  test('reads the pin from the real nod-v0.10.0 package.json', () => {
    expect(agentDesktopPin(REAL_PACKAGE)).toBe('1.3.1');
  });

  test('falls back to dependencies when devDependencies has no agent-desktop', () => {
    expect(agentDesktopPin(JSON.stringify({ dependencies: { 'agent-desktop': '2.0.0' } }))).toBe('2.0.0');
  });

  test('prefers devDependencies over dependencies', () => {
    expect(agentDesktopPin(JSON.stringify({ devDependencies: { 'agent-desktop': '1.3.1' }, dependencies: { 'agent-desktop': '2.0.0' } }))).toBe('1.3.1');
  });

  test('throws AGENT_DESKTOP_VERSION_MISSING when the dependency is absent', () => {
    expect(() => agentDesktopPin(JSON.stringify({ devDependencies: { electron: '44.9.3' } }))).toThrow(expect.objectContaining({ code: 'AGENT_DESKTOP_VERSION_MISSING' }));
    expect(() => agentDesktopPin('{}')).toThrow(expect.objectContaining({ code: 'AGENT_DESKTOP_VERSION_MISSING' }));
  });

  test.each(['^1.3.1', '~1.3.1', 'latest', '1.3', '1.3.1-beta.1', 'https://example.com/agent-desktop.tgz'])('throws AGENT_DESKTOP_VERSION_INVALID for %p', (value) => {
    expect(() => agentDesktopPin(JSON.stringify({ devDependencies: { 'agent-desktop': value } }))).toThrow(expect.objectContaining({ code: 'AGENT_DESKTOP_VERSION_INVALID' }));
  });

  test('throws AGENT_DESKTOP_VERSION_MISSING when the version is an empty string', () => {
    expect(() => agentDesktopPin(JSON.stringify({ devDependencies: { 'agent-desktop': '' } }))).toThrow(expect.objectContaining({ code: 'AGENT_DESKTOP_VERSION_MISSING' }));
  });

  test('throws on invalid JSON', () => {
    expect(() => agentDesktopPin('not json')).toThrow();
  });
});
