import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FETCH_FORBIDDEN_PORTS,
  MAX_FETCHABLE_EPHEMERAL_BIND_ATTEMPTS,
  bindFetchableEphemeralPort,
  isFetchForbiddenPort,
} from '../../src/http/fetch-port.ts';

/**
 * The ports the Fetch standard blocks. A test that talks to a local fixture
 * through `fetch` cannot use one of these, so every OS-assigned loopback port
 * goes through this one decision.
 */

test('the forbidden set is the Fetch standard bad-port list', () => {
  const specBadPorts = [
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
    101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
    389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601,
    636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
    6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
  ];
  assert.deepEqual(
    [...FETCH_FORBIDDEN_PORTS].sort((left, right) => left - right),
    specBadPorts,
  );
  for (const port of specBadPorts) {
    assert.equal(isFetchForbiddenPort(port), true, `port ${port} is forbidden`);
  }
  for (const port of [0, 80, 443, 8080, 32768, 49152, 65535]) {
    assert.equal(isFetchForbiddenPort(port), false, `port ${port} is accepted`);
  }
});

test('an ephemeral bind closes forbidden ports and returns the first acceptable one', async () => {
  const assigned = [6667, 6697, 20000];
  const closed: number[] = [];
  const binding = await bindFetchableEphemeralPort(async () => {
    const port = assigned.shift() as number;
    return {
      port,
      marker: `binding-${port}`,
      async close() {
        closed.push(port);
      },
    };
  });

  assert.equal(binding.port, 20000);
  assert.equal(binding.marker, 'binding-20000');
  assert.deepEqual(closed, [6667, 6697], 'every rejected binding was released');
  assert.deepEqual(assigned, [], 'the first acceptable binding ended the attempts');
});

test('an exhausted ephemeral bind names every forbidden port it released', async () => {
  const closed: number[] = [];
  const assigned = [6665, 6666, 6667, 6668, 6669, 6679, 6697, 6566];

  await assert.rejects(
    bindFetchableEphemeralPort(async () => {
      const port = assigned.shift() as number;
      return {
        port,
        async close() {
          closed.push(port);
        },
      };
    }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(String(MAX_FETCHABLE_EPHEMERAL_BIND_ATTEMPTS)) &&
      error.message.includes('6665, 6666, 6667, 6668, 6669, 6679, 6697, 6566'),
  );
  assert.deepEqual(closed, [6665, 6666, 6667, 6668, 6669, 6679, 6697, 6566]);
  assert.deepEqual(assigned, [], 'the default attempt limit is eight');
});

test('a bind failure propagates without another attempt', async () => {
  let attempts = 0;
  await assert.rejects(
    bindFetchableEphemeralPort(async () => {
      attempts += 1;
      throw new Error('listen EADDRINUSE');
    }),
    /EADDRINUSE/,
  );
  assert.equal(attempts, 1);
});
