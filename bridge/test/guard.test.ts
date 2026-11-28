import { describe, expect, test } from 'bun:test';
import { checkRequest, LocalBlocklistError, type GuardContext, type RunningApp } from '../src/guard';

const ARTIFACT_BUNDLE = 'com.anthropic.claudefordesktop.artifact-app.example';
const apps: RunningApp[] = [
  { name: 'TextEdit', bundle: 'com.apple.TextEdit', pid: 101 },
  { name: 'Terminal', bundle: 'com.apple.Terminal', pid: 102 },
  { name: 'Éditeur de script', bundle: 'com.apple.ScriptEditor2', pid: 103 },
  { name: 'Safari', bundle: 'com.apple.Safari', pid: 104 },
  { name: 'Finder', bundle: 'com.apple.finder', pid: 105 },
  { name: 'Personal App', bundle: 'com.example.personal', pid: 106 },
  { name: 'Antigravity IDE', bundle: 'com.google.antigravity-ide', pid: 107 },
  { name: 'Phi', bundle: 'com.phibrowser.Mac', pid: 110 },
  { name: 'Artifact Example', bundle: ARTIFACT_BUNDLE, pid: 111 },
];
const installed = new Set([
  ...apps.map((app) => app.bundle),
  'com.apple.Spotlight',
  'com.apple.systempreferences',
]);
// Test snapshot: s8f3k2p9 comes from TextEdit, safari01 from Safari, termnl01 from Terminal.
const owners: Record<string, string[]> = {
  s8f3k2p9: ['com.apple.TextEdit'],
  safari01: ['com.apple.Safari'],
  termnl01: ['com.apple.Terminal'],
};
const makeCtx = (overrides: Partial<GuardContext> = {}): GuardContext => ({
  runningApps: async () => apps,
  isInstalledBundle: async (id) => installed.has(id),
  installedAppNames: async () => [],
  refOwner: (snapshotId) => owners[snapshotId],
  localBlockedApps: async () => [],
  ...overrides,
});
const ctx = makeCtx();

const ref = '@s8f3k2p9:e1';
const hex = 'a'.repeat(64);
const textareaControl = { role: 'textarea', name: '' };
const typeTextEdit = {
  op: 'type',
  app: 'TextEdit',
  ref: '@s8f3k2p9:e12',
  role: 'textarea',
  control: textareaControl,
  text: 'lait',
};

const denied = async (request: Record<string, unknown>) => {
  const verdict = await checkRequest(request, ctx);
  expect(verdict).toBeString();
  expect(verdict!.startsWith('POLICY_DENIED: ')).toBe(true);
  return verdict!;
};
const allowed = async (request: Record<string, unknown>) => {
  expect(await checkRequest(request, ctx)).toBeUndefined();
};

describe('checkRequest: blocked apps', () => {
  test('refuses a snapshot of Terminal', async () => {
    expect(await denied({ op: 'snapshot', app: 'Terminal' })).toBe(
      'POLICY_DENIED: The Mac bridge never lets Nod use com.apple.Terminal.',
    );
  });

  test('refuses a snapshot of Éditeur de script, resolved to com.apple.ScriptEditor2', async () => {
    expect(await denied({ op: 'snapshot', app: 'Éditeur de script' })).toContain(
      'com.apple.ScriptEditor2',
    );
  });

  test('refuses a press in Finder', async () => {
    await denied({
      op: 'press',
      app: 'Finder',
      ref,
      role: 'button',
      control: { role: 'button', name: 'x' },
    });
  });

  test('refuses a snapshot of a Claude desktop artifact app, with the resolved bundle in the reason', async () => {
    expect(await denied({ op: 'snapshot', app: 'Artifact Example' })).toBe(
      `POLICY_DENIED: The Mac bridge never lets Nod use ${ARTIFACT_BUNDLE}.`,
    );
  });

  test('refuses open of an artifact app bundle', async () => {
    const wide = makeCtx({ isInstalledBundle: async () => true });
    expect(await checkRequest({ op: 'open', bundle: ARTIFACT_BUNDLE }, wide)).toBe(
      `POLICY_DENIED: The Mac bridge never lets Nod use ${ARTIFACT_BUNDLE}.`,
    );
  });

  test('keeps no personal app in the built-in rules: a personal app is allowed without a local entry', async () => {
    await allowed({ op: 'snapshot', app: 'Personal App' });
  });

  test('refuses opening Spotlight', async () => {
    await denied({ op: 'open', bundle: 'com.apple.Spotlight', app: 'Spotlight' });
  });

  test('refuses locating Terminal by bundle', async () => {
    await denied({ op: 'locate', bundle: 'com.apple.Terminal' });
  });

  test('matches bundle ids case-insensitively', async () => {
    await denied({ op: 'open', bundle: 'COM.APPLE.TERMINAL', app: 'Terminal' });
  });
});

