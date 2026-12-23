import { test } from 'node:test';
import assert from 'node:assert/strict';

import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import type { Capabilities, ItemAvailability } from '../../src/extension/interface.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import type { FakeItem } from '../support/doubles/fake-extension.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { countingIds, item, link, walkthrough } from '../support/harness/harness.ts';
import { ScriptedTransport, fields, one } from '../support/doubles/test-doubles.ts';
import { Pipeline } from '../../src/core/pipeline.ts';

/**
 * Ticket 23: a promotion that happens without a fresh silo observation asks a
 * capable extension whether the subject still exists. Deleted records a
 * persisted gone interaction; temporary unavailability defers; extensions
 * without the capability and fresh observations proceed from supplied data.
 */

const COPY = 'https://fake.example/@alice/copy-1';
const OWN_POST = 'https://own.example/posts/1';
const LATER_COPY = 'https://fake.example/@alice/copy-2';
const OTHER_OWN_POST = 'https://own.example/posts/2';

function fetchItemCalls(log: { readonly calls: readonly { readonly method: string }[] }): number {
  return log.calls.filter((call) => call.method === 'fetchItem').length;
}

test('mapping-triggered promotion checks the single item; a deleted subject becomes a persisted gone interaction that later recalculations skip without another fetch or page', async () => {
  const transport = new ScriptedTransport();
  const like = item({
    id: 'like-1',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [],
    body: 'A targetless like whose silo subject is deleted.',
  });
  const w = await walkthrough({ transport, ownSites: ['own.example'], items: [like] });
  const initial = await w.pipeline.recordPoll(w.account.id);
  assert.equal(initial.created, 1);
  assert.deepEqual(initial.sourcePagesMinted, []);
  assert.equal(fetchItemCalls(w.log), 0, 'a fresh observation skips the availability fetch');

  // The subject disappears before any own-site target appears.
  w.extension.setItems([]);
  w.clock.advance(10_000);
  const goneAt = w.clock.now();
  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.goneAt?.getTime(), goneAt.getTime());
  assert.equal(fetchItemCalls(w.log), 1, 'the mapping promotion asked the extension for the single item');
  assert.equal(
    w.log.calls.find((call) => call.method === 'fetchItem')?.values[0],
    'like-1',
  );
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(await w.repo.findSourcePageByOpaqueId('opaque-1'), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
  assert.equal(transport.requests.length, 0, 'gone creates no transport request');
  assert.equal(initial.fetched, 1);

  const goneLog = one(w.logger.entries, 'interaction marked gone');
  assert.equal(goneLog.level, 'info');
  assert.deepEqual(
    {
      interactionId: fields(goneLog)['interactionId'],
      siloAccountId: fields(goneLog)['siloAccountId'],
      extensionId: fields(goneLog)['extensionId'],
      siloItemId: fields(goneLog)['siloItemId'],
      state: fields(goneLog)['state'],
    },
    {
      interactionId: interaction.id,
      siloAccountId: w.account.id,
      extensionId: 'fake',
      siloItemId: 'like-1',
      state: 'gone',
    },
  );
  assert.match(String(fields(goneLog)['reason']), /deleted/i);

  // Later recalculation skips the gone interaction even when the stored item is
  // back in the fixture; it makes no second availability fetch and no page.
  w.extension.setItems([like]);
  await w.pipeline.recalculateTargetsForRecordedInteractions();
  await w.pipeline.deliverPending();
  assert.equal(fetchItemCalls(w.log), 1, 'a gone interaction is never availability-checked again');
  const after = await w.repo.getInteraction(interaction.id);
  assert.equal(after?.goneAt?.getTime(), goneAt.getTime());
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(transport.requests.length, 0);
});

