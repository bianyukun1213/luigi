import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Fetched } from '../../src/extension/interface.ts';
import { siloItemId } from '../../src/extension/interface.ts';
import type { FakeItem } from '../support/doubles/fake-extension.ts';
import { item, link, walkthrough } from '../support/harness/harness.ts';
import { ScriptedTransport } from '../support/doubles/test-doubles.ts';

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
  assert.equal(importedResult.created, 1);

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
  assert.equal(first.created, 2);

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
  assert.equal(second.created, 0);
  assert.equal(second.skippedExisting, 1);
  assert.equal(second.siloPosts, 0);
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
