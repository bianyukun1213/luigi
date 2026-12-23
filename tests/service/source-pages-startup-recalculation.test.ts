import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  countingIds,
  item,
  link,
  serviceEnvironment,
} from '../support/harness/harness.ts';
import { runningService } from '../support/harness/running-service.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
  recordingWait,
  stubFetch,
} from '../support/doubles/test-doubles.ts';
import { startConfiguredService } from '../../src/service/service.ts';

/**
 * Ticket 21 at the running-service seams: a real loopback listener, SQLite,
 * fixture extension and scripted transport. Restarting with an expanded
 * own-site set recalculates recorded interactions through the shared promotion
 * path, and an edited configuration file waits for the next start.
 */

const OWN = 'https://own.example';
const LATER = 'https://later.example';
const FRIEND = 'https://friend.example';

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function registryFor(extension: ReturnType<typeof fakeExtension>): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  registry.register(extension);
  return registry;
}

function sortedRequests(
  transport: ScriptedTransport,
): readonly (readonly [string, string])[] {
  return transport.requests
    .map((request) => [request.source, request.target] as const)
    .sort((a, b) => `${a[0]} ${a[1]}`.localeCompare(`${b[0]} ${b[1]}`));
}

test('restarting the real service with expanded own sites recalculates recorded interactions, adds missing targets and delivers only the new targets once', async (t) => {
  const mintOpaqueId = countingIds('opaque');
  const extension = fakeExtension({ id: 'fake', items: [] });
  const fixture = runningService(t, {
    prefix: 'luigi-startup-recalculation-service-',
    extension,
    service: { mintOpaqueId, fetch: stubFetch() },
  });

  const waits1 = recordingWait();
  const first = await fixture.start({ service: { waitUntil: waits1.waitUntil } });
  const firstRepository = first.service.repository;
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  extension.setItems([
    item({
      id: 'promote-like',
      classified: 'like-of',
      siloPermalink: 'https://fake.example/@alice/promote-like',
      links: [link(`${LATER}/posts/1`)],
      body: 'Targetless until the own-site set expands.',
    }),
    item({
      id: 'existing-page',
      classified: 'in-reply-to',
      siloPermalink: 'https://fake.example/@alice/existing-page',
      links: [link(`${OWN}/posts/1`), link(`${LATER}/posts/2`)],
      body: 'Already has a page with one own-site target.',
    }),
    item({
      id: 'still-targetless',
      classified: 'like-of',
      siloPermalink: 'https://fake.example/@alice/still-targetless',
      links: [link(`${FRIEND}/posts/1`)],
      body: 'No own-site link under either configuration.',
    }),
  ]);

  const initial = await first.service.pipeline.recordPoll(account.id);
  assert.equal(initial.created, 3);
  assert.equal(initial.sourcePagesMinted.length, 1);
  assert.equal(initial.sourcePagesMinted[0]?.opaqueId, 'opaque-1');
  assert.equal(first.transport.requests.length, 1);

  const existing = await firstRepository.findInteractionBySiloItem(account.id, 'existing-page');
  assert.ok(existing !== undefined);
  const existingPage = await firstRepository.findSourcePageByInteraction(existing.id);
  assert.ok(existingPage !== undefined);
  assert.equal(existingPage.state, 'live');
  assert.equal(existingPage.opaqueId, 'opaque-1');
  const originalTargets = await firstRepository.listTargets(existingPage.id);
  assert.deepEqual(
    originalTargets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[`${OWN}/posts/1`, 'sent', 1]],
  );
  for (const id of ['promote-like', 'still-targetless']) {
    const interaction = await firstRepository.findInteractionBySiloItem(account.id, id);
    assert.ok(interaction !== undefined);
    assert.equal(await firstRepository.findSourcePageByInteraction(interaction.id), undefined);
  }

  await first.service.stop();

  // Restart against the same SQLite data directory with an expanded own-site set.
  const waits2 = recordingWait();
  const second = await fixture.start({
    config: { ownSites: ['own.example', 'later.example'] },
    service: { waitUntil: waits2.waitUntil },
  });
  await waitFor(
    () => waits2.calls.length >= 4,
    'the restarted service loops to finish their first passes',
  );
  assert.deepEqual(sortedRequests(second.transport), [
    ['https://public.example/i/opaque-1', `${LATER}/posts/2`],
    ['https://public.example/i/opaque-2', `${LATER}/posts/1`],
  ]);

  const secondRepository = second.service.repository;
  const interactions = await secondRepository.listInteractions(account.id);
  assert.equal(interactions.length, 3);
  const byItem = new Map(interactions.map((interaction) => [interaction.siloItemId, interaction]));
  const promoted = byItem.get('promote-like');
  const untouched = byItem.get('still-targetless');
  assert.ok(promoted !== undefined && untouched !== undefined);

  const promotedPage = await secondRepository.findSourcePageByInteraction(promoted.id);
  assert.ok(promotedPage !== undefined);
  assert.equal(promotedPage.state, 'live');
  assert.equal(promotedPage.opaqueId, 'opaque-2');
  assert.deepEqual(
    (await secondRepository.listTargets(promotedPage.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[`${LATER}/posts/1`, 'sent', 1]],
  );

  const existingAfter = await secondRepository.findSourcePageByInteraction(existing.id);
  assert.deepEqual(existingAfter, existingPage, 'the existing page keeps its id and URL');
  const existingTargets = await secondRepository.listTargets(existingPage.id);
  assert.equal(existingTargets.length, 2);
  assert.deepEqual(existingTargets[0], originalTargets[0], 'the existing target row is untouched');
  assert.equal(existingTargets[1]?.targetUrl, `${LATER}/posts/2`);
  assert.equal(existingTargets[1]?.state, 'sent');
  assert.equal(existingTargets[1]?.attempts, 1);

  assert.equal(await secondRepository.findSourcePageByInteraction(untouched.id), undefined);
  assert.deepEqual(await secondRepository.listPendingDeliveryTargets(), []);
  assert.equal(
    second.transport.requests.some((request) => request.target === `${FRIEND}/posts/1`),
    false,
  );
  assert.equal(
    second.transport.requests.some((request) => request.target === `${OWN}/posts/1`),
    false,
    'the already sent target is not delivered again',
  );

  const servedPromoted = await fetch(`${second.base}/i/opaque-2`);
  assert.equal(servedPromoted.status, 200);
  assert.ok((await servedPromoted.text()).includes(`${LATER}/posts/1`));
  const servedExisting = await fetch(`${second.base}/i/opaque-1`);
  assert.equal(servedExisting.status, 200);
  assert.ok((await servedExisting.text()).includes(`${LATER}/posts/2`));

  // Restart again with unchanged configuration: nothing is duplicated.
  await second.service.stop();
  const waits3 = recordingWait();
  const third = await fixture.start({
    config: { ownSites: ['own.example', 'later.example'] },
    service: { waitUntil: waits3.waitUntil },
  });
  await waitFor(
    () => waits3.calls.length >= 4,
    'the unchanged restart loops to finish their first passes',
  );
  assert.equal(third.transport.requests.length, 0);
  const thirdRepository = third.service.repository;
  assert.deepEqual(await thirdRepository.findSourcePageByInteraction(promoted.id), promotedPage);
  assert.deepEqual(await thirdRepository.findSourcePageByInteraction(existing.id), existingPage);
  assert.deepEqual(await thirdRepository.listTargets(existingPage.id), existingTargets);
  assert.equal(await thirdRepository.findSourcePageByInteraction(untouched.id), undefined);
  assert.equal(await thirdRepository.findSourcePageByOpaqueId('opaque-3'), undefined);
});

