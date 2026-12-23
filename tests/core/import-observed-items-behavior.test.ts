import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Fetched } from '../../src/extension/interface.ts';
import { siloItemId } from '../../src/extension/interface.ts';
import type { FakeItem } from '../support/doubles/fake-extension.ts';
import { item, link, walkthrough } from '../support/harness/harness.ts';
import { FakeUploader, ScriptedTransport } from '../support/doubles/test-doubles.ts';

/**
 * Issue #80: directly asserted behavior rules of the create-only observed-item
 * import seam whose records have no provenance marker and whose omitted
 * observations survive another import unchanged.
 */

const OWN = 'https://own.example';

function observed(items: readonly FakeItem[]): readonly Fetched<FakeItem>[] {
  return items.map((entry) => ({ itemId: siloItemId(entry.id), item: entry }));
}

test('import records carry no provenance marker and match the ordinary live-recorded record shape', async () => {
  const w = await walkthrough({ items: [] });
  const liveItem = item({
    id: 'live-one',
    classified: 'in-reply-to',
    nativeId: 'live-author',
    author: '@live@fake.example',
    body: 'Seen live.',
    links: [link(`${OWN}/live`)],
    profile: { displayName: 'Live', handle: '@live' },
  });
  w.extension.setItems([liveItem]);
  await w.pipeline.recordPoll(w.account.id);

  const importedItem = item({
    id: 'imported-one',
    classified: 'in-reply-to',
    nativeId: 'imported-author',
    author: '@imported@fake.example',
    body: 'Found in history.',
    links: [link(`${OWN}/imported`)],
    profile: { displayName: 'Imported', handle: '@imported' },
  });
  const importedResult = await w.pipeline.importObservedItems(
    w.account.id,
    observed([importedItem]),
  );
  assert.equal(importedResult.outcomes.new, 1);

  const live = await w.repo.findInteractionBySiloItem(w.account.id, 'live-one');
  const imported = await w.repo.findInteractionBySiloItem(w.account.id, 'imported-one');
  assert.ok(live !== undefined && imported !== undefined);

  const livePage = await w.repo.findSourcePageByInteraction(live.id);
  const importedPage = await w.repo.findSourcePageByInteraction(imported.id);
  assert.ok(livePage !== undefined && importedPage !== undefined);
  const liveTarget = (await w.repo.listTargets(livePage.id))[0];
  const importedTarget = (await w.repo.listTargets(importedPage.id))[0];
  assert.ok(liveTarget !== undefined && importedTarget !== undefined);
  const liveAuthor = await w.repo.findAuthorByNativeId('fake', 'live-author');
  const importedAuthor = await w.repo.findAuthorByNativeId('fake', 'imported-author');
  assert.ok(liveAuthor !== undefined && importedAuthor !== undefined);

  for (const [label, liveRecord, importedRecord] of [
    ['interaction', live, imported],
    ['source page', livePage, importedPage],
    ['target', liveTarget, importedTarget],
    ['author', liveAuthor, importedAuthor],
  ] as const) {
    assert.deepEqual(
      Object.keys(importedRecord).sort(),
      Object.keys(liveRecord).sort(),
      `${label}: import stores the same fields as an ordinary observation`,
    );
    for (const key of Object.keys(importedRecord)) {
      assert.equal(
        /import|provenance|marker/i.test(key),
        false,
        `${label}: ${key} is not a provenance marker`,
      );
    }
  }
});

