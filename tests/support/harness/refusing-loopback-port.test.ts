import { test } from 'node:test';
import assert from 'node:assert/strict';

import { refusingLoopbackPort } from './refusing-loopback-port.ts';

/**
 * The fixture behind the CLI's "service is not running" tests: the port stays
 * owned for the whole test, so no parallel worker can claim it between a probe
 * and the CLI's connect.
 */

test('the refusing port stays held and fails fetch like an unreachable service', async (t) => {
  const port = await refusingLoopbackPort(t);
  const origin = `http://127.0.0.1:${port}`;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await assert.rejects(
      () => fetch(`${origin}/admin/api/health`),
      (error: unknown) => error instanceof TypeError && error.message === 'fetch failed',
      `attempt ${attempt} fails at the transport`,
    );
  }
});