describe('checkRequest: shell-capable apps outside the Nod blocklist', () => {
  test('refuses open, snapshot and type on Antigravity IDE', async () => {
    const bundle = 'com.google.antigravity-ide';
    expect(await denied({ op: 'open', bundle, app: 'Antigravity IDE' })).toBe(
      `POLICY_DENIED: The Mac bridge never lets Nod use ${bundle}.`,
    );
    await denied({ op: 'snapshot', app: 'Antigravity IDE' });
    await denied({ op: 'snapshot', pid: 107 });
    await denied({ ...typeTextEdit, app: 'Antigravity IDE' });
  });

  // One line per category added to bridgeBlockedApps, with bundles actually found on this Mac and their families.
  const categories: Record<string, string[]> = {
    'AI agent app': ['com.google.antigravity', 'com.google.antigravity-ide', 'com.anthropic.claudefordesktop', 'com.anthropic.claudefordesktop.assistant', 'ai.opencode.desktop', 'com.anysphere.sand', 'com.openai.codex'],
    'VM or container manager': ['dev.kdrag0n.MacVirt', 'com.utmapp.UTM', 'com.github.cirruslabs.tart', 'com.vmware.fusion', 'dev.wouter.davit'],
    'remote desktop or shell client': ['com.philandro.anydesk', 'com.apple.ScreenSharing', 'com.moonlight-stream.Moonlight', 'com.termius-dmg.mac'],
  };
  for (const [category, bundles] of Object.entries(categories)) {
    for (const bundle of bundles) {
      test(`refuses open of ${bundle} (${category})`, async () => {
        const wide = makeCtx({ isInstalledBundle: async () => true });
        expect(await checkRequest({ op: 'open', bundle }, wide)).toBe(`POLICY_DENIED: The Mac bridge never lets Nod use ${bundle}.`);
      });
    }
  }

  test('keeps allowing TextEdit, the app the whole feature exists for', async () => {
    await allowed({ op: 'snapshot', app: 'TextEdit' });
    await allowed(typeTextEdit);
  });
});

describe('checkRequest: view-only apps', () => {
  test('refuses a press in Safari', async () => {
    expect(
      await denied({
        op: 'press',
        app: 'Safari',
        ref,
        control: { role: 'button', name: 'x' },
      }),
    ).toBe('POLICY_DENIED: com.apple.Safari is view-only on this Mac.');
  });

  test('allows a snapshot of Safari', async () => {
    await allowed({ op: 'snapshot', app: 'Safari' });
  });

  test('allows opening Safari', async () => {
    await allowed({ op: 'open', bundle: 'com.apple.Safari', app: 'Safari' });
  });
});