test('an import containing fewer observations leaves omitted interactions, pages and targets unchanged with no deletion or tombstone', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ items: [], transport });
  const kept = item({
    id: 'kept',
    classified: 'in-reply-to',
    nativeId: 'kept-author',
    author: '@kept@fake.example',
    links: [link(`${OWN}/kept`)],
  });
  const omitted = item({
    id: 'omitted',
    classified: 'like-of',
    nativeId: 'omitted-author',
    author: '@omitted@fake.example',
    links: [link(`${OWN}/omitted`)],
  });
  const first = await w.pipeline.importObservedItems(
    w.account.id,
    observed([kept, omitted]),
  );
  assert.equal(first.outcomes.new, 2);

  const omittedInteraction = await w.repo.findInteractionBySiloItem(
    w.account.id,
    'omitted',
  );
  assert.ok(omittedInteraction !== undefined);
  const omittedPage = await w.repo.findSourcePageByInteraction(omittedInteraction.id);
  assert.ok(omittedPage !== undefined);
  const omittedTargets = await w.repo.listTargets(omittedPage.id);
  assert.equal(omittedTargets.length, 1);
  const omittedAuthor = await w.repo.findAuthorByNativeId('fake', 'omitted-author');
  assert.ok(omittedAuthor !== undefined);
  const requestsBefore = transport.requests.length;

  // The second bundle contains only the kept observation. The omitted one is
  // absent from the input rather than reported as deleted.
  const second = await w.pipeline.importObservedItems(w.account.id, observed([kept]));
  assert.equal(second.outcomes.new, 0);
  assert.equal(second.outcomes.unchanged, 1);
  assert.equal(second.outcomes.siloPosts, 0);
  assert.deepEqual(
    await w.repo.getInteraction(omittedInteraction.id),
    omittedInteraction,
    'the omitted interaction is unchanged',
  );
  assert.deepEqual(
    await w.repo.findSourcePageByInteraction(omittedInteraction.id),
    omittedPage,
    'the omitted source page remains live',
  );
  assert.equal(omittedPage.state, 'live');
  assert.equal(omittedPage.tombstoneCause, undefined);
  assert.deepEqual(
    await w.repo.listTargets(omittedPage.id),
    omittedTargets,
    'the omitted targets are unchanged',
  );
  assert.deepEqual(
    await w.repo.getAuthor(omittedAuthor.id),
    omittedAuthor,
    'the omitted author is unchanged',
  );
  assert.equal(
    transport.requests.length,
    requestsBefore,
    'absence from an import stages no redelivery',
  );
});

test('preview reports an observed edit while import updates the record and re-notifies its targets', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ items: [], transport });
  const original = item({
    id: 'edited',
    classified: 'in-reply-to',
    nativeId: 'edited-author',
    author: '@edited@fake.example',
    body: 'Before the edit.',
    links: [link(`${OWN}/before`)],
  });
  await w.pipeline.importObservedItems(w.account.id, observed([original]));
  const before = await w.repo.findInteractionBySiloItem(w.account.id, 'edited');
  assert.ok(before !== undefined);
  const page = await w.repo.findSourcePageByInteraction(before.id);
  assert.ok(page !== undefined);
  const requestsBefore = transport.requests.length;
  const edited = item({
    id: 'edited',
    classified: 'in-reply-to',
    nativeId: 'edited-author',
    author: '@edited@fake.example',
    body: 'After the edit.',
    links: [link(`${OWN}/before`), link(`${OWN}/added`)],
  });

  const preview = await w.pipeline.previewObservedItems(w.account.id, observed([edited]));
  assert.equal(preview.outcomes.updated, 1);
  assert.equal(preview.outcomes.new, 0);
  assert.equal(preview.outcomes.sourcePages, 0);
  assert.equal(preview.outcomes.targets, 1);
  assert.equal(preview.outcomes.requeuedTargets, 1);
  assert.equal((await w.repo.getInteraction(before.id))?.body, 'Before the edit.');
  assert.equal((await w.repo.listTargets(page.id)).length, 1);
  assert.equal(transport.requests.length, requestsBefore);

  const committed = await w.pipeline.importObservedItems(w.account.id, observed([edited]));
  assert.equal(committed.outcomes.updated, 1);
  assert.equal(committed.outcomes.new, 0);
  assert.equal(committed.outcomes.sourcePages, 0);
  assert.equal(committed.outcomes.targets, 1);
  assert.equal(committed.outcomes.requeuedTargets, 1);
  assert.equal((await w.repo.getInteraction(before.id))?.body, 'After the edit.');
  assert.equal((await w.repo.listTargets(page.id)).length, 2);
  assert.ok(transport.requests.length > requestsBefore);

  const repeated = await w.pipeline.previewObservedItems(w.account.id, observed([edited]));
  assert.equal(repeated.outcomes.updated, 0);
  assert.equal(repeated.outcomes.unchanged, 1);
  assert.equal(repeated.outcomes.targets, 0);
  assert.equal(repeated.outcomes.requeuedTargets, 0);
});

