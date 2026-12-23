import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../../src/config/configuration.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { adminEnvironment, testCredentialCipher } from '../support/harness/harness.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  FakeClock,
  ScriptedTransport,
  recordingWait,
  stubFetch,
} from '../support/doubles/test-doubles.ts';
import type { WaitUntil } from '../../src/scheduling/scheduled-loop.ts';
import { startService } from '../../src/service/service.ts';
import type { ConfiguredService } from '../../src/service/service.ts';

/**
 * The service's ScheduledLoops: delivery, discovery, poll, avatar and author
 * refresh. `ServiceOptions.waitUntil` reaches each of them, and service
 * shutdown cancels every pending wait.
 */

const START = '2030-01-01T00:00:00.000Z';

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startWith(
  intervals: {
    deliveryIntervalMs: number;
    discoveryIntervalMs: number;
    idleSleepMs?: number;
    avatarIdleSleepMs?: number;
    authorRefreshIdleSleepMs?: number;
  },
  waitUntil: WaitUntil,
  avatarStorage = false,
): Promise<{ service: ConfiguredService; directory: string }> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-scheduled-loops-'));
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'fake', items: [] }));
  const config: Record<string, unknown> = {
    ownSites: ['own.example'],
    publicUrl: 'https://public.example',
    dataDir: join(directory, 'data'),
    listen: '127.0.0.1:0',
    extensions: REQUIRED_EXTENSIONS,
  };
  const env: Record<string, string | undefined> = adminEnvironment();
  if (avatarStorage) {
    config['avatarStorage'] = {
      endpoint: 'http://127.0.0.1:1',
      bucket: 'bucket-name',
      publicBaseUrl: 'https://cdn.example/avatars',
    };
    env['AWS_ACCESS_KEY_ID'] = 'AKIDTESTEXAMPLE';
    env['AWS_SECRET_ACCESS_KEY'] = 'SECRETTESTEXAMPLE';
  }
  try {
    const service = await startService({
      config: parseConfiguration(JSON.stringify(config), { env }),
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
    await removeScratchDirectory(directory);
    throw error;
  }
}

test('service waitUntil receives the delivery, discovery, poll and author refresh wait targets and shutdown cancels all of them', async () => {
  const wait = recordingWait();
  const { service, directory } = await startWith(
    { deliveryIntervalMs: 25, discoveryIntervalMs: 75 },
    wait.waitUntil,
  );
  try {
    await waitFor(() => wait.calls.length >= 4, 'the four service loops to wait');

    const targets = wait.calls.map((call) => call.at.toISOString()).sort();
    assert.deepEqual(
      targets,
      [
        '2030-01-01T00:00:00.025Z',
        '2030-01-01T00:00:00.075Z',
        '2030-01-01T00:00:30.000Z',
        '2030-01-01T00:01:00.000Z',
      ],
      'delivery waits 25ms, discovery 75ms, the poll scheduler its default 30s ceiling and author refresh its default one-minute ceiling, all measured from the injected clock',
    );
    assert.equal(
      wait.calls.every((call) => !call.signal.aborted),
      true,
      'all four waits are live while the service runs',
    );
  } finally {
    await service.stop();
    await removeScratchDirectory(directory);
  }

  assert.equal(
    wait.calls.every((call) => call.signal.aborted),
    true,
    'stopping the service cancels all four waits',
  );
});

test('service delivery and discovery intervals keep their one-millisecond floor', async () => {
  const wait = recordingWait();
  const { service, directory } = await startWith(
    { deliveryIntervalMs: 0, discoveryIntervalMs: 0 },
    wait.waitUntil,
  );
  try {
    await waitFor(() => wait.calls.length >= 4, 'the four service loops to wait');

    assert.deepEqual(
      wait.calls.map((call) => call.at.toISOString()).sort(),
      [
        '2030-01-01T00:00:00.001Z',
        '2030-01-01T00:00:00.001Z',
        '2030-01-01T00:00:30.000Z',
        '2030-01-01T00:01:00.000Z',
      ],
      'both service intervals are raised to 1ms while poll and author refresh keep their own idle ceilings',
    );
  } finally {
    await service.stop();
    await removeScratchDirectory(directory);
  }
});

test('service waitUntil receives the poll scheduler wait target and shutdown cancels it', async () => {
  const wait = recordingWait();
  const { service, directory } = await startWith(
    { deliveryIntervalMs: 25, discoveryIntervalMs: 75, idleSleepMs: 40 },
    wait.waitUntil,
  );
  try {
    await waitFor(() => wait.calls.length >= 4, 'all four loops to wait');

    const targets = wait.calls.map((call) => call.at.toISOString()).sort();
    assert.deepEqual(
      targets,
      [
        '2030-01-01T00:00:00.025Z',
        '2030-01-01T00:00:00.040Z',
        '2030-01-01T00:00:00.075Z',
        '2030-01-01T00:01:00.000Z',
      ],
      'the poll scheduler waits its idle ceiling, measured from the injected clock',
    );
    assert.equal(
      wait.calls.every((call) => !call.signal.aborted),
      true,
      'all three waits are live while the service runs',
    );
  } finally {
    await service.stop();
    await removeScratchDirectory(directory);
  }

  assert.equal(
    wait.calls.every((call) => call.signal.aborted),
    true,
    'stopping the service cancels the poll wait too',
  );
});

test('service waitUntil receives the avatar worker wait target and shutdown cancels it', async () => {
  const wait = recordingWait();
  const { service, directory } = await startWith(
    { deliveryIntervalMs: 25, discoveryIntervalMs: 75, idleSleepMs: 40, avatarIdleSleepMs: 55 },
    wait.waitUntil,
    true,
  );
  try {
    await waitFor(() => wait.calls.length >= 5, 'all five service loops to wait', 3_000);
    assert.ok(service.avatarWorker !== undefined, 'the configured avatar storage started the worker');

    const targets = wait.calls.map((call) => call.at.toISOString()).sort();
    assert.deepEqual(
      targets,
      [
        '2030-01-01T00:00:00.025Z',
        '2030-01-01T00:00:00.040Z',
        '2030-01-01T00:00:00.055Z',
        '2030-01-01T00:00:00.075Z',
        '2030-01-01T00:01:00.000Z',
      ],
      'the avatar worker waits its idle ceiling, measured from the injected clock',
    );
    assert.equal(
      wait.calls.every((call) => !call.signal.aborted),
      true,
      'all four waits are live while the service runs',
    );
  } finally {
    await service.stop();
    await removeScratchDirectory(directory);
  }

  assert.equal(
    wait.calls.every((call) => call.signal.aborted),
    true,
    'stopping the service cancels the avatar wait too',
  );
});

test('service waitUntil receives the author refresh idle target and shutdown cancels it', async () => {
  const wait = recordingWait();
  const { service, directory } = await startWith(
    {
      deliveryIntervalMs: 25,
      discoveryIntervalMs: 75,
      idleSleepMs: 40,
      avatarIdleSleepMs: 55,
      authorRefreshIdleSleepMs: 35,
    },
    wait.waitUntil,
    true,
  );
  try {
    await waitFor(() => wait.calls.length >= 5, 'all five service loops to wait', 3_000);
    assert.deepEqual(
      wait.calls.map((call) => call.at.toISOString()).sort(),
      [
        '2030-01-01T00:00:00.025Z',
        '2030-01-01T00:00:00.035Z',
        '2030-01-01T00:00:00.040Z',
        '2030-01-01T00:00:00.055Z',
        '2030-01-01T00:00:00.075Z',
      ],
      'the author refresh loop uses its configured idle ceiling with no due authors persisted',
    );
  } finally {
    await service.stop();
    await removeScratchDirectory(directory);
  }
  assert.equal(
    wait.calls.every((call) => call.signal.aborted),
    true,
    'stopping the service cancels the author refresh wait too',
  );
});
