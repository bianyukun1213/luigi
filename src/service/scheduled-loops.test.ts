import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { testCredentialCipher } from '../fixtures/harness.ts';
import {
  FakeClock,
  ScriptedTransport,
  stubFetch,
} from '../fixtures/test-doubles.ts';
import type { WaitUntil } from '../scheduling/scheduled-loop.ts';
import { startService } from './service.ts';
import type { ConfiguredService } from './service.ts';

/**
 * Ticket 01: the service's delivery and discovery loops are ScheduledLoops, and
 * `ServiceOptions.waitUntil` reaches both of them.
 */

const START = '2030-01-01T00:00:00.000Z';

interface WaitCall {
  readonly at: Date;
  readonly signal: AbortSignal;
}

function recordingWait(): { calls: WaitCall[]; waitUntil: WaitUntil } {
  const calls: WaitCall[] = [];
  const waitUntil: WaitUntil = (at, signal) =>
    new Promise<void>((resolve) => {
      calls.push({ at, signal });
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  return { calls, waitUntil };
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startWith(
  intervals: { deliveryIntervalMs: number; discoveryIntervalMs: number },
  waitUntil: WaitUntil,
): Promise<{ service: ConfiguredService; directory: string }> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-scheduled-loops-'));
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'fake', items: [] }));
  try {
    const service = await startService({
      config: parseConfiguration(
        JSON.stringify({
          ownSites: ['own.example'],
          publicUrl: 'https://public.example',
          dataDir: join(directory, 'data'),
          listen: '127.0.0.1:0',
          adminToken: 'management-secret',
        }),
      ),
      credentialCipher: testCredentialCipher(),
      registry,
      transport: new ScriptedTransport(),
      fetch: stubFetch(),
      clock: new FakeClock(START),
      waitUntil,
      ...intervals,
    });
    return { service, directory };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

test('service waitUntil receives the delivery and discovery wait targets and shutdown cancels both', async () => {
  const wait = recordingWait();
  const { service, directory } = await startWith(
    { deliveryIntervalMs: 25, discoveryIntervalMs: 75 },
    wait.waitUntil,
  );
  try {
    await waitFor(() => wait.calls.length >= 2, 'both service loops to wait');

    const targets = wait.calls.map((call) => call.at.toISOString()).sort();
    assert.deepEqual(
      targets,
      ['2030-01-01T00:00:00.025Z', '2030-01-01T00:00:00.075Z'],
      'delivery waits its 25ms interval and discovery its 75ms interval, measured from the injected clock',
    );
    assert.equal(
      wait.calls.every((call) => !call.signal.aborted),
      true,
      'both waits are live while the service runs',
    );
  } finally {
    await service.stop();
    rmSync(directory, { recursive: true, force: true });
  }

  assert.equal(
    wait.calls.every((call) => call.signal.aborted),
    true,
    'stopping the service cancels both waits',
  );
});

test('service delivery and discovery intervals keep their one-millisecond floor', async () => {
  const wait = recordingWait();
  const { service, directory } = await startWith(
    { deliveryIntervalMs: 0, discoveryIntervalMs: 0 },
    wait.waitUntil,
  );
  try {
    await waitFor(() => wait.calls.length >= 2, 'both service loops to wait');

    assert.deepEqual(
      wait.calls.map((call) => call.at.toISOString()),
      ['2030-01-01T00:00:00.001Z', '2030-01-01T00:00:00.001Z'],
      'both intervals are raised to 1ms',
    );
  } finally {
    await service.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
