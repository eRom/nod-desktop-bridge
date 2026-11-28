import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contractGaps, inspectHelperSource } from '../src/helper-contract';

const header = `import { readFile } from 'node:fs/promises';
export function createComputerHelper({ binary, helper, home, presence, platform = process.platform }) {
  return { run: () => presence.ownPid };
}`;

describe('inspectHelperSource', () => {
  test('lists static imports, side-effect imports, re-exports and dynamic imports', () => {
    const source = `import { a,
  b } from 'node:fs/promises';
import x from "./other.mjs";
import 'node:os';
export { y } from 'node:path';
const z = await import('node:crypto');`;
    expect(inspectHelperSource(source).imports.sort()).toEqual(
      ['./other.mjs', 'node:crypto', 'node:fs/promises', 'node:os', 'node:path'].sort(),
    );
  });

  test('reports dotted presence members and drops a bare prefix of a dotted member', () => {
    const source = `${header}
const c = presence.clipboard;
await presence.clipboard.save();
presence.show({});
presence.show({});`;
    expect(inspectHelperSource(source).presenceMembers.sort()).toEqual([
      'clipboard.save',
      'ownPid',
      'show',
    ]);
  });

  test('keeps a bare presence member that is not a prefix of another', () => {
    expect(inspectHelperSource('presence.clipboard; presence.hide();').presenceMembers.sort()).toEqual([
      'clipboard',
      'hide',
    ]);
  });

  test('does not read a member of an unrelated object whose name ends with presence', () => {
    const contract = inspectHelperSource(`${header}\noverlayPresence.show();`);
    expect(contract.presenceMembers).toEqual(['ownPid']);
    expect(contract.unrecognised).toEqual([]);
  });

  test('flags a .presence member access instead of ignoring it', () => {
    const contract = inspectHelperSource(`${header}\nother.presence.hide(); this.presence.show();`);
    expect(contract.presenceMembers).toEqual(['ownPid']);
    expect(contract.unrecognised).toEqual(['presence used outside dotted access']);
  });

  test('ignores presence mentioned in comments and in string literals', () => {
    const source = `${header}
// presence.vibrate is not used
/* presence.wipe() import 'x' */
log('see presence.vibrate');`;
    expect(contractGaps(inspectHelperSource(source))).toEqual([]);
  });

  test('lists the options destructured by createComputerHelper, defaults included', () => {
    const source = `export function createComputerHelper({
  binary,
  presence,
  ownerWaitMs = 15_000,
  platform = process.platform,
  pick = fn(1, 2),
}) {}`;
    expect(inspectHelperSource(source).options).toEqual(['binary', 'presence', 'ownerWaitMs', 'platform', 'pick']);
  });

  test('reads options past a line comment holding an apostrophe', () => {
    const source = "export function createComputerHelper({ binary,\n  // the helper's new option\n  newThing,\n}) {}";
    expect(inspectHelperSource(source).options).toEqual(['binary', 'newThing']);
  });

  test('flags the signature when createComputerHelper is absent', () => {
    const contract = inspectHelperSource('export const x = 1;');
    expect(contract.options).toEqual([]);
    expect(contract.unrecognised).toEqual(['createComputerHelper signature']);
  });
});

