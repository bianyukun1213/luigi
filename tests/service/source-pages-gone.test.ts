import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { ItemAvailability } from '../../src/extension/interface.ts';
import type { FakeExtension, FakeItem } from '../support/doubles/fake-extension.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { countingIds, item, link } from '../support/harness/harness.ts';
import { authHeaders, runningService } from '../support/harness/running-service.ts';
import { stubFetch } from '../support/doubles/test-doubles.ts';

/**
 * Ticket 23 and ticket 49 at the running-service seam: real loopback HTTP,
 * fresh SQLite, a fixture extension with scripted item availability and the
 * scripted transport. Mapping and startup promotions check the single item
 * before minting a page; a deleted subject becomes a persisted gone
 * interaction, visible only in the all-interactions collection and reported
 * with `gone`, no source page and no targets on its detail resource.
 */

const COPY = 'https://fake.example/@alice/copy-1';
const OWN_POST = 'https://own.example/posts/1';
const LATER = 'https://later.example';
const LATER_POST = `${LATER}/posts/1`;

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fetchItemCalls(extension: FakeExtension): number {
  return extension.log.calls.filter((call) => call.method === 'fetchItem').length;
}

interface InteractionSummaryResource {
  readonly id: string;
  readonly gone: boolean;
  readonly goneAt: string | null;
  readonly targets: readonly { readonly state: string }[];
}

interface InteractionDetailResource {
  readonly id: string;
  readonly siloItemId: string;
  readonly gone: boolean;
  readonly goneAt: string | null;
  readonly sourcePage: unknown;
  readonly targets: readonly unknown[];
  readonly links: readonly unknown[];
}

interface InteractionListResource {
  readonly scope: string;
  readonly items: readonly InteractionSummaryResource[];
}

async function adminJson<T>(base: string, cookie: string, path: string): Promise<T> {
  const response = await fetch(`${base}${path}`, { headers: { cookie } });
  assert.equal(response.status, 200, `${path} is served with the admin cookie`);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  return (await response.json()) as T;
}