describe('checkRequest: target resolution', () => {
  test('refuses an app absent from the running list', async () => {
    expect(await denied({ op: 'snapshot', app: 'Inconnue' })).toBe(
      'POLICY_DENIED: The Mac bridge cannot identify the app Inconnue.',
    );
  });

  test('refuses a snapshot by pid alone (Terminal)', async () => {
    await denied({ op: 'snapshot', pid: 102 });
  });

  test('resolves a pid to the bundle of that running app (Terminal)', async () => {
    expect(await denied({ op: 'snapshot', app: 'TextEdit', pid: 102 })).toContain(
      'com.apple.Terminal',
    );
  });

  test('refuses a pid absent from the running list', async () => {
    await denied({ op: 'snapshot', app: 'TextEdit', pid: 999 });
  });

  test('refuses a bundle that is not a string (number, object) with the exact reason', async () => {
    expect(await denied({ op: 'snapshot', app: 'TextEdit', bundle: 42 })).toBe('POLICY_DENIED: The Mac bridge cannot identify the app 42.');
    expect(await denied({ op: 'snapshot', app: 'TextEdit', bundle: { id: 'com.apple.Terminal' } })).toBe('POLICY_DENIED: The Mac bridge cannot identify the app [object Object].');
  });

  test('refuses a snapshot without app', async () => {
    await denied({ op: 'snapshot', bundle: 'com.apple.TextEdit' });
  });

  test('refuses a name that matches one blocked bundle among several running apps', async () => {
    const twins: RunningApp[] = [
      { name: 'Twin', bundle: 'com.example.safe', pid: 1 },
      { name: 'Twin', bundle: 'com.apple.Terminal', pid: 2 },
    ];
    const verdict = await checkRequest(
      { op: 'snapshot', app: 'Twin' },
      makeCtx({ runningApps: async () => twins }),
    );
    expect(verdict).toContain('com.apple.Terminal');
  });
});

describe('checkRequest: union of candidate bundles', () => {
  test('refuses a safe bundle paired with the name of a blocked running app', async () => {
    await denied({ op: 'snapshot', bundle: 'com.apple.TextEdit', app: 'Terminal' });
  });

  test('refuses a safe bundle paired with the pid of a blocked running app', async () => {
    await denied({ op: 'snapshot', bundle: 'com.apple.TextEdit', app: 'TextEdit', pid: 102 });
  });

  test('refuses a press when the name resolves to a view-only app despite a safe bundle', async () => {
    await denied({
      op: 'press',
      bundle: 'com.apple.TextEdit',
      app: 'Safari',
      ref,
      control: { role: 'button', name: 'x' },
    });
  });

  test('lets the bundle alone decide on open when the app is not running', async () => {
    const none = makeCtx({ runningApps: async () => [] as RunningApp[] });
    expect(
      await checkRequest({ op: 'open', bundle: 'com.apple.TextEdit', app: 'TextEdit' }, none),
    ).toBeUndefined();
    expect(
      await checkRequest({ op: 'open', bundle: 'com.apple.Terminal', app: 'Terminal' }, none),
    ).toContain('com.apple.Terminal');
  });
});

describe('checkRequest: open and locate need an installed bundle id', () => {
  const none = makeCtx({ runningApps: async () => [] as RunningApp[] });
  const cannotIdentify = (what: string) =>
    `POLICY_DENIED: The Mac bridge cannot identify the app ${what}.`;

  for (const bundle of [
    'Terminal',
    'Terminal.app',
    '/System/Applications/Utilities/Terminal.app',
    'Script Editor',
    'System Settings',
    'Artifact Example',
  ]) {
    test(`refuses open with the app name or path "${bundle}" as bundle`, async () => {
      expect(await checkRequest({ op: 'open', bundle }, none)).toBe(cannotIdentify(bundle));
    });
  }

  test('refuses locate with an app name as bundle', async () => {
    expect(await checkRequest({ op: 'locate', bundle: 'Terminal' }, none)).toBe(
      cannotIdentify('Terminal'),
    );
  });

  test('refuses open without bundle', async () => {
    await denied({ op: 'open', app: 'TextEdit' });
  });

  test('refuses open of a well-shaped bundle id that is not installed', async () => {
    expect(await checkRequest({ op: 'open', bundle: 'com.example.ghost' }, none)).toBe(
      cannotIdentify('com.example.ghost'),
    );
  });

  test('asks the installed check with the exact bundle id', async () => {
    const asked: string[] = [];
    const spy = makeCtx({
      isInstalledBundle: async (id) => {
        asked.push(id);
        return true;
      },
    });
    expect(await checkRequest({ op: 'open', bundle: 'com.apple.TextEdit' }, spy)).toBeUndefined();
    expect(asked).toEqual(['com.apple.TextEdit']);
  });

  test('still applies the blocked rules to an installed bundle id', async () => {
    await denied({ op: 'open', bundle: 'com.apple.systempreferences' });
  });

  test('ignores a safe app name next to a blocked bundle', async () => {
    await denied({ op: 'open', bundle: 'com.apple.Terminal', app: 'TextEdit' });
  });
});

