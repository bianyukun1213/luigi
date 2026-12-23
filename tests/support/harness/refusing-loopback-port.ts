import { createServer } from 'node:net';
import type { TestContext } from 'node:test';

import { listenOnFetchableEphemeralPort } from '../../../src/http/fetch-port.ts';

/**
 * Hold a loopback port for one test and destroy every accepted connection.
 *
 * The CLI's "service is not running" paths need an address nothing answers on.
 * A probe that returns a released port can be claimed by a parallel worker
 * before the CLI connects; this listener keeps the port, so fetch fails with
 * `fetch failed` on every attempt.
 */
export async function refusingLoopbackPort(t: TestContext): Promise<number> {
  const server = createServer((socket) => socket.destroy());
  const bound = await listenOnFetchableEphemeralPort(server);
  t.after(() => bound.close());
  return bound.port;
}
