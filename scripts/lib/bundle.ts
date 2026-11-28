import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pkg from '../../package.json';
import { BUNDLE_ID } from '../../bridge/src/config';
import { codedError, run } from './exec';
import { signCode } from './signing';

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const EXECUTABLE = 'nod-desktop-bridge';

function infoPlist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>${EXECUTABLE}</string>
  <key>CFBundleName</key><string>Nod Desktop Bridge</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${pkg.version}</string>
  <key>CFBundleVersion</key><string>${pkg.version}</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`;
}

/**
 * Builds NodDesktopBridge.app in outDir: executable compiled by bun, Info.plist, then signature
 * (Contents/Helpers/* first, bundle after). Returns the path of the .app.
 */
export async function buildBundle(outDir: string): Promise<string> {
  const app = join(outDir, 'NodDesktopBridge.app');
  const macOsDir = join(app, 'Contents', 'MacOS');
  const helpersDir = join(app, 'Contents', 'Helpers');

  rmSync(app, { recursive: true, force: true });
  mkdirSync(macOsDir, { recursive: true });
  mkdirSync(helpersDir, { recursive: true });
  writeFileSync(join(app, 'Contents', 'Info.plist'), infoPlist());

  const compiled = await run(['bun', 'build', '--compile', 'bridge/src/main.ts', '--outfile', join(macOsDir, EXECUTABLE)], { cwd: REPO_ROOT });
  if (compiled.exitCode !== 0) throw codedError('BUN_COMPILE_FAILED', compiled.stderr.trim());

  const pasteboard = await run(['swiftc', '-O', 'bridge/native/pasteboard.swift', '-o', join(helpersDir, 'nod-pasteboard')], { cwd: REPO_ROOT });
  if (pasteboard.exitCode !== 0) throw codedError('SWIFTC_FAILED', pasteboard.stderr.trim());

  // A binary produced by bun build --compile is killed (137) until it is re-signed: the signature is not optional.
  if (existsSync(helpersDir)) {
    for (const name of readdirSync(helpersDir)) await signCode(join(helpersDir, name), `${BUNDLE_ID}.${name}`);
  }
  await signCode(app, BUNDLE_ID);
  return app;
}