test('editing ownSites in the configuration file changes nothing while running and applies on the next start', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-startup-config-edit-'));
  const dataDirectory = join(directory, 'data');
  const services: Awaited<ReturnType<typeof startConfiguredService>>[] = [];
  t.after(async () => {
    for (const service of services.reverse()) await service.stop();
    await removeScratchDirectory(directory);
  });
  const configPath = join(directory, 'luigi.config.json');
  const writeConfig = (ownSites: readonly string[]): void => {
    writeFileSync(
      configPath,
      JSON.stringify({
        ownSites,
        publicUrl: 'https://public.example',
        dataDir: dataDirectory,
        listen: '127.0.0.1:0',
        extensions: REQUIRED_EXTENSIONS,
      }),
      'utf8',
    );
  };
  writeConfig(['own.example']);

  const extension = fakeExtension({ id: 'fake', items: [] });
  const laterItem = item({
    id: 'later-like',
    classified: 'like-of',
    siloPermalink: 'https://fake.example/@alice/later-like',
    links: [link(`${LATER}/posts/1`)],
    body: 'Targetless with the original own-site set.',
  });
  const registry = registryFor(extension);
  const env = serviceEnvironment('old-token');
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const mintOpaqueId = countingIds('opaque');
  const firstTransport = new ScriptedTransport();
  const waits1 = recordingWait();
  const first = await startConfiguredService({
    configPath,
    env,
    registry,
    transport: firstTransport,
    logger: new CollectingLogger(),
    clock,
    mintOpaqueId,
    fetch: stubFetch(),
    waitUntil: waits1.waitUntil,
  });
  services.push(first);

  let interactionId = '';
  try {
    const account = await first.pipeline.connectAccount({
      extensionId: 'fake',
      credential: 'a-credential',
    });
    extension.setItems([laterItem]);
    const initial = await first.pipeline.recordPoll(account.id);
    assert.equal(initial.created, 1);
    assert.deepEqual(initial.sourcePagesMinted, []);
    assert.equal(firstTransport.requests.length, 0);
    const interaction = await first.repository.findInteractionBySiloItem(account.id, 'later-like');
    assert.ok(interaction !== undefined);
    interactionId = interaction.id;
    assert.equal(await first.repository.findSourcePageByInteraction(interactionId), undefined);

    // The operator edits ownSites in the file while the process is running.
    writeConfig(['own.example', 'later.example']);

    const whileRunning = await first.pipeline.recordPoll(account.id);
    assert.equal(whileRunning.unchanged, 1);
    assert.deepEqual(whileRunning.sourcePagesMinted, []);
    await first.pipeline.recalculateTargetsForRecordedInteractions();
    assert.equal(await first.repository.findSourcePageByInteraction(interactionId), undefined);
    assert.equal(firstTransport.requests.length, 0);
  } finally {
    await first.stop();
  }

  // The next start has no fresh silo item to observe: only startup
  // recalculation can promote the stored targetless interaction. The
  // extension still serves the item for the availability check, but no poll
  // observes it.
  extension.setItems([laterItem]);

  // The next start reads the edited file and recalculates before its loops run.
  const waits2 = recordingWait();
  const secondTransport = new ScriptedTransport();
  const second = await startConfiguredService({
    configPath,
    env,
    registry,
    transport: secondTransport,
    logger: new CollectingLogger(),
    clock,
    mintOpaqueId,
    fetch: stubFetch(),
    waitUntil: waits2.waitUntil,
  });
  services.push(second);
  await waitFor(
    () => waits2.calls.length >= 4,
    'the restarted configured service loops to finish their first passes',
  );
  assert.deepEqual(sortedRequests(secondTransport), [
    ['https://public.example/i/opaque-1', `${LATER}/posts/1`],
  ]);
  const page = await second.repository.findSourcePageByInteraction(interactionId);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  assert.equal(page.opaqueId, 'opaque-1');
  assert.deepEqual(
    (await second.repository.listTargets(page.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[`${LATER}/posts/1`, 'sent', 1]],
  );
});