test('a temporarily unavailable availability result leaves the interaction waiting, and a later recalculation promotes it', async () => {
  const transport = new ScriptedTransport();
  const like = item({
    id: 'like-1',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [],
    body: 'A targetless like whose silo subject is temporarily unavailable.',
  });
  let mode: 'unavailable' | 'ok' = 'unavailable';
  const extension = fakeExtension({
    id: 'fake',
    items: [like],
    availability: (id): ItemAvailability<FakeItem> => {
      if (id !== 'like-1') return { kind: 'deleted' };
      return mode === 'unavailable' ? { kind: 'unavailable' } : { kind: 'ok', item: like };
    },
  });
  const w = await walkthrough({ extension, transport, ownSites: ['own.example'] });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.deepEqual(poll.sourcePagesMinted, []);

  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  const deferred = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(deferred !== undefined);
  assert.equal(deferred.goneAt, undefined, 'temporary unavailability never marks the interaction gone');
  assert.equal(fetchItemCalls(w.log), 1);
  assert.equal(await w.repo.findSourcePageByInteraction(deferred.id), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
  assert.equal(transport.requests.length, 0);

  // The next recalculation observes the item available and promotes it.
  mode = 'ok';
  await w.pipeline.recalculateTargetsForRecordedInteractions();
  assert.equal(fetchItemCalls(w.log), 2);
  const promoted = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(promoted !== undefined);
  assert.equal(promoted.goneAt, undefined);
  const page = await w.repo.findSourcePageByInteraction(promoted.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  assert.equal(page.opaqueId, 'opaque-1');
  assert.deepEqual(
    (await w.repo.listTargets(page.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[OWN_POST, 'unsent', 0]],
    'recalculation creates the first target as unsent for the ordinary pending-delivery path',
  );
  assert.equal(transport.requests.length, 0, 'recalculation itself delivers nothing');

  await w.pipeline.deliverPending();
  assert.deepEqual(
    transport.requests.map((request) => [request.source, request.target]),
    [[`${w.baseUrl}/i/opaque-1`, OWN_POST]],
  );
  assert.equal(
    (await w.repo.listTargets(page.id))[0]?.state,
    'sent',
  );
});

test('a thrown single-item availability check defers only that candidate and a later recalculation promotes it', async () => {
  const transport = new ScriptedTransport();
  const flaky = item({
    id: 'flaky',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [],
    body: 'The availability check throws for this interaction.',
  });
  const steady = item({
    id: 'steady',
    classified: 'like-of',
    siloPermalink: LATER_COPY,
    links: [],
    body: 'The availability check succeeds for this interaction.',
  });
  let flakyFails = true;
  const extension = fakeExtension({
    id: 'fake',
    items: [flaky, steady],
    availability: (id): ItemAvailability<FakeItem> => {
      if (id === 'flaky') {
        if (flakyFails) throw new Error('simulated silo timeout during availability check');
        return { kind: 'ok', item: flaky };
      }
      return { kind: 'ok', item: steady };
    },
  });
  const w = await walkthrough({ extension, transport, ownSites: ['own.example'] });
  await w.pipeline.recordPoll(w.account.id);

  await w.pipeline.importSyndicationMappings([
    { siloCopyUrl: COPY, ownSiteUrl: OWN_POST },
    { siloCopyUrl: LATER_COPY, ownSiteUrl: OTHER_OWN_POST },
  ]);

  const flakyRecord = await w.repo.findInteractionBySiloItem(w.account.id, 'flaky');
  const steadyRecord = await w.repo.findInteractionBySiloItem(w.account.id, 'steady');
  assert.ok(flakyRecord !== undefined && steadyRecord !== undefined);
  assert.equal(flakyRecord.goneAt, undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(flakyRecord.id), undefined);
  const steadyPage = await w.repo.findSourcePageByInteraction(steadyRecord.id);
  assert.ok(steadyPage !== undefined, 'the failure of one candidate does not abort the sweep');
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [OTHER_OWN_POST],
  );
  assert.equal(fetchItemCalls(w.log), 2);

  flakyFails = false;
  await w.pipeline.recalculateTargetsForRecordedInteractions();
  assert.equal(fetchItemCalls(w.log), 3, 'the deferred candidate is retried on the next recalculation');
  const flakyAfter = await w.repo.findInteractionBySiloItem(w.account.id, 'flaky');
  assert.ok(flakyAfter !== undefined);
  assert.equal(flakyAfter.goneAt, undefined);
  const flakyPage = await w.repo.findSourcePageByInteraction(flakyAfter.id);
  assert.ok(flakyPage !== undefined);
  await w.pipeline.deliverPending();
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [OTHER_OWN_POST, OWN_POST],
  );
});

test('an extension without single-item fetch proceeds optimistically from stored data', async () => {
  const transport = new ScriptedTransport();
  const like = item({
    id: 'like-1',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [],
    body: 'A targetless like recorded through an extension without single-item fetch.',
  });
  const extension = fakeExtension({
    id: 'fake',
    items: [like],
    capabilities: {
      canEnumerateReactions: true,
      canBackfillHistory: true,
      supportsSingleItemFetch: false,
    },
    availability: () => ({ kind: 'deleted' }),
  });
  const w = await walkthrough({ extension, transport, ownSites: ['own.example'] });
  await w.pipeline.recordPoll(w.account.id);
  await w.pipeline.disconnectAccount(w.account.id);
  const disconnected = await w.repo.getSiloAccount(w.account.id);
  assert.ok(disconnected?.disabledAt !== undefined);

  // Even if a deletion would have been reported, an extension without the
  // capability is never asked and the stored record proceeds while the account
  // is disconnected because no silo credential is needed for that path.
  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  assert.equal(fetchItemCalls(w.log), 0, 'no single-item fetch is attempted without the capability');
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.goneAt, undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  assert.equal(page.opaqueId, 'opaque-1');
  assert.deepEqual(
    (await w.repo.listTargets(page.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[OWN_POST, 'sent', 1]],
  );
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [OWN_POST],
  );
});

test('a fresh observation or edit that supplies the item makes no extra availability call', async () => {
  const transport = new ScriptedTransport();
  const mention = (links: readonly { url: string; role: 'reply-to' | 'in-body' }[]) =>
    item({
      id: 'mention-1',
      classified: 'mention-of',
      siloPermalink: 'https://fake.example/@alice/mention-1',
      links,
      body: 'A mention that gains an own-site link through an edit.',
    });
  const extension = fakeExtension({
    id: 'fake',
    items: [mention([{ url: 'https://friend.example/post/1', role: 'in-body' }])],
    availability: () => ({ kind: 'deleted' }),
  });
  const w = await walkthrough({ extension, transport, ownSites: ['own.example'] });

  await w.pipeline.recordPoll(w.account.id);
  assert.equal(fetchItemCalls(w.log), 0, 'the first targetless observation skips the availability fetch');

  extension.setItems([mention([{ url: OWN_POST, role: 'in-body' }])]);
  const promoted = await w.pipeline.recordPoll(w.account.id);
  assert.equal(fetchItemCalls(w.log), 0, 'the edit carries the current item and skips the availability fetch');
  assert.equal(promoted.sourcePagesMinted.length, 1);
  assert.equal(promoted.sourcePagesMinted[0]?.opaqueId, 'opaque-1');
  assert.deepEqual(promoted.targetsCreated.map((target) => target.targetUrl), [OWN_POST]);
  assert.equal(transport.requests.length, 1);

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.goneAt, undefined);
  assert.ok((await w.repo.findSourcePageByInteraction(interaction.id)) !== undefined);
});