describe('checkRequest: the app name is resolved like agent-desktop does', () => {
  test('refuses snapshot with a safe bundle and a lowercase blocked app name', async () => {
    await denied({ op: 'snapshot', bundle: 'com.apple.TextEdit', app: 'terminal' });
  });

  test('refuses snapshot with a safe bundle and a blocked bundle id as app', async () => {
    await denied({ op: 'snapshot', bundle: 'com.apple.TextEdit', app: 'com.apple.Terminal' });
  });

  test('refuses type with a safe bundle and a lowercase blocked app name', async () => {
    await denied({ ...typeTextEdit, bundle: 'com.apple.TextEdit', app: 'terminal' });
  });

  test('refuses key with a safe bundle and a lowercase blocked app name', async () => {
    await denied({
      op: 'key',
      bundle: 'com.apple.TextEdit',
      app: 'terminal',
      keys: 'return',
      expected: hex,
    });
  });

  test('refuses snapshot with a lowercase blocked app name alone', async () => {
    await denied({ op: 'snapshot', app: 'terminal' });
  });

  test('refuses snapshot with a safe bundle and a pid that is not running', async () => {
    await denied({ op: 'snapshot', bundle: 'com.apple.TextEdit', app: 'TextEdit', pid: 999 });
  });

  test('allows an app name differing only by case and Unicode normalisation', async () => {
    const decomposed: RunningApp[] = [
      { name: 'E\u0301diteur', bundle: 'com.example.editor', pid: 7 },
    ];
    expect(
      await checkRequest(
        { op: 'snapshot', app: '\u00c9DITEUR' },
        makeCtx({ runningApps: async () => decomposed }),
      ),
    ).toBeUndefined();
  });

  test('allows a snapshot addressed by bundle id as app', async () => {
    await allowed({ op: 'snapshot', app: 'com.apple.textedit' });
  });
});

describe('checkRequest: the ref must belong to the targeted app', () => {
  const press = (overrides: Record<string, unknown>) => ({
    op: 'press',
    app: 'TextEdit',
    ref,
    control: { role: 'button', name: 'Save' },
    ...overrides,
  });

  test('refuses a ref whose snapshot the bridge never saw', async () => {
    expect(await denied(press({ ref: '@unseen99:e1' }))).toBe(
      'POLICY_DENIED: The Mac bridge did not see the snapshot of this ref.',
    );
  });

  test('refuses a ref taken from a view-only app (Safari) sent with app TextEdit', async () => {
    expect(await denied(press({ ref: '@safari01:e1' }))).toBe(
      'POLICY_DENIED: com.apple.Safari is view-only on this Mac.',
    );
  });

  test('refuses a ref taken from a blocked app (Terminal) sent with app TextEdit', async () => {
    await denied(press({ ref: '@termnl01:e1' }));
  });

  test('refuses a ref owned by another, harmless app', async () => {
    const other = makeCtx({ refOwner: () => ['com.example.other'] });
    expect(await checkRequest(press({}), other)).toBe(
      'POLICY_DENIED: This ref belongs to another app.',
    );
  });

  test('allows a ref whose owners intersect the targeted app, ignoring case', async () => {
    const mixedCase = makeCtx({ refOwner: () => ['COM.APPLE.TEXTEDIT'] });
    expect(await checkRequest(press({}), mixedCase)).toBeUndefined();
  });

  for (const op of ['focus', 'select', 'set_value', 'type']) {
    test(`checks the ref owner for ${op}`, async () => {
      await denied(press({ op, ref: '@safari01:e1' }));
    });
  }
});