test('a mapping-triggered promotion whose single-item fetch reports deleted persists gone across restart, sends nothing, lists only in the all-interactions resource and reports a page-less detail', async (t) => {
  const like = item({
    id: 'gone-like',
    classified: 'like-of',
    author: '@bob@fake.example',
    nativeId: 'bob-native',
    siloPermalink: COPY,
    links: [],
    body: 'A targetless like whose silo subject is deleted before a mapping arrives.',
  });
  const extension = fakeExtension({
    id: 'fake',
    items: [],
    availability: (id): ItemAvailability<FakeItem> =>
      id === 'gone-like' ? { kind: 'deleted' } : { kind: 'unavailable' },
  });
  const fixture = runningService(t, {
    prefix: 'luigi-gone-service-',
    dormant: true,
    extension,
    service: { mintOpaqueId: countingIds('opaque'), fetch: stubFetch() },
  });

  const first = await fixture.start();
  const firstRepository = first.service.repository;
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  extension.setItems([like]);
  const initial = await first.service.pipeline.recordPoll(account.id);
  assert.equal(initial.created, 1);
  assert.deepEqual(initial.sourcePagesMinted, []);
  assert.equal(first.transport.requests.length, 0);
  assert.equal(fetchItemCalls(extension), 0, 'polling a fresh item makes no availability call');

  const imported = await fetch(`${first.base}/admin/api/syndication-mappings/imports`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }] }),
  });
  assert.equal(imported.status, 200);
  const importedBody = (await imported.json()) as { imported: number };
  assert.equal(importedBody.imported, 1);
  assert.equal(fetchItemCalls(extension), 1, 'the mapping promotion asked the extension for the single item');

  const interaction = await firstRepository.findInteractionBySiloItem(account.id, 'gone-like');
  assert.ok(interaction !== undefined);
  assert.ok(interaction.goneAt !== undefined, 'the deleted result persisted the gone state');
  assert.equal(await firstRepository.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(await firstRepository.findSourcePageByOpaqueId('opaque-1'), undefined);
  assert.deepEqual(await firstRepository.listPendingDeliveryTargets(), []);
  assert.equal(first.transport.requests.length, 0, 'a gone interaction sends no Webmention');
  const goneAt = interaction.goneAt;

  const defaultList = await adminJson<InteractionListResource>(
    first.base,
    first.cookie,
    '/admin/api/interactions',
  );
  assert.equal(defaultList.scope, 'default');
  assert.deepEqual(defaultList.items, [], 'the default collection omits the gone targetless interaction');

  const all = await adminJson<InteractionListResource>(
    first.base,
    first.cookie,
    '/admin/api/interactions?scope=all',
  );
  assert.equal(all.scope, 'all');
  const goneRow = all.items.find((entry) => entry.id === interaction.id);
  assert.ok(goneRow !== undefined, 'the all-interactions collection includes the gone interaction');
  assert.equal(goneRow.gone, true);
  assert.equal(goneRow.goneAt, goneAt.toISOString());
  assert.deepEqual(goneRow.targets, []);

  const detail = await adminJson<InteractionDetailResource>(
    first.base,
    first.cookie,
    `/admin/api/interactions/${encodeURIComponent(interaction.id)}`,
  );
  assert.equal(detail.id, interaction.id);
  assert.equal(detail.siloItemId, 'gone-like');
  assert.equal(detail.gone, true);
  assert.equal(detail.sourcePage, null);
  assert.deepEqual(detail.targets, []);
  assert.deepEqual(detail.links, []);
  assert.equal((await fetch(`${first.base}/i/opaque-1`)).status, 404, 'no public URL was ever minted');

  await first.service.stop();

  const second = await fixture.start();
  const secondRepository = second.service.repository;
  const reopened = await secondRepository.getInteraction(interaction.id);
  assert.equal(reopened?.goneAt?.getTime(), goneAt.getTime(), 'reopening SQLite preserves gone');
  assert.equal(await secondRepository.findSourcePageByInteraction(interaction.id), undefined);
  assert.deepEqual(await secondRepository.listPendingDeliveryTargets(), []);
  assert.equal(second.transport.requests.length, 0);
  assert.equal(
    fetchItemCalls(extension),
    1,
    'startup recalculation skips the gone interaction without another availability fetch',
  );
  const allAfterRestart = await adminJson<InteractionListResource>(
    second.base,
    second.cookie,
    '/admin/api/interactions?scope=all',
  );
  const reopenedRow = allAfterRestart.items.find((entry) => entry.id === interaction.id);
  assert.equal(reopenedRow?.gone, true);
  assert.equal(reopenedRow?.goneAt, goneAt.toISOString());
  const defaultAfterRestart = await adminJson<InteractionListResource>(
    second.base,
    second.cookie,
    '/admin/api/interactions',
  );
  assert.equal(defaultAfterRestart.items.some((entry) => entry.id === interaction.id), false);
});

