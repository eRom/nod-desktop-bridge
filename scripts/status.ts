import { createMacDeps } from './lib/mac';

/** Prints the body of GET /v1/health as one JSON line (the token is read from the keychain and never printed). */
const state = await createMacDeps()
  .health()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
if (!state.reachable) {
  console.error('BRIDGE_UNREACHABLE: the bridge service does not answer on its local port');
  process.exit(1);
}
console.log(JSON.stringify(state.body));
process.exit(state.ok ? 0 : 1);