describe('checkRequest: system menu items', () => {
  const menuPress = (role: string, name: string) => ({
    op: 'press',
    app: 'TextEdit',
    ref,
    role,
    control: { role, name },
  });

  test('refuses pressing the System Settings item of the Apple menu', async () => {
    expect(await denied(menuPress('menu_item', 'System Settings…'))).toBe(
      'POLICY_DENIED: System Settings… is a system menu item.',
    );
  });

  test('refuses Shut Down, ignoring case and surrounding spaces', async () => {
    await denied(menuPress('MenuItem', '  shut down...  '));
  });

  test('allows an ordinary menu item', async () => {
    await allowed(menuPress('menu_item', 'Save'));
  });

  test('allows a button that happens to be named like a system menu item', async () => {
    await allowed(menuPress('button', 'Sleep'));
  });
});

describe('checkRequest: targeted ops', () => {
  test('allows a checked type in TextEdit', async () => {
    await allowed(typeTextEdit);
  });

  test('allows the same type with the Nod 0.10.2 bundle form', async () => {
    await allowed({ ...typeTextEdit, bundle: 'com.apple.TextEdit' });
  });

  test('refuses the same type without control', async () => {
    const { control: _control, ...withoutControl } = typeTextEdit;
    expect(await denied(withoutControl)).toBe(
      'POLICY_DENIED: This step is missing its checked control.',
    );
  });

  test('refuses a type whose control has a non-string name', async () => {
    await denied({ ...typeTextEdit, control: { role: 'textarea', name: 3 } });
  });

  test('refuses a type without a well-formed ref', async () => {
    await denied({ ...typeTextEdit, ref: 'e12' });
  });
});

describe('checkRequest: key', () => {
  test('refuses cmd+space', async () => {
    expect(await denied({ op: 'key', app: 'TextEdit', keys: 'cmd+space', expected: hex })).toBe(
      'POLICY_DENIED: cmd+space is a system shortcut.',
    );
  });

  test('refuses Command+Space (normalised)', async () => {
    await denied({ op: 'key', app: 'TextEdit', keys: 'Command+Space', expected: hex });
  });

  test('allows cmd+n', async () => {
    await allowed({ op: 'key', app: 'TextEdit', keys: 'cmd+n', expected: hex });
  });

  test('refuses cmd+n without expected', async () => {
    await denied({ op: 'key', app: 'TextEdit', keys: 'cmd+n' });
  });

  test('refuses cmd+n with an expected that is not 64 hex characters', async () => {
    await denied({ op: 'key', app: 'TextEdit', keys: 'cmd+n', expected: 'abc' });
  });
});

describe('checkRequest: ops', () => {
  test('refuses an unknown op', async () => {
    expect(await denied({ op: 'shell' })).toBe(
      'POLICY_DENIED: The Mac bridge does not know the step shell.',
    );
  });

  test('refuses a request without op', async () => {
    await denied({});
  });

  test('allows apps', async () => {
    await allowed({ op: 'apps' });
  });

  test('allows permissions', async () => {
    await allowed({ op: 'permissions' });
  });

  test('allows cancel', async () => {
    await allowed({ op: 'cancel' });
  });

  test('allows cancel with a step', async () => {
    await allowed({ op: 'cancel', step: 'x' });
  });

  test('allows requesting the screen permission', async () => {
    await allowed({ op: 'request', which: 'screen' });
  });

  test('refuses requesting the microphone permission', async () => {
    await denied({ op: 'request', which: 'microphone' });
  });

  test('allows locating TextEdit by bundle', async () => {
    await allowed({ op: 'locate', bundle: 'com.apple.TextEdit' });
  });
});

