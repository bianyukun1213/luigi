import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../../src/config/configuration.ts';
import type { Configuration } from '../../src/config/configuration.ts';
import { AUTHOR_REFRESH_INTERVAL_MS } from '../../src/core/author-refresh.ts';
import type { AuthorProfileResult } from '../../src/extension/interface.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import type { FakeItem } from '../support/doubles/fake-extension.ts';
import { adminEnvironment, item, link, testCredentialCipher } from '../support/harness/harness.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  CollectingLogger,
  ControllableWait,
  FakeClock,
  ScriptedTransport,
  settle,
  stubFetch,
} from '../support/doubles/test-doubles.ts';
import { startService } from '../../src/service/service.ts';
import type { ConfiguredService } from '../../src/service/service.ts';

/**
 * Ticket 07 at the service seam: startService starts the author refresh
 * ScheduledLoop with the injected clock, wait, signal and logger, persists due
 * state across a process restart, skips a paused author while its extension has
 * no usable account, and wakes when accounts change.
 */

const START = '2026-01-01T00:00:00.000Z';
const BOB_NATIVE = 'bob-native';
const BOB_PROFILE = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};

function bobItem(): FakeItem {
  return item({
    id: 'reply-1',
    classified: 'in-reply-to',
    nativeId: BOB_NATIVE,
    author: 'fake:bob',
    links: [link('https://own.example/post/reply-1')],
    body: 'Reply reply-1',
    profile: BOB_PROFILE,
  });
}

function configuration(dataDirectory: string): Configuration {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
    }),
    { env: adminEnvironment() },
  );
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('a restarted service resumes the persisted author due time on the fake clock and persists the next jittered due time', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-author-refresh-service-'));
  const dataDirectory = join(directory, 'data');
  const services: ConfiguredService[] = [];
  t.after(async () => {
    for (const service of services) await service.stop();
    await removeScratchDirectory(directory);
  });
  const clock = new FakeClock(START);
  const lookups: string[] = [];
  const fake = fakeExtension({
    id: 'fake',
    items: [bobItem()],
    fetchAuthorProfile: async (_ctx, _identity, nativeId): Promise<AuthorProfileResult> => {
      lookups.push(nativeId);
      return { kind: 'ok', profile: BOB_PROFILE };
    },
  });
  const registry = new ExtensionRegistry();
  registry.register(fake);
  const options = {
    config: configuration(dataDirectory),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    fetch: stubFetch(),
    clock,
    logger: new CollectingLogger(),
    random: () => 0.5,
    authorRefreshIdleSleepMs: 48 * 60 * 60 * 1_000,
  } as const;

  // First process: observe the author, which persists its first due time.
  const waits1 = new ControllableWait();
  const service1 = await startService({ ...options, waitUntil: waits1.waitUntil });
  services.push(service1);
  await settle();
  const account = await service1.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  await service1.pipeline.recordPoll(account.id);
  const author = await service1.repository.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.ok(author?.refresh.nextDueAt !== undefined);
  const due = author.refresh.nextDueAt;
  assert.equal(due.getTime(), new Date(START).getTime() + AUTHOR_REFRESH_INTERVAL_MS);
  assert.equal(lookups.length, 0, 'observation schedules the first refresh about 24 hours out');
  await service1.stop();

  // Second process on the same data directory: the loop wait target is the
  // persisted due time, and the refresh runs on the fake clock when it arrives.
  const waits2 = new ControllableWait();
  const service2 = await startService({ ...options, waitUntil: waits2.waitUntil });
  services.push(service2);
  await settle();
  assert.equal(lookups.length, 0, 'the restarted service does not refresh before the persisted due time');
  await waitFor(
    () => waits2.calls.some((call) => call.at.getTime() === due.getTime()),
    'the author refresh loop to wait at the persisted due time',
  );
  const atDue = waits2.calls.find((call) => call.at.getTime() === due.getTime());
  assert.ok(atDue !== undefined);
  clock.set(due);
  atDue.resolve();
  await waitFor(() => lookups.length === 1, 'the scheduled author refresh after restart');
  assert.equal(lookups[0], BOB_NATIVE);
  const refreshed = await service2.repository.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.equal(refreshed?.refresh.lastSuccessAt?.getTime(), due.getTime());
  assert.equal(
    refreshed?.refresh.nextDueAt?.getTime(),
    due.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
    'the next due time is now plus 24 hours with the deterministic jitter sample',
  );
  await waitFor(
    () =>
      waits2.calls.some(
        (call) => call.at.getTime() === due.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
      ),
    'the author refresh loop to wait at the newly persisted due time',
  );
});

test('the service loop skips a due author when its extension has no usable account and wakes to refresh after the account is re-enabled', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-author-refresh-service-'));
  const dataDirectory = join(directory, 'data');
  const services: ConfiguredService[] = [];
  t.after(async () => {
    for (const service of services) await service.stop();
    await removeScratchDirectory(directory);
  });
  const clock = new FakeClock(START);
  const lookups: string[] = [];
  const fake = fakeExtension({
    id: 'fake',
    items: [bobItem()],
    fetchAuthorProfile: async (_ctx, _identity, nativeId): Promise<AuthorProfileResult> => {
      lookups.push(nativeId);
      return { kind: 'ok', profile: BOB_PROFILE };
    },
  });
  const registry = new ExtensionRegistry();
  registry.register(fake);
  const waits = new ControllableWait();
  const service = await startService({
    config: configuration(dataDirectory),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    fetch: stubFetch(),
    clock,
    logger: new CollectingLogger(),
    random: () => 0.5,
    waitUntil: waits.waitUntil,
    authorRefreshIdleSleepMs: 30_000,
  });
  services.push(service);
  await settle();
  const account = await service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  await service.pipeline.recordPoll(account.id);
  const author = await service.repository.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.ok(author?.refresh.nextDueAt !== undefined);
  const due = author.refresh.nextDueAt;

  // Disable the extension's only account: at the due time the author is paused.
  const first = (await service.repository.getSiloAccount(account.id))!;
  await service.repository.updateSiloAccount({ ...first, disabledAt: clock.now() });
  clock.set(due);
  service.authorRefreshScheduler.wake();
  await settle();
  await settle();
  assert.equal(lookups.length, 0, 'a disabled account causes no automatic refresh request');
  assert.equal(await service.authorRefreshScheduler.nextDueAt(), undefined, 'a paused author does not wake the loop');
  assert.equal(
    (await service.repository.findAuthorByNativeId('fake', BOB_NATIVE))?.refresh.lastSuccessAt,
    undefined,
  );

  // Re-enable the account and wake: the persisted due time is still due and the
  // author refreshes without waiting another interval.
  const reloaded = (await service.repository.getSiloAccount(account.id))!;
  await service.repository.updateSiloAccount({ ...reloaded, disabledAt: undefined });
  assert.equal((await service.authorRefreshScheduler.nextDueAt())?.getTime(), due.getTime());
  service.authorRefreshScheduler.wake();
  await waitFor(() => lookups.length === 1, 'the author refresh after the account becomes usable');
  const refreshed = await service.repository.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.equal(refreshed?.refresh.lastSuccessAt?.getTime(), due.getTime());
  assert.equal(
    refreshed?.refresh.nextDueAt?.getTime(),
    due.getTime() + AUTHOR_REFRESH_INTERVAL_MS,
  );
});