describe('contractGaps', () => {
  test('is empty for a helper using only node: imports, known members and known options', () => {
    const source = `import { readFile } from 'node:fs/promises';
export function createComputerHelper({ binary, helper, home, presence, requestPermission }) {
  presence.ownPid;
  return presence.clipboard.save();
}`;
    expect(contractGaps(inspectHelperSource(source))).toEqual([]);
  });

  test('flags an import that is not a node: builtin', () => {
    expect(contractGaps(inspectHelperSource(`import x from './other.mjs';\n${header}`))).toEqual(['import ./other.mjs']);
    expect(contractGaps(inspectHelperSource(`import x from 'electron';\n${header}`))).toEqual(['import electron']);
  });

  test('flags a presence member the bridge does not implement', () => {
    expect(contractGaps(inspectHelperSource(`${header}\npresence.vibrate();`))).toEqual(['presence.vibrate']);
    expect(contractGaps(inspectHelperSource(`${header}\npresence.clipboard.wipe();`))).toEqual([
      'presence.clipboard.wipe',
    ]);
  });

  test('flags an option the bridge does not know', () => {
    const source = 'export function createComputerHelper({ binary, presence, newThing = 1 }) {}';
    expect(contractGaps(inspectHelperSource(source))).toEqual(['option newThing']);
  });

  const opaque = (extra: string, signature = '{ binary, presence }') =>
    `export function createComputerHelper(${signature}) {\n${extra}\n}`;

  test.each([
    ['bracket access', "presence['vibrate']();"],
    ['optional bracket access', "presence?.['vibrate']();"],
    ['destructuring', 'const { vibrate } = presence;'],
    ['nested destructuring', 'const { clipboard: { wipe } } = presence;'],
    ['alias', 'const p = presence; p.vibrate();'],
    ['passed as argument', 'helperFn(presence);'],
    ['this.presence', 'this.presence.vibrate();'],
  ])('fails closed on presence used through %s', (_name, body) => {
    expect(contractGaps(inspectHelperSource(opaque(body)))).toContain('presence used outside dotted access');
  });

  test('fails closed on options.presence when the parameter is not destructured', () => {
    const gaps = contractGaps(inspectHelperSource(opaque('options.presence.vibrate();', 'options')));
    expect(gaps).toContain('presence used outside dotted access');
    expect(gaps).toContain('createComputerHelper signature');
  });

  test('sees an option hidden behind a comment inside the destructuring', () => {
    const signature = "{ binary, presence,\n  // new option\n  newThing,\n}";
    expect(contractGaps(inspectHelperSource(opaque('', signature)))).toEqual(['option newThing']);
  });

  test.each([
    ['a non-destructured parameter', 'opts'],
    ['a default value on the parameter', '{ binary } = {}'],
    ['a rest element', '{ binary, ...rest }'],
    ['a computed key', "{ binary, ['x']: y }"],
  ])('fails closed on %s', (_name, signature) => {
    expect(contractGaps(inspectHelperSource(opaque('', signature)))).toContain('createComputerHelper signature');
  });

  test('fails closed on a renamed factory', () => {
    const source = 'export function makeHelper({ binary, presence }) {}\nexport { makeHelper as createComputerHelper };';
    expect(contractGaps(inspectHelperSource(source))).toContain('createComputerHelper signature');
  });

  test('fails closed on dynamic imports with a computed argument', () => {
    expect(contractGaps(inspectHelperSource(opaque('await import(`./x-${n}.mjs`);')))).toEqual([
      'dynamic import with non-literal argument',
    ]);
    expect(contractGaps(inspectHelperSource(opaque('await import(name);')))).toEqual([
      'dynamic import with non-literal argument',
    ]);
  });

  test('flags a literal dynamic import of a sibling file', () => {
    expect(contractGaps(inspectHelperSource(opaque("await import('./x.mjs');")))).toEqual(['import ./x.mjs']);
  });

  test('fails closed on require and createRequire', () => {
    expect(contractGaps(inspectHelperSource(opaque("require('./x.cjs');")))).toEqual(['require']);
    expect(
      contractGaps(inspectHelperSource(opaque("const r = createRequire(import.meta.url); r('./x.cjs');"))),
    ).toEqual(['require']);
  });

  test('flags re-exports, import attributes and bare module specifiers', () => {
    const source = `import j from "./x.json" with { type: "json" };
export * from "./y.mjs";
import fs from "fs";
${header}`;
    expect(contractGaps(inspectHelperSource(source)).sort()).toEqual(['import ./x.json', 'import ./y.mjs', 'import fs']);
  });

  test('is not fooled by a regex literal holding a quote or a template expression using presence', () => {
    const source = opaque("const r = /['\"]/; const s = `${presence.vibrate()}`; log(r, s);");
    expect(contractGaps(inspectHelperSource(source))).toEqual(['presence.vibrate']);
  });

  const real = join(import.meta.dir, '../../.upstream/nod/desktop/main/computer-helper.mjs');
  test.skipIf(!existsSync(real))('accepts the real helper of the pinned Nod tag when it is present', () => {
    expect(contractGaps(inspectHelperSource(readFileSync(real, 'utf8')))).toEqual([]);
  });
});