describe('checkRequest: the helper acts on the bundle when it is present (nod-v0.10.3)', () => {
  const press = (app: string, bundle: string) => ({
    op: 'press',
    app,
    bundle,
    ref,
    role: 'button',
    control: { role: 'button', name: 'x' },
  });

  test('refuses a snapshot of a safe app name paired with the bundle of Terminal', async () => {
    expect(await denied({ op: 'snapshot', app: 'TextEdit', bundle: 'com.apple.Terminal' })).toBe(
      'POLICY_DENIED: The Mac bridge never lets Nod use com.apple.Terminal.',
    );
  });

  test('refuses a press on Terminal paired with a safe bundle', async () => {
    expect(await denied(press('Terminal', 'com.apple.TextEdit'))).toBe(
      'POLICY_DENIED: The Mac bridge never lets Nod use com.apple.Terminal.',
    );
  });

  test('refuses an acting step on a safe app name paired with the bundle of a view-only browser', async () => {
    const reason = 'POLICY_DENIED: com.apple.Safari is view-only on this Mac.';
    expect(await denied(press('TextEdit', 'com.apple.Safari'))).toBe(reason);
    expect(await denied({ ...typeTextEdit, bundle: 'com.apple.Safari' })).toBe(reason);
  });

  test('refuses a snapshot of a safe app name paired with the name of a blocked running app as bundle', async () => {
    for (const bundle of ['Terminal', 'terminal'])
      expect(await denied({ op: 'snapshot', app: 'TextEdit', bundle })).toBe(
        'POLICY_DENIED: The Mac bridge never lets Nod use com.apple.Terminal.',
      );
  });

  test('refuses a step whose bundle is not a running app, since the helper would target it', async () => {
    const reason = 'POLICY_DENIED: The Mac bridge cannot identify the app com.example.ghost.';
    expect(await denied({ op: 'snapshot', app: 'TextEdit', bundle: 'com.example.ghost' })).toBe(reason);
    expect(await denied({ op: 'windows', app: 'TextEdit', bundle: 'com.example.ghost', pid: 101 })).toBe(reason);
  });

  test('refuses windows of a safe app name paired with the bundle of Terminal', async () => {
    expect(await denied({ op: 'windows', app: 'TextEdit', bundle: 'com.apple.Terminal', pid: 101 })).toBe(
      'POLICY_DENIED: The Mac bridge never lets Nod use com.apple.Terminal.',
    );
  });

  test('allows windows when name, bundle and pid agree on a running app', async () => {
    await allowed({ op: 'windows', app: 'TextEdit', bundle: 'com.apple.TextEdit', pid: 101 });
  });

  test('allows a bundle written with another case when it names the same running app', async () => {
    await allowed({ op: 'snapshot', app: 'TextEdit', bundle: 'COM.APPLE.TEXTEDIT' });
  });

  test('refuses a bundle that is the display name of a running app matching a bare-name rule', async () => {
    const kitty = makeCtx({
      runningApps: async () => [...apps, { name: 'kitty', bundle: 'org.example.k', pid: 110 }],
    });
    for (const bundle of ['kitty', 'KITTY']) {
      expect(await checkRequest({ op: 'snapshot', app: 'TextEdit', bundle }, kitty)).toBe(
        `POLICY_DENIED: The Mac bridge never lets Nod use ${bundle}.`,
      );
    }
  });

  test('lets the keepFocus flag of a type step pass through', async () => {
    await allowed({ ...typeTextEdit, bundle: 'com.apple.TextEdit', keepFocus: true });
  });
});

describe('checkRequest: Thunderbird is no longer view-only (nod-v0.10.3)', () => {
  const press = (app: string) => ({ op: 'press', app, ref, role: 'button', control: { role: 'button', name: 'x' } });
  const withMozilla = makeCtx({
    runningApps: async () => [
      ...apps,
      { name: 'Thunderbird', bundle: 'org.mozilla.thunderbird', pid: 108 },
      { name: 'Firefox', bundle: 'org.mozilla.firefox', pid: 109 },
    ],
    refOwner: (snapshotId) => (snapshotId === 's8f3k2p9' ? ['org.mozilla.thunderbird'] : undefined),
  });

  test('allows an acting step on Thunderbird', async () => {
    expect(await checkRequest(press('Thunderbird'), withMozilla)).toBeUndefined();
  });

  test('still refuses an acting step on Firefox', async () => {
    expect(await checkRequest(press('Firefox'), withMozilla)).toContain('is view-only on this Mac');
  });
});