test('a failed write of the gone state leaves the interaction targetless, and the next recalculation retries and persists gone', async () => {
  const transport = new ScriptedTransport();
  const like = item({
    id: 'like-1',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [],
    body: 'A targetless like whose gone write fails once.',
  });
  const w = await walkthrough({ transport, ownSites: ['own.example'], items: [like] });
  await w.pipeline.recordPoll(w.account.id);
  w.extension.setItems([]);

  const realUpdate = w.repo.updateInteraction.bind(w.repo);
  let failures = 1;
  w.repo.updateInteraction = async (interaction) => {
    if (interaction.goneAt !== undefined && failures > 0) {
      failures -= 1;
      throw new Error('simulated gone write failure');
    }
    return await realUpdate(interaction);
  };

  await assert.rejects(
    () => w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]),
    /simulated gone write failure/,
  );
  const afterFailure = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(afterFailure !== undefined);
  assert.equal(afterFailure.goneAt, undefined, 'the failed write leaves the interaction waiting');
  assert.equal(await w.repo.findSourcePageByInteraction(afterFailure.id), undefined);
  assert.equal(transport.requests.length, 0);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
  assert.equal((await w.repo.listSyndicationMappings({ activeOnly: true })).length, 1);
  assert.equal(fetchItemCalls(w.log), 1);

  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  const afterRetry = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(afterRetry !== undefined);
  assert.ok(afterRetry.goneAt !== undefined, 'the retried write persists the gone state');
  assert.equal(fetchItemCalls(w.log), 2);
  assert.equal(await w.repo.findSourcePageByInteraction(afterRetry.id), undefined);
  assert.equal(transport.requests.length, 0);
});