test('existing interactions bypass blocklist admission and still refuse non-public updates', async () => {
  const w = await walkthrough({ items: [] });
  const original = item({
    id: 'guarded',
    classified: 'in-reply-to',
    author: '@blocked@fake.example',
    channelKey: 'channel:ops',
    body: 'Visible original.',
    links: [link(`${OWN}/post/1`)],
  });
  await w.pipeline.importObservedItems(w.account.id, observed([original]));
  await w.pipeline.blocklist.add({
    scope: 'fake:channel:ops',
    authorIdentity: '@blocked@fake.example',
  });
  const edited = item({
    id: 'guarded',
    classified: 'in-reply-to',
    author: '@blocked@fake.example',
    channelKey: 'channel:ops',
    body: 'Edited by the blocklisted author.',
    links: [link(`${OWN}/post/1`)],
  });

  const preview = await w.pipeline.previewObservedItems(w.account.id, observed([edited]));
  assert.equal(preview.outcomes.updated, 1);
  assert.equal(preview.outcomes.refusedBlocklist, 0);
  const updated = await w.pipeline.importObservedItems(w.account.id, observed([edited]));
  assert.equal(updated.outcomes.updated, 1);
  assert.equal(updated.outcomes.refusedBlocklist, 0);
  const stored = await w.repo.findInteractionBySiloItem(w.account.id, 'guarded');
  assert.equal(stored?.body, 'Edited by the blocklisted author.');

  const hidden = item({
    id: 'guarded',
    classified: 'in-reply-to',
    author: '@blocked@fake.example',
    channelKey: 'channel:ops',
    isPublic: false,
    body: 'Hidden edit.',
    links: [link(`${OWN}/post/1`)],
  });
  const refusedPreview = await w.pipeline.previewObservedItems(
    w.account.id,
    observed([hidden]),
  );
  assert.equal(refusedPreview.outcomes.refusedNotPublic, 1);
  assert.equal(refusedPreview.outcomes.updated, 0);
  const refused = await w.pipeline.importObservedItems(w.account.id, observed([hidden]));
  assert.equal(refused.outcomes.refusedNotPublic, 1);
  assert.equal(refused.outcomes.updated, 0);
  assert.equal(
    (await w.repo.findInteractionBySiloItem(w.account.id, 'guarded'))?.body,
    'Edited by the blocklisted author.',
  );
});

test('a new mapping adds a target to an unchanged existing interaction without calling the interaction updated', async () => {
  const w = await walkthrough({ items: [] });
  const original = item({
    id: 'mapped',
    classified: 'in-reply-to',
    body: 'Stable content.',
    links: [link(`${OWN}/original`)],
  });
  await w.pipeline.importObservedItems(w.account.id, observed([original]));
  const stored = await w.repo.findInteractionBySiloItem(w.account.id, 'mapped');
  assert.ok(stored !== undefined);
  // Store the mapping directly so the usual mapping-import recalculation does
  // not add the target before the import preview observes it.
  await w.repo.upsertSyndicationMapping({
    siloCopyUrl: stored.siloPermalink!,
    ownSiteUrl: `${OWN}/mapped`,
    manual: true,
  });

  const preview = await w.pipeline.previewObservedItems(w.account.id, observed([original]));
  assert.equal(preview.outcomes.updated, 0);
  assert.equal(preview.outcomes.unchanged, 1);
  assert.equal(preview.outcomes.targets, 1);
  assert.equal(preview.outcomes.requeuedTargets, 0);
  const committed = await w.pipeline.importObservedItems(w.account.id, observed([original]));
  assert.deepEqual(committed.outcomes, preview.outcomes);
  assert.deepEqual(committed.targetsCreated.map((target) => target.targetUrl), [`${OWN}/mapped`]);
});

