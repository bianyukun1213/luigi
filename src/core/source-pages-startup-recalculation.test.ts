import { test } from 'node:test';
import assert from 'node:assert/strict';

import { countingIds, item, link, walkthrough } from '../fixtures/harness.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';

/**
 * Ticket 21: startup recalculation reuses the recorded-interaction sweep from
 * mapping changes. A newly matching own-site set promotes targetless
 * interactions and fills missing targets on existing live pages; the first
 * target batch waits for the ordinary pending-delivery path.
 */

const OWN = 'https://own.example';
const LATER = 'https://later.example';
const FRIEND = 'https://friend.example';
const COPY = 'https://fake.example/@alice/mapped-copy';

test('recalculating recorded interactions with expanded own sites promotes targetless matches, adds missing targets to live pages and leaves unrelated interactions targetless', async () => {
  const mintOpaqueId = countingIds('opaque');
  const firstTransport = new ScriptedTransport();
  const first = await walkthrough({
    transport: firstTransport,
    ownSites: ['own.example'],
    mintOpaqueId,
    items: [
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
      item({
        id: 'mapped-later',
        classified: 'like-of',
        siloPermalink: COPY,
        links: [],
        body: 'A persisted mapping becomes usable once its domain is an own site.',
      }),
    ],
  });

  // The mapping already exists on record, while LATER is not yet an own site.
  await first.pipeline.importSyndicationMappings([
    { siloCopyUrl: COPY, ownSiteUrl: `${LATER}/posts/3` },
  ]);
  assert.equal(firstTransport.requests.length, 0);

  const initial = await first.pipeline.recordPoll(first.account.id);
  assert.equal(initial.created, 4);
  assert.equal(initial.sourcePagesMinted.length, 1);
  assert.equal(firstTransport.requests.length, 1);

  const existing = await first.repo.findInteractionBySiloItem(first.account.id, 'existing-page');
  assert.ok(existing !== undefined);
  const existingPage = await first.repo.findSourcePageByInteraction(existing.id);
  assert.ok(existingPage !== undefined);
  assert.equal(existingPage.opaqueId, 'opaque-1');
  const originalTargets = await first.repo.listTargets(existingPage.id);
  assert.deepEqual(
    originalTargets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[`${OWN}/posts/1`, 'sent', 1]],
  );

  for (const id of ['promote-like', 'still-targetless', 'mapped-later']) {
    const interaction = await first.repo.findInteractionBySiloItem(first.account.id, id);
    assert.ok(interaction !== undefined);
    assert.equal(
      await first.repo.findSourcePageByInteraction(interaction.id),
      undefined,
      `${id} starts targetless`,
    );
  }

  // A new process over the same records starts with an expanded own-site set.
  const secondTransport = new ScriptedTransport();
  const second = await walkthrough({
    repo: first.repo,
    clock: first.clock,
    transport: secondTransport,
    ownSites: ['own.example', 'later.example'],
    mintOpaqueId,
    // The extension still holds the recorded subjects, so its single-item
    // availability check answers ok while only the stored record is promoted.
    extension: first.extension,
  });
  assert.equal(second.account.id, first.account.id);

  await second.pipeline.recalculateTargetsForRecordedInteractions();

  assert.equal(secondTransport.requests.length, 0, 'recalculation itself delivers nothing');
  const promoted = await second.repo.findInteractionBySiloItem(second.account.id, 'promote-like');
  const mapped = await second.repo.findInteractionBySiloItem(second.account.id, 'mapped-later');
  const untouched = await second.repo.findInteractionBySiloItem(second.account.id, 'still-targetless');
  assert.ok(promoted !== undefined && mapped !== undefined && untouched !== undefined);

  const promotedPage = await second.repo.findSourcePageByInteraction(promoted.id);
  assert.ok(promotedPage !== undefined);
  assert.equal(promotedPage.state, 'live');
  assert.equal(promotedPage.opaqueId, 'opaque-2');
  assert.deepEqual(
    (await second.repo.listTargets(promotedPage.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[`${LATER}/posts/1`, 'unsent', 0]],
  );

  const mappedPage = await second.repo.findSourcePageByInteraction(mapped.id);
  assert.ok(mappedPage !== undefined);
  assert.equal(mappedPage.state, 'live');
  assert.equal(mappedPage.opaqueId, 'opaque-3');
  assert.deepEqual(
    (await second.repo.listTargets(mappedPage.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[`${LATER}/posts/3`, 'unsent', 0]],
  );

  assert.equal(await second.repo.findSourcePageByInteraction(untouched.id), undefined);
  const expandedPage = await second.repo.findSourcePageByInteraction(existing.id);
  assert.deepEqual(expandedPage, existingPage, 'the live page and its URL stay unchanged');
  const allExpandedTargets = await second.repo.listTargets(existingPage.id);
  assert.equal(allExpandedTargets.length, 2);
  const [oldTarget, newTarget] = allExpandedTargets;
  assert.ok(oldTarget !== undefined && newTarget !== undefined);
  assert.deepEqual(oldTarget, originalTargets[0], 'the existing target row is untouched');
  assert.equal(newTarget.targetUrl, `${LATER}/posts/2`);
  assert.equal(newTarget.state, 'unsent');
  assert.equal(newTarget.attempts, 0);

  // The ordinary pending-delivery path sends only the newly created targets.
  await second.pipeline.deliverPending();
  assert.deepEqual(
    secondTransport.requests.map((request) => [request.source, request.target]).sort(),
    [
      [`https://luigi.example/i/opaque-2`, `${LATER}/posts/1`],
      [`https://luigi.example/i/opaque-3`, `${LATER}/posts/3`],
      [`https://luigi.example/i/opaque-1`, `${LATER}/posts/2`],
    ].sort(),
  );
  assert.equal(
    secondTransport.requests.some((request) => request.target === `${OWN}/posts/1`),
    false,
    'an already sent target is not delivered again',
  );
  assert.deepEqual(
    (await second.repo.listTargets(existingPage.id)).map((target) => [
      target.id,
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [
      [originalTargets[0]?.id, `${OWN}/posts/1`, 'sent', 1],
      [newTarget.id, `${LATER}/posts/2`, 'sent', 1],
    ],
  );

  // Recalculating again with the same configuration duplicates nothing.
  const pagesBefore = {
    promoted: promotedPage,
    mapped: mappedPage,
    existing: expandedPage,
  };
  const existingTargetsBefore = await second.repo.listTargets(existingPage.id);
  await second.pipeline.recalculateTargetsForRecordedInteractions();
  await second.pipeline.deliverPending();
  assert.equal(secondTransport.requests.length, 3);
  assert.deepEqual(await second.repo.findSourcePageByInteraction(promoted.id), pagesBefore.promoted);
  assert.deepEqual(await second.repo.findSourcePageByInteraction(mapped.id), pagesBefore.mapped);
  assert.deepEqual(await second.repo.findSourcePageByInteraction(existing.id), pagesBefore.existing);
  assert.deepEqual(await second.repo.listTargets(existingPage.id), existingTargetsBefore);
  assert.equal(await second.repo.findSourcePageByInteraction(untouched.id), undefined);
});