test('a startup-triggered promotion calls the single item, defers on temporary unavailability, promotes and delivers on the next recalculation, and keeps the existing tombstone behavior for an existing page', async (t) => {
  const laterLike = item({
    id: 'later-like',
    classified: 'like-of',
    author: '@bob@fake.example',
    nativeId: 'bob-native',
    siloPermalink: 'https://fake.example/@alice/later-like',
    links: [link(LATER_POST)],
    body: 'A targetless like that becomes targetable when ownSites expands.',
  });
  let mode: 'ok' | 'unavailable' | 'deleted' = 'ok';
  const extension = fakeExtension({
    id: 'fake',
    items: [],
    availability: (id): ItemAvailability<FakeItem> => {
      if (id !== 'later-like') return { kind: 'deleted' };
      if (mode === 'deleted') return { kind: 'deleted' };
      if (mode === 'unavailable') return { kind: 'unavailable' };
      return { kind: 'ok', item: laterLike };
    },
  });
  const fixture = runningService(t, {
    prefix: 'luigi-startup-gone-service-',
    dormant: true,
    extension,
    service: { mintOpaqueId: countingIds('opaque'), fetch: stubFetch() },
  });

  const first = await fixture.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  extension.setItems([laterLike]);
  const initial = await first.service.pipeline.recordPoll(account.id);
  assert.equal(initial.created, 1);
  assert.deepEqual(initial.sourcePagesMinted, []);
  assert.equal(fetchItemCalls(extension), 0);
  // No fresh observation supplies the item after the restart: the mapping and
  // startup recalculation paths are the ones under test.
  extension.setItems([]);
  await first.service.stop();

  // The extended own-site set makes the stored interaction targetable on
  // startup, but the silo is temporarily unavailable.
  mode = 'unavailable';
  const second = await fixture.start({
    config: { ownSites: ['own.example', 'later.example'] },
  });
  const secondRepository = second.service.repository;
  assert.equal(fetchItemCalls(extension), 1, 'startup recalculation asked for the single item');
  const waiting = await secondRepository.findInteractionBySiloItem(account.id, 'later-like');
  assert.ok(waiting !== undefined);
  assert.equal(waiting.goneAt, undefined, 'temporary unavailability does not mark gone');
  assert.equal(await secondRepository.findSourcePageByInteraction(waiting.id), undefined);
  assert.deepEqual(await secondRepository.listPendingDeliveryTargets(), []);
  assert.equal(second.transport.requests.length, 0);
  const waitingAll = await adminJson<InteractionListResource>(
    second.base,
    second.cookie,
    '/admin/api/interactions?scope=all',
  );
  const waitingRow = waitingAll.items.find((entry) => entry.id === waiting.id);
  assert.ok(waitingRow !== undefined);
  assert.equal(waitingRow.gone, false, 'the deferred interaction stays waiting');
  assert.equal(waitingRow.goneAt, null);
  assert.deepEqual(waitingRow.targets, []);
  const waitingDefault = await adminJson<InteractionListResource>(
    second.base,
    second.cookie,
    '/admin/api/interactions',
  );
  assert.equal(waitingDefault.items.some((entry) => entry.id === waiting.id), false);

  // The next recalculation may promote it.
  mode = 'ok';
  await second.service.pipeline.recalculateTargetsForRecordedInteractions();
  assert.equal(fetchItemCalls(extension), 2);
  const promoted = await secondRepository.findInteractionBySiloItem(account.id, 'later-like');
  assert.ok(promoted !== undefined);
  assert.equal(promoted.goneAt, undefined);
  const page = await secondRepository.findSourcePageByInteraction(promoted.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  assert.equal(page.opaqueId, 'opaque-1');
  assert.deepEqual(
    (await secondRepository.listTargets(page.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[LATER_POST, 'unsent', 0]],
  );
  assert.equal(second.transport.requests.length, 0, 'recalculation leaves delivery to the normal loop');

  await second.service.pipeline.deliverPending();
  assert.deepEqual(
    second.transport.requests.map((request) => [request.source, request.target]),
    [[`https://public.example/i/opaque-1`, LATER_POST]],
  );
  assert.deepEqual(
    (await secondRepository.listTargets(page.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[LATER_POST, 'sent', 1]],
  );
  const sentTarget = (await secondRepository.listTargets(page.id))[0];
  assert.ok(sentTarget !== undefined);
  const served = await fetch(`${second.base}/i/opaque-1`);
  assert.equal(served.status, 200);
  assert.ok((await served.text()).includes(LATER_POST));
  await waitFor(
    () => second.logger.entries.some((entry) => entry.message === 'source page refresh finished'),
    'the first source page refresh to finish',
  );
  const promotedDefault = await adminJson<InteractionListResource>(
    second.base,
    second.cookie,
    '/admin/api/interactions',
  );
  const promotedRow = promotedDefault.items.find((entry) => entry.id === promoted.id);
  assert.ok(promotedRow !== undefined);
  assert.equal(promotedRow.gone, false);
  assert.equal(promotedRow.goneAt, null);
  assert.deepEqual(
    promotedRow.targets.map((target) => target.state),
    ['sent'],
  );

  // Once a page exists, deleting its subject still tombstones it and
  // re-notifies every target that was ever attempted.
  mode = 'deleted';
  // The ticket #26 refresh TTL since the first source page refresh finished.
  second.clock.advance(10 * 60 * 1_000);
  const requestsBeforeDelete = second.transport.requests.length;
  const fetchBeforeDelete = fetchItemCalls(extension);
  const triggeringPage = await fetch(`${second.base}/i/opaque-1`);
  assert.equal(triggeringPage.status, 200, 'the triggering request serves the stored snapshot');
  await waitFor(
    async () => (await secondRepository.getSourcePage(page.id))?.state === 'tombstone',
    'the background deletion refresh to finish',
  );
  const gonePage = await fetch(`${second.base}/i/opaque-1`);
  assert.equal(gonePage.status, 410);
  assert.equal(fetchItemCalls(extension), fetchBeforeDelete + 1);
  const tombstoned = await secondRepository.getSourcePage(page.id);
  assert.equal(tombstoned?.state, 'tombstone');
  assert.equal(tombstoned?.opaqueId, page.opaqueId);
  const targetsAfterDelete = await secondRepository.listTargets(page.id);
  assert.deepEqual(
    targetsAfterDelete.map((target) => [target.id, target.targetUrl, target.state, target.attempts]),
    [[sentTarget.id, LATER_POST, 'sent', 2]],
    'the existing target row stays and is notified again',
  );
  assert.equal(second.transport.requests.length, requestsBeforeDelete + 1);
  assert.equal(second.transport.requests.at(-1)?.target, LATER_POST);
});

test('a startup-triggered promotion whose single-item fetch reports deleted becomes gone without a page, target or delivery and stays gone on the next start', async (t) => {
  const laterLike = item({
    id: 'later-like',
    classified: 'like-of',
    siloPermalink: 'https://fake.example/@alice/later-like',
    links: [link(LATER_POST)],
    body: 'A targetless like deleted before the own-site set expands.',
  });
  const extension = fakeExtension({ id: 'fake', items: [] });
  const fixture = runningService(t, {
    prefix: 'luigi-startup-deleted-service-',
    dormant: true,
    extension,
    service: { mintOpaqueId: countingIds('opaque'), fetch: stubFetch() },
  });

  const first = await fixture.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  extension.setItems([laterLike]);
  await first.service.pipeline.recordPoll(account.id);
  await first.service.stop();

  extension.setItems([]);
  const second = await fixture.start({
    config: { ownSites: ['own.example', 'later.example'] },
  });
  const secondRepository = second.service.repository;
  assert.equal(fetchItemCalls(extension), 1);
  const interaction = await secondRepository.findInteractionBySiloItem(account.id, 'later-like');
  assert.ok(interaction !== undefined);
  assert.ok(interaction.goneAt !== undefined, 'startup promotion persisted the deleted subject as gone');
  const goneAt = interaction.goneAt;
  assert.equal(await secondRepository.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(await secondRepository.findSourcePageByOpaqueId('opaque-1'), undefined);
  assert.deepEqual(await secondRepository.listPendingDeliveryTargets(), []);
  assert.equal(second.transport.requests.length, 0);
  const all = await adminJson<InteractionListResource>(
    second.base,
    second.cookie,
    '/admin/api/interactions?scope=all',
  );
  const row = all.items.find((entry) => entry.id === interaction.id);
  assert.equal(row?.gone, true);
  assert.equal(row?.goneAt, goneAt.toISOString());
  await second.service.stop();

  const third = await fixture.start({
    config: { ownSites: ['own.example', 'later.example'] },
  });
  assert.equal(fetchItemCalls(extension), 1, 'a gone interaction is never availability-checked again');
  const thirdRepository = third.service.repository;
  const reopened = await thirdRepository.getInteraction(interaction.id);
  assert.equal(reopened?.goneAt?.getTime(), goneAt.getTime());
  assert.equal(await thirdRepository.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(third.transport.requests.length, 0);
});
