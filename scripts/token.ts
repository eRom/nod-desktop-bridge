import { readToken } from '../bridge/src/token';
import { codedError, run } from './lib/exec';

export const USAGE = `Usage: bun scripts/token.ts --copy

Copies the bridge token from the macOS keychain to the clipboard, without ever printing it.
Paste it in the .env of the Nod server stack (NOD_DESKTOP_BRIDGE_TOKEN), then copy something else to clear the clipboard.

  --copy   copy the token to the clipboard
  --help   print this message`;

/** Puts the keychain token on the clipboard: it goes to pbcopy on stdin, never in an argv, a log or an error message. */
export async function copyToken(deps: { readToken?: () => string; run?: typeof run; log?: (message: string) => void } = {}): Promise<void> {
  const token = (deps.readToken ?? readToken)();
  const result = await (deps.run ?? run)(['pbcopy'], { stdin: token });
  if (result.exitCode !== 0) throw codedError('CLIPBOARD_COPY_FAILED', `pbcopy exited with ${result.exitCode}`);
  (deps.log ?? ((message: string) => console.log(message)))('token copied to the clipboard');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
  } else if (args.length === 1 && args[0] === '--copy') {
    try {
      await copyToken();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  } else {
    console.error(`expected exactly --copy\n\n${USAGE}`);
    process.exit(64);
  }
}