test('a disconnected account with a supporting extension defers mapping and startup promotion instead of minting for a deleted subject', async () => {
  const transport = new ScriptedTransport();
  const like = item({
    id: 'like-1',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [],
    body: 'A targetless like on a disconnected account.',
  });
  const w = await walkthrough({ transport, ownSites: ['own.example'], items: [like] });
  await w.pipeline.recordPoll(w.account.id);
  w.extension.setItems([]);
  await w.pipeline.disconnectAccount(w.account.id);

  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.goneAt, undefined, 'a disconnected account cannot be asked, so nothing is marked gone');
  assert.equal(fetchItemCalls(w.log), 0, 'the disconnected account is never asked with an empty credential');
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(await w.repo.findSourcePageByOpaqueId('opaque-1'), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
  assert.equal(transport.requests.length, 0, 'deferring promotion sends nothing');

  // A startup recalculation over the same disconnected account also defers.
  await w.pipeline.recalculateTargetsForRecordedInteractions();
  assert.equal(fetchItemCalls(w.log), 0);
  assert.equal((await w.repo.getInteraction(interaction.id))?.goneAt, undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(transport.requests.length, 0);

  // Once reconnected, the next recalculation can ask and records the gone state.
  await w.pipeline.connectAccount({ extensionId: w.extension.id, credential: 'a-credential' });
  await w.pipeline.recalculateTargetsForRecordedInteractions();
  assert.equal(fetchItemCalls(w.log), 1);
  assert.ok((await w.repo.getInteraction(interaction.id))?.goneAt !== undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(transport.requests.length, 0);
});

for (const gate of ['disabled', 'credential-error'] as const) {
  test(`a supporting extension defers promotion when the account has a ${gate} mark`, async () => {
    const like = item({
      id: 'like-1',
      classified: 'like-of',
      siloPermalink: COPY,
      links: [],
      body: `A targetless like on an account with a ${gate} mark.`,
    });
    const w = await walkthrough({ ownSites: ['own.example'], items: [like] });
    await w.pipeline.recordPoll(w.account.id);
    w.extension.setItems([]);
    const stored = await w.repo.getSiloAccount(w.account.id);
    assert.ok(stored !== undefined);
    await w.repo.updateSiloAccount({
      ...stored,
      ...(gate === 'disabled'
        ? { disabledAt: w.clock.now(), disabledReason: 'the operator disabled it' }
        : { credentialError: 'the stored credential could not be decrypted' }),
    });

    await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);

    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
    assert.ok(interaction !== undefined);
    assert.equal(fetchItemCalls(w.log), 0, 'the ineligible account never asks the silo');
    assert.equal(interaction.goneAt, undefined);
    assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);

    await w.repo.updateSiloAccount({
      ...stored,
      disabledAt: undefined,
      disabledReason: undefined,
      credentialError: undefined,
    });
    await w.pipeline.recalculateTargetsForRecordedInteractions();
    assert.equal(fetchItemCalls(w.log), 1);
    assert.ok((await w.repo.getInteraction(interaction.id))?.goneAt !== undefined);
  });
}