describe('checkRequest: Phi is view-only like the other browsers', () => {
  const viewOnly = 'POLICY_DENIED: com.phibrowser.Mac is view-only on this Mac.';
  const control = { role: 'button', name: 'x' };

  test('allows a snapshot of Phi', async () => {
    await allowed({ op: 'snapshot', app: 'Phi' });
  });

  test('refuses press, type and key on Phi with the view-only reason', async () => {
    expect(await denied({ op: 'press', app: 'Phi', ref, control })).toBe(viewOnly);
    expect(await denied({ ...typeTextEdit, app: 'Phi' })).toBe(viewOnly);
    expect(await denied({ op: 'key', app: 'Phi', keys: 'return', expected: hex })).toBe(viewOnly);
  });

  test('refuses a press sent with app TextEdit on a ref owned by Phi', async () => {
    const owned = makeCtx({ refOwner: () => ['com.phibrowser.Mac'] });
    expect(await checkRequest({ op: 'press', app: 'TextEdit', ref, control }, owned)).toBe(viewOnly);
  });
});

describe('checkRequest: the local blocklist', () => {
  const personal = makeCtx({ localBlockedApps: async () => ['com.example.personal', 'Some Other App'] });
  const reason = (id: string) => `POLICY_DENIED: ${id} is on this Mac's local blocklist.`;
  const control = { role: 'button', name: 'x' };

  test('an entry by bundle id refuses a snapshot, with the candidate id in the reason', async () => {
    expect(await checkRequest({ op: 'snapshot', app: 'Personal App' }, personal)).toBe(reason('com.example.personal'));
  });

  test('an entry by app name refuses a snapshot found by bundle id', async () => {
    const byName = makeCtx({ localBlockedApps: async () => ['Personal App'] });
    expect(await checkRequest({ op: 'snapshot', app: 'com.example.personal' }, byName)).toBe(reason('Personal App'));
    expect(await checkRequest({ op: 'snapshot', app: 'TextEdit', pid: 106 }, byName)).toBe(reason('Personal App'));
    expect(await checkRequest({ op: 'snapshot', app: 'TextEdit', bundle: 'com.example.personal' }, byName)).toBe(reason('Personal App'));
  });

  test('case and Unicode normalisation variants of an entry still match', async () => {
    const variants = makeCtx({
      runningApps: async () => [{ name: 'E\u0301diteur', bundle: 'com.example.editor', pid: 7 }],
      localBlockedApps: async () => ['\u00c9DITEUR'],
    });
    expect(await checkRequest({ op: 'snapshot', app: 'éditeur' }, variants)).toBe(reason('éditeur'));
    const upper = makeCtx({ localBlockedApps: async () => ['COM.EXAMPLE.PERSONAL'] });
    expect(await checkRequest({ op: 'snapshot', app: 'Personal App' }, upper)).toBe(reason('com.example.personal'));
  });

  test('refuses open and locate of an entry by bundle id', async () => {
    const wide = makeCtx({ isInstalledBundle: async () => true, localBlockedApps: async () => ['com.example.personal'] });
    expect(await checkRequest({ op: 'open', bundle: 'com.example.personal' }, wide)).toBe(reason('com.example.personal'));
    expect(await checkRequest({ op: 'locate', bundle: 'com.example.personal' }, wide)).toBe(reason('com.example.personal'));
  });

  describe('an entry by app name on open and locate', () => {
    const byName = { localBlockedApps: async () => ['Personal App'] };
    const open = { op: 'open', bundle: 'com.example.personal' };

    test('blocks open by bundle of a running app, resolved to its name', async () => {
      const running = makeCtx({ ...byName, isInstalledBundle: async () => true });
      expect(await checkRequest(open, running)).toBe(reason('Personal App'));
    });

    test('blocks open by bundle of an app that is not running, through the installed .app name', async () => {
      const idle = makeCtx({
        ...byName,
        runningApps: async () => [] as RunningApp[],
        isInstalledBundle: async () => true,
        installedAppNames: async (id) => (id === 'com.example.personal' ? ['Personal App'] : []),
      });
      expect(await checkRequest(open, idle)).toBe(reason('Personal App'));
    });

    test('blocks locate that carries the app name, even for a bundle that matches nothing else', async () => {
      const idle = makeCtx({ ...byName, runningApps: async () => [] as RunningApp[], isInstalledBundle: async () => true });
      expect(await checkRequest({ op: 'locate', bundle: 'com.apple.TextEdit', app: 'Personal App' }, idle)).toBe(reason('Personal App'));
    });

    test('matches whatever the case and Unicode normalisation of the name', async () => {
      const idle = makeCtx({
        localBlockedApps: async () => ['\u00c9DITEUR'],
        runningApps: async () => [] as RunningApp[],
        isInstalledBundle: async () => true,
        installedAppNames: async () => ['E\u0301diteur'],
      });
      expect(await checkRequest({ op: 'open', bundle: 'com.example.editor' }, idle)).toBe(reason('E\u0301diteur'));
    });

    test('still opens an unrelated bundle', async () => {
      const running = makeCtx({ ...byName, isInstalledBundle: async () => true });
      expect(await checkRequest({ op: 'open', bundle: 'com.apple.TextEdit' }, running)).toBeUndefined();
    });

    test('rejects (so the server refuses) when the installed name lookup fails', async () => {
      const failing = makeCtx({
        ...byName,
        isInstalledBundle: async () => true,
        installedAppNames: async () => {
          throw new Error('MDFIND_FAILED: exit 1');
        },
      });
      await expect(checkRequest(open, failing)).rejects.toThrow('MDFIND_FAILED');
    });
  });

  test('refuses a press sent with app TextEdit on a ref owned by an entry', async () => {
    const owned = makeCtx({ localBlockedApps: async () => ['com.example.personal'], refOwner: () => ['com.example.personal'] });
    expect(await checkRequest({ op: 'press', app: 'TextEdit', ref, control }, owned)).toBe(reason('com.example.personal'));
  });

  test('an entry blocks the app addressed by pid alone alongside a safe name', async () => {
    expect(await checkRequest({ op: 'snapshot', app: 'TextEdit', pid: 106 }, personal)).toBe(reason('com.example.personal'));
  });

  test('leaves other apps alone', async () => {
    expect(await checkRequest({ op: 'snapshot', app: 'TextEdit' }, personal)).toBeUndefined();
  });

  const unreadable = makeCtx({
    localBlockedApps: async () => {
      throw new LocalBlocklistError('/some/blocked-apps.txt', 'EACCES');
    },
  });

  test('an entry by app name refuses a press on a ref owned by that app', async () => {
    const byName = makeCtx({ localBlockedApps: async () => ['Personal App'], refOwner: () => ['com.example.personal'] });
    expect(await checkRequest({ op: 'press', app: 'Personal App', ref, control }, byName)).toBe(reason('Personal App'));
    expect(await checkRequest({ op: 'press', app: 'com.example.personal', ref, control }, byName)).toBe(reason('Personal App'));
    // Driven from another app, the same ref stays refused: it belongs to another app.
    expect(await checkRequest({ op: 'press', app: 'TextEdit', ref, control }, byName)).toBe('POLICY_DENIED: This ref belongs to another app.');
  });

  test('an unreadable list refuses every targeted op with the path in the reason', async () => {
    const expected = 'POLICY_DENIED: The Mac bridge could not read its local blocklist (/some/blocked-apps.txt).';
    expect(await checkRequest({ op: 'snapshot', app: 'TextEdit' }, unreadable)).toBe(expected);
    expect(await checkRequest({ op: 'open', bundle: 'com.apple.TextEdit' }, unreadable)).toBe(expected);
    expect(await checkRequest(typeTextEdit, unreadable)).toBe(expected);
  });

  test('a context that throws something else than LocalBlocklistError still refuses targeted ops', async () => {
    const broken = makeCtx({
      localBlockedApps: async () => {
        throw new Error('boom');
      },
    });
    expect(await checkRequest({ op: 'snapshot', app: 'TextEdit' }, broken)).toBe(
      'POLICY_DENIED: The Mac bridge could not read its local blocklist (unknown path).',
    );
  });

  test('an unreadable list keeps apps, permissions, request and cancel working', async () => {
    for (const request of [{ op: 'apps' }, { op: 'permissions' }, { op: 'request', which: 'screen' }, { op: 'cancel' }]) {
      expect(await checkRequest(request, unreadable)).toBeUndefined();
    }
  });
});