test('preview follows shared-author profile fan-out across observations in one batch', async () => {
  const w = await walkthrough({ items: [] });
  const make = (id: string, displayName: string) =>
    item({
      id,
      classified: 'in-reply-to',
      nativeId: 'shared-author',
      author: '@shared@fake.example',
      body: `Stable body for ${id}.`,
      links: [link(`${OWN}/${id}`)],
      profile: { displayName },
    });
  await w.pipeline.importObservedItems(
    w.account.id,
    observed([make('first', 'Old Name'), make('second', 'Old Name')]),
  );
  const edited = [make('first', 'New Name'), make('second', 'New Name')];

  const preview = await w.pipeline.previewObservedItems(w.account.id, observed(edited));
  assert.equal(preview.outcomes.updated, 1);
  assert.equal(preview.outcomes.unchanged, 1);
  const committed = await w.pipeline.importObservedItems(w.account.id, observed(edited));
  assert.deepEqual(committed.outcomes, preview.outcomes);
  const second = await w.repo.findInteractionBySiloItem(w.account.id, 'second');
  const author = await w.repo.findAuthorByNativeId('fake', 'shared-author');
  assert.equal(author?.displayName, 'New Name');
  assert.equal(second?.authorDisplayName, 'New Name');
});

test('preview follows an avatar version advance shared by later observations in the batch', async () => {
  const w = await walkthrough({ items: [], avatarStorage: new FakeUploader() });
  const make = (id: string, displayName: string, descriptor: string) =>
    item({
      id,
      classified: 'in-reply-to',
      nativeId: 'avatar-author',
      author: '@avatar@fake.example',
      body: `Stable body for ${id}.`,
      links: [link(`${OWN}/${id}`)],
      profile: { displayName, avatar: { kind: 'descriptor', descriptor } },
    });
  await w.pipeline.importObservedItems(
    w.account.id,
    observed([
      make('first', 'Old Name', 'https://fake.example/avatar-a'),
      make('second', 'Old Name', 'https://fake.example/avatar-a'),
    ]),
  );
  const edited = [
    make('first', 'New Name', 'https://fake.example/avatar-b'),
    make('second', 'New Name', 'https://fake.example/avatar-b'),
  ];

  const preview = await w.pipeline.previewObservedItems(w.account.id, observed(edited));
  assert.equal(preview.outcomes.updated, 1);
  assert.equal(preview.outcomes.unchanged, 1);
  const committed = await w.pipeline.importObservedItems(w.account.id, observed(edited));
  assert.deepEqual(committed.outcomes, preview.outcomes);
  const jobs = await w.repo.listAllAvatarJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.descriptor, 'https://fake.example/avatar-b');
});

test('an authorless interaction acquiring a shared author keeps its absent stored profile fields', async () => {
  const w = await walkthrough({ items: [] });
  const original = item({
    id: 'profile-owner',
    classified: 'in-reply-to',
    body: 'Stable body.',
    links: [link(`${OWN}/original`)],
    profile: {
      displayName: 'Stored Name',
      handle: '@stored_handle',
      profileUrl: 'https://fake.example/@stored',
    },
  });
  await w.pipeline.importObservedItems(w.account.id, observed([original]));
  const partial = item({
    id: 'profile-owner',
    classified: 'in-reply-to',
    nativeId: 'new-shared-author',
    author: '@new@fake.example',
    body: 'Stable body.',
    links: [link(`${OWN}/original`)],
    profile: { displayName: 'Partial New Name' },
  });

  const preview = await w.pipeline.previewObservedItems(w.account.id, observed([partial]));
  assert.equal(preview.outcomes.updated, 1);
  const committed = await w.pipeline.importObservedItems(w.account.id, observed([partial]));
  assert.equal(committed.outcomes.updated, 1);
  const stored = await w.repo.findInteractionBySiloItem(w.account.id, 'profile-owner');
  const author = await w.repo.findAuthorByNativeId('fake', 'new-shared-author');
  assert.equal(stored?.authorDisplayName, 'Partial New Name');
  assert.equal(stored?.authorHandle, '@stored_handle');
  assert.equal(stored?.authorProfileUrl, 'https://fake.example/@stored');
  assert.equal(author?.displayName, 'Partial New Name');
  assert.equal(author?.handle, '@stored_handle');
  assert.equal(author?.profileUrl, 'https://fake.example/@stored');
});
