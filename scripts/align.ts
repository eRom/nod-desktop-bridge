import { ALIGN_EXIT, runAlign } from './lib/align-steps';
import { createMacDeps } from './lib/mac';

/** Usage error: distinct from the ALIGN_EXIT codes, which all say a step was reached. */
const EXIT_USAGE = 64;

export const USAGE = `Usage: bun scripts/align.ts <nod-ref> [--check]

Aligns the Mac helper with a Nod tag or commit: reads computer-helper.mjs and the agent-desktop pin from the
official Nod repository, stages and self-tests the helper through the running bridge service, then installs
agent-desktop, activates the helper and restarts the service.

  <nod-ref>   Nod release tag (nod-vX.Y.Z) or full 40-character commit sha
  --check     stage and self-test only, activate nothing

Exit codes: 0 ok, 2 preflight (bad reference or service unreachable), 4 the helper does not run on this service,
6 the swap failed, 64 usage.`;

/** Parses the command line; throws an Error carrying the usage problem on a wrong argument count or an unknown option. */
export function parseAlignArgs(argv: string[]): { ref: string; check: boolean } {
  let check = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === '--check') check = true;
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error(positional.length === 0 ? 'missing <nod-ref>' : 'expected exactly one <nod-ref>');
  return { ref: positional[0]!, check };
}

if (import.meta.main) {
  let parsed: ReturnType<typeof parseAlignArgs>;
  try {
    parsed = parseAlignArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(EXIT_USAGE);
  }
  const result = await runAlign(parsed.ref, createMacDeps(), { check: parsed.check, log: (message) => console.log(message) });
  if (result.code === ALIGN_EXIT.OK) console.log(JSON.stringify({ nodRef: result.nodRef, helperSha256: result.helperSha256, check: parsed.check }));
  process.exit(result.code);
}