test('an unregistered extension defers startup promotion instead of minting from stored data', async () => {
  const transport = new ScriptedTransport();
  const mention = item({
    id: 'mention-1',
    classified: 'mention-of',
    siloPermalink: 'https://fake.example/@alice/mention-1',
    links: [link('https://later.example/posts/1')],
    body: 'A targetless mention that becomes targetable when own sites expand.',
  });
  const w = await walkthrough({ transport, ownSites: ['own.example'], items: [mention] });
  await w.pipeline.recordPoll(w.account.id);
  w.extension.setItems([]);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.ok(interaction !== undefined);

  // The new process expanded own sites, but this build has no extension for
  // the account. The stored record alone must not mint a page.
  const restartedTransport = new ScriptedTransport();
  const restarted = new Pipeline({
    repo: w.repo,
    registry: new ExtensionRegistry(),
    transport: restartedTransport,
    baseUrl: w.baseUrl,
    ownSites: ['own.example', 'later.example'],
    clock: w.clock,
    mintOpaqueId: countingIds('opaque'),
    credentialCipher: w.credentialCipher,
    sourcePageRenderer: renderSourcePageHtml,
  });
  await restarted.recalculateTargetsForRecordedInteractions();

  const after = await w.repo.getInteraction(interaction.id);
  assert.equal(after?.goneAt, undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(await w.repo.findSourcePageByOpaqueId('opaque-1'), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
  assert.equal(restartedTransport.requests.length, 0);
});

test('an extension with no declared single-item fetch capability defers promotion', async () => {
  const transport = new ScriptedTransport();
  const like = item({
    id: 'like-1',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [],
    body: 'A targetless like recorded by an extension with an incomplete capability declaration.',
  });
  const extension = fakeExtension({
    id: 'fake',
    items: [like],
    capabilities: {
      canEnumerateReactions: true,
      canBackfillHistory: true,
    } as unknown as Capabilities,
    availability: () => ({ kind: 'deleted' }),
  });
  const w = await walkthrough({ extension, transport, ownSites: ['own.example'] });
  await w.pipeline.recordPoll(w.account.id);
  extension.setItems([]);

  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(interaction !== undefined);
  assert.equal(fetchItemCalls(w.log), 0, 'an undeclared capability is never treated as an explicit lack');
  assert.equal(interaction.goneAt, undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
  assert.equal(transport.requests.length, 0);
});

test('a fresh observation of an already-gone interaction creates no page and logs no repeated gone-with-targets noise', async () => {
  const transport = new ScriptedTransport();
  const like = item({
    id: 'like-1',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [],
    body: 'A targetless like whose subject is deleted before a mapping arrives.',
  });
  const w = await walkthrough({ transport, ownSites: ['own.example'], items: [like] });
  await w.pipeline.recordPoll(w.account.id);
  w.extension.setItems([]);
  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  const gone = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(gone !== undefined && gone.goneAt !== undefined);
  assert.equal(transport.requests.length, 0);

  // The deleted subject is observed again with an own-site link. The gone
  // state stays: no page, target or delivery is created.
  const entriesBefore = w.logger.entries.length;
  w.extension.setItems([
    item({
      id: 'like-1',
      classified: 'like-of',
      siloPermalink: COPY,
      links: [link(OWN_POST)],
      body: 'The gone interaction is observed again with an own-site link.',
    }),
  ]);
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.sourcePagesMinted.length, 0);
  assert.deepEqual(poll.targetsCreated, []);
  assert.equal(transport.requests.length, 0);
  const after = await w.repo.getInteraction(gone.id);
  assert.equal(after?.goneAt?.getTime(), gone.goneAt.getTime());
  assert.equal(await w.repo.findSourcePageByInteraction(gone.id), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
  const entries = w.logger.entries.slice(entriesBefore);
  assert.equal(
    entries.some((entry) => entry.message === 'gone interaction produced no targets'),
    false,
    'an already-gone fresh observation does not repeat the gone explanation log',
  );
  assert.equal(entries.some((entry) => entry.message === 'source page minted'), false);
});
