import { join } from 'node:path';

// Fake test helper: returns the options it received so the test can inspect them.
export function createComputerHelper(options) {
  return {
    request: async (request) => ({ request, options, joined: join('a', 'b') }),
    cancel: async () => {},
  };
}
