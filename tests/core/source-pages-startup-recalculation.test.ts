import { test } from 'node:test';
import assert from 'node:assert/strict';

import { countingIds, item, link, walkthrough } from '../support/harness/harness.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { ScriptedTransport, settle } from '../support/doubles/test-doubles.ts';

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

test('recalculating with a link wrapper resolver promotes a targetless wrapper, adds a missing decoded target and leaves existing rows, tombstones and gone interactions untouched', async () => {
  const wrapperFor = (destination: string): string =>
    `https://wrapper.example/go?to=${encodeURIComponent(destination)}`;
  const expandLinkUrl = (url: string): string | null => {
    const prefix = 'https://wrapper.example/go?to=';
    return url.startsWith(prefix) ? decodeURIComponent(url.slice(prefix.length)) : null;
  };
  const promotedDestination = `${OWN}/posts/1?ref=wrapped#fragment`;
  const addedDestination = `${OWN}/posts/2`;
  const tombstonedDestination = `${OWN}/posts/3`;
  const goneDestination = `${OWN}/posts/4`;
  const existingPageDestination = `${OWN}/posts/10`;
  const tombstonedPageDestination = `${OWN}/posts/30`;

  const promoteItem = item({
    id: 'promote-wrapped',
    classified: 'in-reply-to',
    siloPermalink: 'https://fake.example/@alice/promote-wrapped',
    links: [link(wrapperFor(promotedDestination), 'reply-to')],
    body: 'Targetless while the wrapper is unresolved.',
  });
  const existingItem = item({
    id: 'existing-page',
    classified: 'in-reply-to',
    siloPermalink: 'https://fake.example/@alice/existing-page',
    links: [
      link(existingPageDestination, 'reply-to'),
      link(wrapperFor(addedDestination), 'mentioned'),
    ],
    body: 'Already has a live page with one sent target; the wrapped link resolves later.',
  });
  const tombstonedItem = item({
    id: 'tombstoned-page',
    classified: 'mention-of',
    siloPermalink: 'https://fake.example/@alice/tombstoned-page',
    links: [
      link(tombstonedPageDestination, 'reply-to'),
      link(wrapperFor(tombstonedDestination), 'in-body'),
    ],
    body: 'Its page is tombstoned before the wrapper resolves.',
  });
  const goneItem = item({
    id: 'gone-interaction',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [link(wrapperFor(goneDestination), 'in-body')],
    body: 'A targetless interaction marked gone before the wrapper resolves.',
  });

  const mintOpaqueId = countingIds('opaque');
  const firstTransport = new ScriptedTransport();
  const first = await walkthrough({
    transport: firstTransport,
    ownSites: ['own.example'],
    mintOpaqueId,
    items: [promoteItem, existingItem, tombstonedItem, goneItem],
  });
  const initial = await first.pipeline.recordPoll(first.account.id);
  assert.equal(initial.created, 4);
  assert.equal(initial.sourcePagesMinted.length, 2, 'the two plain-link interactions mint pages');
  assert.equal(firstTransport.requests.length, 2);

  const existing = await first.repo.findInteractionBySiloItem(first.account.id, 'existing-page');
  const tombstoned = await first.repo.findInteractionBySiloItem(first.account.id, 'tombstoned-page');
  const promoted = await first.repo.findInteractionBySiloItem(first.account.id, 'promote-wrapped');
  const gone = await first.repo.findInteractionBySiloItem(first.account.id, 'gone-interaction');
  assert.ok(existing !== undefined && tombstoned !== undefined);
  assert.ok(promoted !== undefined && gone !== undefined);
  const existingPage = await first.repo.findSourcePageByInteraction(existing.id);
  const tombstonedPage = await first.repo.findSourcePageByInteraction(tombstoned.id);
  assert.ok(existingPage !== undefined && tombstonedPage !== undefined);
  assert.equal(await first.repo.findSourcePageByInteraction(promoted.id), undefined);
  assert.equal(await first.repo.findSourcePageByInteraction(gone.id), undefined);
  const originalExistingTargets = await first.repo.listTargets(existingPage.id);
  const originalTombstonedTargets = await first.repo.listTargets(tombstonedPage.id);
  assert.deepEqual(
    originalExistingTargets.map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[existingPageDestination, 'sent', 1]],
  );
  assert.deepEqual(
    originalTombstonedTargets.map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[tombstonedPageDestination, 'sent', 1]],
  );

  // The tombstoned page is already gone; the gone interaction's subject was
  // deleted before a mapping made it targetable.
  const storedTombstone = {
    ...tombstonedPage,
    state: 'tombstone' as const,
    tombstoneCause: 'silo-deleted' as const,
  };
  await first.repo.updateSourcePage(storedTombstone);
  first.extension.setItems([promoteItem, existingItem, tombstonedItem]);
  await first.pipeline.importSyndicationMappings([
    { siloCopyUrl: COPY, ownSiteUrl: `${OWN}/posts/40` },
  ]);
  const goneAfter = await first.repo.findInteractionBySiloItem(
    first.account.id,
    'gone-interaction',
  );
  assert.ok(goneAfter?.goneAt !== undefined);
  assert.equal(firstTransport.requests.length, 2, 'marking gone delivers nothing');

  // A new process starts with the same records and an extension that can now
  // expand the stored wrapper links.
  const secondTransport = new ScriptedTransport();
  const second = await walkthrough({
    repo: first.repo,
    clock: first.clock,
    transport: secondTransport,
    ownSites: ['own.example'],
    mintOpaqueId,
    extension: fakeExtension({
      id: 'fake',
      items: [promoteItem, existingItem, tombstonedItem],
      expandLinkUrl: (url, identity) => {
        assert.equal(identity.accountId, first.account.identity.accountId);
        return expandLinkUrl(url);
      },
    }),
  });
  assert.equal(second.account.id, first.account.id);

  await second.pipeline.recalculateTargetsForRecordedInteractions();
  assert.equal(secondTransport.requests.length, 0, 'recalculation itself delivers nothing');

  const promotedAfter = await second.repo.findInteractionBySiloItem(
    second.account.id,
    'promote-wrapped',
  );
  assert.ok(promotedAfter !== undefined);
  assert.deepEqual(
    promotedAfter.links,
    [link(wrapperFor(promotedDestination), 'reply-to')],
    'the stored targetless interaction keeps its published wrapper link',
  );
  const promotedPage = await second.repo.findSourcePageByInteraction(promotedAfter.id);
  assert.ok(promotedPage !== undefined);
  assert.equal(promotedPage.state, 'live');
  assert.equal(promotedPage.opaqueId, 'opaque-3');
  assert.deepEqual(
    (await second.repo.listTargets(promotedPage.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[promotedDestination, 'unsent', 0]],
  );

  assert.deepEqual(
    await second.repo.findSourcePageByInteraction(existing.id),
    existingPage,
    'the existing live page and its URL stay unchanged',
  );
  const expandedTargets = await second.repo.listTargets(existingPage.id);
  assert.equal(expandedTargets.length, 2);
  const [oldExistingTarget, newExistingTarget] = expandedTargets;
  assert.ok(oldExistingTarget !== undefined && newExistingTarget !== undefined);
  assert.deepEqual(oldExistingTarget, originalExistingTargets[0], 'the existing target row is untouched');
  assert.equal(newExistingTarget.targetUrl, addedDestination);
  assert.equal(newExistingTarget.state, 'unsent');
  assert.equal(newExistingTarget.attempts, 0);

  assert.deepEqual(
    await second.repo.findSourcePageByInteraction(tombstoned.id),
    storedTombstone,
    'a tombstoned page stays tombstoned',
  );
  assert.deepEqual(
    await second.repo.listTargets(tombstonedPage.id),
    originalTombstonedTargets,
    'a tombstoned page gains no target from a resolved wrapper',
  );
  const goneStill = await second.repo.getInteraction(gone.id);
  assert.equal(goneStill?.goneAt?.getTime(), goneAfter.goneAt.getTime());
  assert.deepEqual(goneStill?.links, [link(wrapperFor(goneDestination), 'in-body')]);
  assert.equal(await second.repo.findSourcePageByInteraction(gone.id), undefined);
  assert.equal(
    secondTransport.requests.some((request) => request.target === goneDestination),
    false,
  );

  // The ordinary pending-delivery path sends only the newly created targets.
  await second.pipeline.deliverPending();
  assert.deepEqual(
    secondTransport.requests
      .map((request) => [request.source, request.target])
      .sort(),
    [
      [`https://luigi.example/i/opaque-1`, addedDestination],
      [`https://luigi.example/i/opaque-3`, promotedDestination],
    ].sort(),
  );
  assert.deepEqual(
    (await second.repo.listTargets(existingPage.id)).map((target) => [
      target.id,
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [
      [oldExistingTarget.id, existingPageDestination, 'sent', 1],
      [newExistingTarget.id, addedDestination, 'sent', 1],
    ],
  );
  assert.equal(
    secondTransport.requests.some((request) => request.target === existingPageDestination),
    false,
    'the already sent target is not delivered again',
  );
  assert.equal(
    secondTransport.requests.some((request) => request.target === tombstonedDestination),
    false,
  );
  assert.equal(
    secondTransport.requests.some((request) => request.target.startsWith('https://wrapper.example/')),
    false,
    'the wrapper URL is never sent as a target',
  );
  assert.deepEqual(await second.repo.listTargets(tombstonedPage.id), originalTombstonedTargets);

  // Stored source pages render an exact-match link to the decoded destination.
  const renderedPromoted = await second.pipeline.renderSourcePage(promotedPage.opaqueId);
  assert.ok(renderedPromoted !== undefined);
  assert.ok(renderedPromoted.html.includes(`href="${promotedDestination}"`));
  assert.equal(renderedPromoted.html.includes('https://wrapper.example/'), false);
  const renderedExisting = await second.pipeline.renderSourcePage(existingPage.opaqueId);
  assert.ok(renderedExisting !== undefined);
  assert.ok(renderedExisting.html.includes(`href="${addedDestination}"`));
  await settle();

  // Recalculating again duplicates no page or target.
  const existingTargetsBefore = await second.repo.listTargets(existingPage.id);
  await second.pipeline.recalculateTargetsForRecordedInteractions();
  await second.pipeline.deliverPending();
  assert.equal(secondTransport.requests.length, 2);
  assert.deepEqual(await second.repo.findSourcePageByInteraction(promotedAfter.id), promotedPage);
  assert.deepEqual(await second.repo.listTargets(existingPage.id), existingTargetsBefore);
  assert.equal(await second.repo.findSourcePageByInteraction(gone.id), undefined);
});
