import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { siloItemId } from '../../src/extension/interface.ts';
import type { Fetched } from '../../src/extension/interface.ts';
import type { FakeExtension, FakeItem } from '../support/doubles/fake-extension.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { jpegBytes } from '../support/fixtures/avatar-images.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  BASE_URL,
  DEFAULT_OWN_DOMAINS,
  countingIds,
  item,
  link,
  testCredentialCipher,
  walkthrough,
} from '../support/harness/harness.ts';
import {
  CollectingLogger,
  FakeClock,
  FakeUploader,
  ScriptedTransport,
  deferred,
  erroredOutcome,
  failedOutcome,
  sentOutcome,
  settle,
  stubFetch,
  type Deferred,
} from '../support/doubles/test-doubles.ts';
import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import type { Clock } from '../../src/core/clock.ts';
import { InvalidClassificationError } from '../../src/core/errors.ts';
import type { ImportObservedItemsResult, PollResult } from '../../src/core/pipeline.ts';
import { Pipeline } from '../../src/core/pipeline.ts';
import type {
  InteractionRecord,
  Repository,
  SourcePageRecord,
  TargetRecord,
} from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';

/**
 * Issue #55: the generic create-only import seam. Every behaviour below is
 * observed only through the public Pipeline methods and the repository state
 * they leave behind.
 */

const OWN = 'https://own.example';
const NOW = '2026-01-01T00:00:00.000Z';

function observed(items: readonly FakeItem[]): readonly Fetched<FakeItem>[] {
  return items.map((entry) => ({ itemId: siloItemId(entry.id), item: entry }));
}

test('import updates an existing interaction and records a missing item, delivering the re-notification and new target', async () => {
  const existing = item({
    id: 'existing-1',
    classified: 'in-reply-to',
    author: '@live@fake.example',
    nativeId: 'live-author',
    body: 'Seen live.',
    links: [link(`${OWN}/post/1`)],
    profile: {
      displayName: 'Live Author',
      handle: '@live@fake.example',
      profileUrl: 'https://fake.example/@live',
    },
  });
  const transport = new ScriptedTransport();
  const w = await walkthrough({ items: [existing], transport });
  const firstPoll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(firstPoll.created, 1);
  const storedInteraction = await w.repo.findInteractionBySiloItem(w.account.id, 'existing-1');
  assert.ok(storedInteraction !== undefined);
  const storedAuthor = await w.repo.findAuthorByNativeId('fake', 'live-author');
  assert.ok(storedAuthor !== undefined);
  const storedPage = await w.repo.findSourcePageByInteraction(storedInteraction.id);
  assert.ok(storedPage !== undefined);
  const storedTargets = await w.repo.listTargets(storedPage.id);
  assert.equal(storedTargets.length, 1);
  const storedAccount = await w.repo.getSiloAccount(w.account.id);
  assert.ok(storedAccount !== undefined);

  const callsBefore = w.log.calls.length;
  const requestsBefore = transport.requests.length;

  const editedExisting = item({
    id: 'existing-1',
    classified: 'repost-of',
    author: '@live@fake.example',
    nativeId: 'live-author',
    body: 'Stale offline text.',
    links: [link(`${OWN}/post/99`)],
    profile: { displayName: 'Stale Name', handle: '@stale', profileUrl: 'https://stale.example' },
  });
  const missing = item({
    id: 'missing-1',
    classified: 'like-of',
    author: '@offline@fake.example',
    nativeId: 'offline-author',
    body: 'Found in history.',
    links: [link(`${OWN}/post/2`)],
    profile: { displayName: 'Offline Author' },
  });

  const result = await w.pipeline.importObservedItems(
    w.account.id,
    observed([editedExisting, missing]),
  );

  assert.equal(result.fetched, 2);
  assert.equal(result.outcomes.new, 1);
  assert.equal(result.outcomes.updated, 1);
  assert.equal(result.outcomes.unchanged, 0);
  assert.equal(result.outcomes.siloPosts, 0);
  assert.equal(result.outcomes.ignored, 0);
  assert.equal(result.outcomes.refusedNotPublic + result.outcomes.refusedBlocklist, 0);
  assert.equal(result.outcomes.requeuedTargets, 1);
  assert.equal(result.sourcePagesMinted.length, 1);
  assert.equal(result.targetsCreated.length, 2);
  assert.deepEqual(
    result.targetsCreated.map((target) => target.targetUrl).sort(),
    [`${OWN}/post/2`, `${OWN}/post/99`],
  );
  assert.equal(result.delivery.attempted, 3);
  assert.equal(result.delivery.sent, 3);
  assert.deepEqual(
    transport.requests.slice(requestsBefore).map((request) => request.target).sort(),
    [`${OWN}/post/1`, `${OWN}/post/2`, `${OWN}/post/99`],
    'the edited interaction re-notifies its old target and adds the new link',
  );

  const calls = w.log.calls.slice(callsBefore);
  assert.deepEqual(
    calls.filter((call) => call.method === 'classify').map((call) => call.values[0]),
    ['existing-1', 'missing-1'],
  );
  assert.deepEqual(
    calls.filter((call) => call.method === 'normalize').map((call) => call.values[0]),
    ['existing-1', 'missing-1'],
  );

  const updatedInteraction = await w.repo.getInteraction(storedInteraction.id);
  assert.ok(updatedInteraction !== undefined);
  assert.equal(updatedInteraction.body, 'Stale offline text.');
  assert.equal(updatedInteraction.type, 'repost-of');
  assert.deepEqual(updatedInteraction.links, [link(`${OWN}/post/99`)]);
  const updatedAuthor = await w.repo.getAuthor(storedAuthor.id);
  assert.ok(updatedAuthor !== undefined);
  assert.equal(updatedAuthor.displayName, 'Stale Name');
  assert.deepEqual(
    await w.repo.getSourcePage(storedPage.id),
    storedPage,
    'an edited existing page keeps its identity',
  );
  assert.deepEqual(
    (await w.repo.listTargets(storedPage.id)).map((target) => target.targetUrl).sort(),
    [`${OWN}/post/1`, `${OWN}/post/99`],
    'the old target row stays and the new link gains one',
  );
  assert.deepEqual(
    await w.repo.getSiloAccount(w.account.id),
    storedAccount,
    'import left every account field alone',
  );
  void storedTargets;

  const missingInteraction = await w.repo.findInteractionBySiloItem(w.account.id, 'missing-1');
  assert.ok(missingInteraction !== undefined);
  assert.equal(missingInteraction.body, 'Found in history.');
  const missingPage = await w.repo.findSourcePageByInteraction(missingInteraction.id);
  assert.ok(missingPage !== undefined);
  assert.equal(missingPage.state, 'live');
  const missingTargets = await w.repo.listTargets(missingPage.id);
  assert.equal(missingTargets.length, 1);
  assert.equal(missingTargets[0]?.state, 'sent', 'the new target received ordinary delivery');
});

test('import applies visibility and blocklist admission only to missing observations', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ transport });
  const blockedAuthor = '@blocked@fake.example';
  await w.pipeline.blocklist.add({
    scope: 'fake:channel:ops',
    authorIdentity: blockedAuthor,
  });
  const blocked = item({
    id: 'blocked-1',
    author: blockedAuthor,
    channelKey: 'channel:ops',
    links: [link(`${OWN}/post/1`)],
  });
  const nonPublic = item({
    id: 'private-1',
    isPublic: false,
    links: [link(`${OWN}/post/2`)],
  });
  const admitted = item({
    id: 'admitted-1',
    nativeId: 'admitted-author',
    links: [link(`${OWN}/post/3`)],
  });

  const result = await w.pipeline.importObservedItems(
    w.account.id,
    observed([blocked, nonPublic, admitted]),
  );

  assert.equal(result.fetched, 3);
  assert.equal(result.outcomes.new, 1);
  assert.equal(result.outcomes.ignored, 0);
  assert.equal(result.outcomes.refusedNotPublic + result.outcomes.refusedBlocklist, 2);
  assert.equal(result.outcomes.unchanged, 0);
  assert.deepEqual(
    (await w.repo.listInteractions(w.account.id)).map((entry) => entry.siloItemId),
    ['admitted-1'],
  );
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [`${OWN}/post/3`],
    'only the admitted interaction was delivered',
  );
  assert.equal((await w.repo.listAuthors()).length, 1, 'only the admitted author was recorded');

  const examined = w.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 2);
  const blockedExamined = examined.find((entry) => entry.siloItemId === 'blocked-1');
  assert.ok(blockedExamined !== undefined);
  assert.equal(blockedExamined.channelScope, 'fake:channel:ops');
  assert.equal(blockedExamined.reason, 'author is blocklisted for this channel');
  const privateExamined = examined.find((entry) => entry.siloItemId === 'private-1');
  assert.ok(privateExamined !== undefined);
  assert.equal(privateExamined.reason, 'not public on the silo');
  assert.equal(privateExamined.channelScope, undefined);

  // Admission stays prospective: removing the entry admits a later import.
  assert.equal(
    await w.pipeline.blocklist.remove({ scope: 'fake:channel:ops', authorIdentity: blockedAuthor }),
    true,
  );
  const retried = await w.pipeline.importObservedItems(w.account.id, observed([blocked]));
  assert.equal(retried.outcomes.new, 1);
  assert.equal(retried.outcomes.refusedNotPublic + retried.outcomes.refusedBlocklist, 0);
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [`${OWN}/post/3`, `${OWN}/post/1`],
  );
});

test('import handles silo-post context and unclassifiable items without creating interactions or delivery', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ transport });
  const context = item({
    id: 'channel-post-1',
    classified: 'silo-post',
    author: '@alice@fake.example',
    body: 'The post the comments belong to.',
    links: [link(`${OWN}/post/1`)],
  });
  const noise = item({ id: 'reaction-1', classified: null });

  const first = await w.pipeline.importObservedItems(w.account.id, observed([context, noise]));
  assert.equal(first.fetched, 2);
  assert.equal(first.outcomes.siloPosts, 1);
  assert.equal(first.outcomes.ignored, 1);
  assert.equal(first.outcomes.new, 0);
  assert.equal(first.outcomes.refusedNotPublic + first.outcomes.refusedBlocklist, 0);
  assert.equal(first.delivery.attempted, 0);
  assert.deepEqual(first.sourcePagesMinted, []);
  assert.deepEqual(first.targetsCreated, []);
  assert.equal(transport.requests.length, 0);

  assert.deepEqual(await w.repo.listInteractions(w.account.id), []);
  assert.deepEqual(await w.repo.listAuthors(), [], 'silo-post context creates no shared author');
  const siloPosts = await w.repo.listSiloPosts(w.account.id);
  assert.equal(siloPosts.length, 1);
  assert.equal(siloPosts[0]?.siloItemId, 'channel-post-1');
  assert.equal(siloPosts[0]?.body, 'The post the comments belong to.');
  assert.deepEqual(await w.repo.listAllAvatarJobs(), []);

  const repeated = await w.pipeline.importObservedItems(w.account.id, observed([context]));
  assert.equal(repeated.outcomes.siloPosts, 1);
  assert.equal(repeated.outcomes.new, 0);
  assert.equal(repeated.outcomes.unchanged, 0);
  assert.deepEqual(
    await w.repo.listSiloPosts(w.account.id),
    siloPosts,
    'an unchanged repeated silo-post observation rewrites nothing',
  );
});

test('repeated import updates an edited interaction, queues its new target and re-notifies its old one', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ transport });
  const first = item({
    id: 'reply-1',
    classified: 'in-reply-to',
    nativeId: 'bob',
    author: '@bob@fake.example',
    body: 'Original body.',
    links: [link(`${OWN}/post/1`)],
    profile: { displayName: 'Bob' },
  });

  const created = await w.pipeline.importObservedItems(w.account.id, observed([first]));
  assert.equal(created.outcomes.new, 1);
  assert.equal(transport.requests.length, 1);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(interaction !== undefined);
  const author = await w.repo.findAuthorByNativeId('fake', 'bob');
  assert.ok(author !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const targets = await w.repo.listTargets(page.id);
  assert.equal(targets.length, 1);
  const account = await w.repo.getSiloAccount(w.account.id);
  assert.ok(account !== undefined);
  const callsBefore = w.log.calls.length;

  const changedObservation = item({
    id: 'reply-1',
    classified: 'repost-of',
    nativeId: 'bob',
    author: '@other@fake.example',
    body: 'Old archive body.',
    links: [link(`${OWN}/post/99`)],
    profile: { displayName: 'Changed Name', handle: '@changed' },
  });
  const repeated = await w.pipeline.importObservedItems(
    w.account.id,
    observed([changedObservation]),
  );

  assert.equal(repeated.fetched, 1);
  assert.equal(repeated.outcomes.new, 0);
  assert.equal(repeated.outcomes.updated, 1);
  assert.equal(repeated.outcomes.requeuedTargets, 1);
  assert.equal(repeated.outcomes.targets, 1);
  assert.equal(repeated.delivery.attempted, 2);
  assert.equal(repeated.delivery.sent, 2);
  assert.deepEqual(repeated.sourcePagesMinted, []);
  assert.deepEqual(repeated.targetsCreated.map((target) => target.targetUrl), [`${OWN}/post/99`]);
  assert.equal(transport.requests.length, 3);
  assert.deepEqual(
    w.log.calls.slice(callsBefore).filter((call) => call.method === 'classify').map((call) => call.values[0]),
    ['reply-1'],
  );
  const storedInteraction = await w.repo.getInteraction(interaction.id);
  assert.ok(storedInteraction !== undefined);
  assert.equal(storedInteraction.body, 'Old archive body.');
  assert.equal(storedInteraction.type, 'repost-of');
  const storedAuthor = await w.repo.getAuthor(author.id);
  assert.ok(storedAuthor !== undefined);
  assert.equal(storedAuthor.displayName, 'Changed Name');
  assert.equal(storedAuthor.handle, '@changed');
  assert.deepEqual(await w.repo.getSourcePage(page.id), page);
  assert.deepEqual(
    (await w.repo.listTargets(page.id)).map((target) => target.targetUrl).sort(),
    [`${OWN}/post/1`, `${OWN}/post/99`],
  );
  assert.deepEqual(await w.repo.getSiloAccount(w.account.id), account);
  assert.equal(targets.length, 1);
});

test('import leaves cursor, last-polled time and loss windows untouched while polling still advances them', async () => {
  const w = await walkthrough({ items: [], nextCursor: 'cursor-1' });
  await w.pipeline.recordPoll(w.account.id);
  const polled = await w.repo.getSiloAccount(w.account.id);
  assert.ok(polled !== undefined);
  assert.equal(polled.cursor, 'cursor-1');
  await w.repo.updateSiloAccount({
    ...polled,
    lossWindows: [
      {
        from: new Date('2025-12-31T23:00:00.000Z'),
        to: new Date('2025-12-31T23:30:00.000Z'),
        reason: 'silo gap before polling started',
      },
    ],
  });
  const before = await w.repo.getSiloAccount(w.account.id);
  assert.ok(before !== undefined);
  const callsBefore = w.log.calls.length;
  w.clock.advance(60_000);

  const result = await w.pipeline.importObservedItems(
    w.account.id,
    observed([
      item({
        id: 'offline-1',
        classified: 'like-of',
        nativeId: 'offline-author',
        links: [link(`${OWN}/post/1`)],
      }),
    ]),
  );
  assert.equal(result.outcomes.new, 1);
  assert.deepEqual(
    await w.repo.getSiloAccount(w.account.id),
    before,
    'import changed no account field at all',
  );
  const methods = w.log.calls.slice(callsBefore).map((call) => call.method);
  assert.equal(methods.includes('fetchItems'), false, 'import never polls the silo');
  assert.equal(methods.includes('fetchItem'), false, 'import never refetches an item');
  assert.equal(methods.includes('deriveIdentity'), false);

  const later = new Date(w.clock.now());
  await w.pipeline.recordPoll(w.account.id);
  const polledAfter = await w.repo.getSiloAccount(w.account.id);
  assert.ok(polledAfter !== undefined);
  assert.equal(polledAfter.cursor, 'cursor-1', 'polling still saves its cursor verbatim');
  assert.equal(polledAfter.lastPolledAt?.getTime(), later.getTime());
  assert.deepEqual(polledAfter.lossWindows, before.lossWindows);
});

test('import runs ordinary author, profile, avatar, source-page, target and delivery recording for missing items', async () => {
  const transport = new ScriptedTransport();
  const uploader = new FakeUploader();
  let wakes = 0;
  const w = await walkthrough({
    transport,
    avatarStorage: uploader,
    onAvatarWork: () => {
      wakes += 1;
    },
  });
  const bytes = jpegBytes(5);
  const missing = item({
    id: 'reply-avatar',
    classified: 'in-reply-to',
    nativeId: 'bob-native',
    author: '@bob@fake.example',
    body: 'Imported reply with a portrait.',
    links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
    profile: {
      displayName: 'Bob B.',
      handle: '@bob@fake.example',
      profileUrl: 'https://fake.example/@bob',
      avatar: { kind: 'bytes', bytes, mediaType: 'image/jpeg' },
    },
  });

  const result = await w.pipeline.importObservedItems(w.account.id, observed([missing]));
  assert.equal(result.outcomes.new, 1);
  assert.equal(result.targetsCreated.length, 2);
  assert.equal(result.delivery.attempted, 2);
  assert.equal(result.delivery.sent, 2);
  assert.equal(wakes, 1, 'ordinary avatar work was enqueued and woke the avatar loop');
  assert.equal(uploader.uploads.length, 0, 'import only enqueues the avatar job');

  const author = await w.repo.findAuthorByNativeId('fake', 'bob-native');
  assert.ok(author !== undefined);
  assert.equal(author.displayName, 'Bob B.');
  assert.equal(author.handle, '@bob@fake.example');
  assert.equal(author.profileUrl, 'https://fake.example/@bob');
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-avatar');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorId, author.id);
  assert.equal(interaction.authorDisplayName, 'Bob B.');
  assert.equal(interaction.avatarVersion, 1);
  assert.equal(interaction.authorAvatarUrl, undefined);
  const job = await w.repo.getAvatarJob(author.id);
  assert.ok(job !== undefined);
  assert.equal(job.mode, 'upload');
  assert.equal(job.snapshotVersion, 1);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  const targets = await w.repo.listTargets(page.id);
  assert.deepEqual(
    targets.map((target) => [target.targetUrl, target.state]),
    [
      [`${OWN}/post/1`, 'sent'],
      [`${OWN}/post/2`, 'sent'],
    ],
  );

  // The fixture silo still knows the imported subject if a render triggers refresh.
  w.extension.setItems([missing]);
  const beforeUpload = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(beforeUpload !== undefined);
  const avatarRun = await w.pipeline.runAvatarJobs();
  assert.equal(avatarRun.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  const uploadedUrl = uploader.publicUrl(uploader.uploads[0]!.key);
  const afterUpload = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-avatar');
  assert.equal(afterUpload?.authorAvatarUrl, uploadedUrl);
  assert.equal(afterUpload?.contentHash, interaction.contentHash, 'avatar work is presentation only');
  assert.equal(transport.requests.length, 2, 'uploading the avatar did not redeliver');
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.notEqual(rendered.etag, beforeUpload.etag);
  assert.ok(rendered.html.includes(uploadedUrl));
});

test('a missing observation by an existing author reuses that author and its ordinary live-page fan-out without resending', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ transport });
  const existing = item({
    id: 'live-1',
    classified: 'in-reply-to',
    nativeId: 'shared-author',
    author: '@shared@fake.example',
    body: 'Seen live.',
    links: [link(`${OWN}/post/1`)],
    profile: { displayName: 'Old Name', handle: '@old', profileUrl: 'https://old.example' },
  });
  w.extension.setItems([existing]);
  await w.pipeline.recordPoll(w.account.id);
  const liveInteraction = await w.repo.findInteractionBySiloItem(w.account.id, 'live-1');
  assert.ok(liveInteraction !== undefined);
  const author = await w.repo.findAuthorByNativeId('fake', 'shared-author');
  assert.ok(author !== undefined);
  const livePage = await w.repo.findSourcePageByInteraction(liveInteraction.id);
  assert.ok(livePage !== undefined);
  const liveTargets = await w.repo.listTargets(livePage.id);
  assert.equal(liveTargets[0]?.state, 'sent');
  const requestsBefore = transport.requests.length;

  const missing = item({
    id: 'history-1',
    classified: 'like-of',
    nativeId: 'shared-author',
    author: '@shared@fake.example',
    body: 'Found in history.',
    links: [link(`${OWN}/post/2`)],
    profile: { displayName: 'New Name', handle: '@new', profileUrl: 'https://new.example' },
  });
  const result = await w.pipeline.importObservedItems(
    w.account.id,
    observed([existing, missing]),
  );

  assert.equal(result.outcomes.unchanged, 1);
  assert.equal(result.outcomes.new, 1);
  assert.deepEqual(
    transport.requests.slice(requestsBefore).map((request) => request.target),
    [`${OWN}/post/2`],
    'the existing target stayed sent while the new target was delivered',
  );
  const updatedAuthor = await w.repo.getAuthor(author.id);
  assert.equal(updatedAuthor?.displayName, 'New Name');
  const updatedLive = await w.repo.getInteraction(liveInteraction.id);
  assert.equal(updatedLive?.body, 'Seen live.', 'the existing observation kept its live content');
  assert.equal(updatedLive?.authorDisplayName, 'New Name', 'ordinary author fan-out reached the live page');
  assert.equal((await w.repo.findInteractionBySiloItem(w.account.id, 'history-1'))?.authorId, author.id);
});

test('a missing observation with a partial profile merges additively into the stored author and its live pages', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ transport });
  const existing = item({
    id: 'live-profile-1',
    classified: 'in-reply-to',
    nativeId: 'partial-profile-author',
    author: '@partial@fake.example',
    body: 'Seen live.',
    links: [link(`${OWN}/post/1`)],
    profile: {
      displayName: 'Old Display',
      handle: '@old_handle',
      profileUrl: 'https://old.example',
    },
  });
  w.extension.setItems([existing]);
  await w.pipeline.recordPoll(w.account.id);
  const author = await w.repo.findAuthorByNativeId('fake', 'partial-profile-author');
  assert.ok(author !== undefined);
  const liveInteraction = await w.repo.findInteractionBySiloItem(w.account.id, 'live-profile-1');
  assert.ok(liveInteraction !== undefined);

  const missing = item({
    id: 'history-profile-1',
    classified: 'like-of',
    nativeId: 'partial-profile-author',
    author: '@partial@fake.example',
    body: 'Found in history.',
    links: [link(`${OWN}/post/2`)],
    profile: { displayName: 'Imported Display' },
  });
  const result = await w.pipeline.importObservedItems(w.account.id, observed([missing]));
  assert.equal(result.outcomes.new, 1);

  const updatedAuthor = await w.repo.getAuthor(author.id);
  assert.equal(updatedAuthor?.displayName, 'Imported Display', 'the supplied value updates the author');
  assert.equal(updatedAuthor?.handle, '@old_handle', 'the absent handle keeps its stored value');
  assert.equal(updatedAuthor?.profileUrl, 'https://old.example', 'the absent profile URL keeps its stored value');
  const updatedLive = await w.repo.getInteraction(liveInteraction.id);
  assert.equal(updatedLive?.authorDisplayName, 'Imported Display');
  assert.equal(updatedLive?.authorHandle, '@old_handle');
  assert.equal(updatedLive?.authorProfileUrl, 'https://old.example');
  const imported = await w.repo.findInteractionBySiloItem(w.account.id, 'history-profile-1');
  assert.equal(imported?.authorDisplayName, 'Imported Display');
  assert.equal(imported?.authorHandle, '@old_handle');
  assert.equal(imported?.authorProfileUrl, 'https://old.example');
});

test('a delivery failure on an imported target stays an ordinary failed attempt and a repeat import does not resend it', async () => {
  const transport = new ScriptedTransport(() => failedOutcome(404));
  const w = await walkthrough({ transport });
  const missing = item({
    id: 'reply-fails',
    classified: 'in-reply-to',
    links: [link(`${OWN}/post/1`)],
  });
  const first = await w.pipeline.importObservedItems(w.account.id, observed([missing]));
  assert.equal(first.outcomes.new, 1);
  assert.equal(first.delivery.attempted, 1);
  assert.equal(first.delivery.failed, 1);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-fails');
  assert.ok(interaction !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const [target] = await w.repo.listTargets(page.id);
  assert.equal(target?.state, 'failed');
  assert.equal(target?.attempts, 1);
  assert.equal(transport.requests.length, 1);

  const repeated = await w.pipeline.importObservedItems(w.account.id, observed([missing]));
  assert.equal(repeated.outcomes.unchanged, 1);
  assert.equal(repeated.outcomes.new, 0);
  assert.equal(repeated.delivery.attempted, 0);
  assert.equal(transport.requests.length, 1, 'a repeat import never turns into a resend');
  assert.deepEqual(await w.repo.listTargets(page.id), [target]);
});

test('an invalid classification mid-batch throws after earlier ordinary writes and leaves poll metadata untouched', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ transport, nextCursor: 'cursor-1' });
  await w.pipeline.recordPoll(w.account.id);
  const before = await w.repo.getSiloAccount(w.account.id);
  assert.ok(before !== undefined);
  w.clock.advance(10_000);

  const good = item({
    id: 'good-1',
    classified: 'in-reply-to',
    links: [link(`${OWN}/post/1`)],
  });
  const bad = item({ id: 'bad-1', classified: 'not-a-real-type' });
  const later = item({ id: 'later-1', classified: 'like-of', links: [link(`${OWN}/post/2`)] });
  await assert.rejects(
    w.pipeline.importObservedItems(w.account.id, observed([good, bad, later])),
    (error: unknown) => error instanceof InvalidClassificationError,
  );

  assert.deepEqual(await w.repo.getSiloAccount(w.account.id), before);
  assert.equal(transport.requests.length, 0, 'delivery waits for the batch to finish');
  const interactions = await w.repo.listInteractions(w.account.id);
  assert.deepEqual(interactions.map((entry) => entry.siloItemId), ['good-1']);
  const goodRecord = interactions[0]!;
  const page = await w.repo.findSourcePageByInteraction(goodRecord.id);
  assert.ok(page !== undefined);
  const targets = await w.repo.listTargets(page.id);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.state, 'unsent');
  assert.equal(targets[0]?.attempts, 0);
  assert.equal(
    await w.repo.findInteractionBySiloItem(w.account.id, 'later-1'),
    undefined,
    'items after the failure were not processed',
  );

  // A retry leaves the unchanged earlier record alone. Its pending target from
  // the aborted batch joins this import's ordinary delivery pass.
  const retried = await w.pipeline.importObservedItems(
    w.account.id,
    observed([
      good,
      item({ id: 'bad-1', classified: 'like-of', links: [link(`${OWN}/post/2`)] }),
      later,
    ]),
  );
  assert.equal(retried.outcomes.unchanged, 1);
  assert.equal(retried.outcomes.new, 2);
  assert.equal(retried.outcomes.requeuedTargets, 0);
  assert.equal(retried.delivery.attempted, 3);
  assert.equal(retried.delivery.sent, 3);
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [`${OWN}/post/1`, `${OWN}/post/2`, `${OWN}/post/2`],
  );
  const [afterRetry] = await w.repo.listTargets(page.id);
  assert.equal(afterRetry?.state, 'sent');
  assert.equal(afterRetry?.attempts, 1);
});

test('a repository read failure during import propagates before any write and leaves poll metadata untouched', async () => {
  const memory = new InMemoryRepository({
    clock: new FakeClock(NOW),
    newId: countingIds('rec'),
  });
  const repo = new Proxy(memory, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== 'findInteractionBySiloItem' || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async () => {
        throw new Error('interaction lookup failed');
      };
    },
  }) as Repository;
  const transport = new ScriptedTransport();
  const w = await walkthrough({ repo, transport });
  const before = await w.repo.getSiloAccount(w.account.id);
  assert.ok(before !== undefined);

  await assert.rejects(
    w.pipeline.importObservedItems(
      w.account.id,
      observed([
        item({
          id: 'reply-1',
          classified: 'in-reply-to',
          nativeId: 'bob',
          links: [link(`${OWN}/post/1`)],
        }),
      ]),
    ),
    /interaction lookup failed/,
  );
  assert.deepEqual(await w.repo.getSiloAccount(w.account.id), before);
  assert.deepEqual(await w.repo.listInteractions(w.account.id), []);
  assert.deepEqual(await w.repo.listAuthors(), []);
  assert.equal(transport.requests.length, 0);
});

test('import delivery attempts its new target and another target that is already due', async () => {
  let phase: 'poll' | 'import' | 'ordinary' = 'poll';
  const transport = new ScriptedTransport(() =>
    phase === 'poll' ? erroredOutcome('server-error') : sentOutcome(200),
  );
  const existing = item({
    id: 'existing-due',
    classified: 'like-of',
    links: [link(`${OWN}/post/existing`)],
  });
  const w = await walkthrough({ transport, items: [existing] });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.delivery.errored, 1);
  const existingInteraction = await w.repo.findInteractionBySiloItem(w.account.id, 'existing-due');
  assert.ok(existingInteraction !== undefined);
  const existingPage = await w.repo.findSourcePageByInteraction(existingInteraction.id);
  assert.ok(existingPage !== undefined);
  const [existingBefore] = await w.repo.listTargets(existingPage.id);
  assert.equal(existingBefore?.state, 'error');
  w.clock.advance(60_000);
  assert.equal(
    (await w.repo.listTargetsAwaitingDelivery(w.clock.now())).some(
      (target) => target.id === existingBefore?.id,
    ),
    true,
    'the existing errored target is due for ordinary retry',
  );

  phase = 'import';
  const imported = await w.pipeline.importObservedItems(
    w.account.id,
    observed([
      item({ id: 'new-due', classified: 'like-of', links: [link(`${OWN}/post/new`)] }),
    ]),
  );
  assert.equal(imported.outcomes.new, 1);
  assert.equal(imported.delivery.attempted, 2);
  assert.equal(imported.delivery.sent, 2);
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [`${OWN}/post/existing`, `${OWN}/post/existing`, `${OWN}/post/new`],
    'the import uses the same due-delivery pass as polling',
  );
  const [existingAfterImport] = await w.repo.listTargets(existingPage.id);
  assert.equal(existingAfterImport?.state, 'sent');
  assert.equal(existingAfterImport?.attempts, (existingBefore?.attempts ?? 0) + 1);
  assert.equal(phase, 'import');
});

test('a successful source-page refresh leaves an existing examined-feed entry in place', async () => {
  const transport = new ScriptedTransport();
  const initial = item({
    id: 'mention-1',
    classified: 'mention-of',
    nativeId: 'bob',
    body: 'Public live body.',
    links: [link(`${OWN}/post/1`)],
  });
  const w = await walkthrough({ items: [initial], transport });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);

  // The same recorded interaction is later refused as non-public, which is
  // how its in-memory examined explanation appears while the page stays live.
  w.extension.setItems([
    item({
      id: 'mention-1',
      classified: 'mention-of',
      nativeId: 'bob',
      body: 'Hidden observation.',
      isPublic: false,
      links: [link(`${OWN}/post/1`)],
    }),
  ]);
  const suppressed = await w.pipeline.recordPoll(w.account.id);
  assert.equal(suppressed.suppressed, 1);
  const examinedBefore = w.pipeline.examinedWithoutWebmention();
  assert.equal(examinedBefore.some((entry) => entry.siloItemId === 'mention-1'), true);

  w.extension.setItems([
    item({
      id: 'mention-1',
      classified: 'mention-of',
      nativeId: 'bob',
      body: 'Refreshed public body.',
      links: [link(`${OWN}/post/1`)],
    }),
  ]);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  await waitFor(
    () =>
      w.logger.entries.some(
        (entry) =>
          entry.message === 'source page refresh finished' &&
          (entry.data as Record<string, unknown> | undefined)?.['outcome'] === 'ok',
      ),
    'the successful source-page refresh to finish',
  );

  const refreshed = await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.equal(refreshed?.body, 'Refreshed public body.', 'the refresh recorded its result');
  assert.deepEqual(
    w.pipeline.examinedWithoutWebmention(),
    examinedBefore,
    'refresh did not retire the examined-feed entry',
  );
});

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

interface LookupPauseGate {
  readonly entered: Promise<void>;
  release(): void;
}

/**
 * Pause the first `findInteractionBySiloItem` after `arm()` returns its result,
 * so a test can start another operation at that exact interleaving point.
 */
function pausableInteractionLookup(base: Repository): {
  readonly repo: Repository;
  arm(): LookupPauseGate;
} {
  let gate:
    | { readonly entered: Deferred<void>; readonly release: Deferred<void>; fired: boolean }
    | undefined;
  const repo = new Proxy(base, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== 'findInteractionBySiloItem' || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (...args: unknown[]) => {
        const result = await value.apply(target, args);
        if (gate !== undefined && !gate.fired) {
          gate.fired = true;
          gate.entered.resolve();
          await gate.release.promise;
        }
        return result;
      };
    },
  }) as Repository;
  return {
    repo,
    arm(): LookupPauseGate {
      const entered = deferred<void>();
      const release = deferred<void>();
      gate = { entered, release, fired: false };
      return { entered: entered.promise, release: () => release.resolve() };
    },
  };
}

test('concurrent poll and import over an existing interaction leave stored data and targets untouched in both start orders', async () => {
  for (const first of ['poll', 'import'] as const) {
    const clock = new FakeClock(NOW);
    const memory = new InMemoryRepository({ clock, newId: countingIds('rec') });
    const pausable = pausableInteractionLookup(memory);
    const transport = new ScriptedTransport();
    const existing = item({
      id: 'existing-1',
      classified: 'in-reply-to',
      nativeId: 'bob',
      author: '@bob@fake.example',
      body: 'Stored live body.',
      links: [link(`${OWN}/post/1`)],
      profile: { displayName: 'Bob' },
    });
    const w = await walkthrough({
      repo: pausable.repo,
      clock,
      transport,
      items: [existing],
    });
    await w.pipeline.recordPoll(w.account.id);
    const snapshot = await recordedState(pausable.repo, w.account.id, w.pipeline);
    const requestsBefore = transport.requests.length;
    const gate = pausable.arm();

    let pollPromise: Promise<PollResult> | undefined;
    let importPromise: Promise<ImportObservedItemsResult> | undefined;
    if (first === 'poll') {
      pollPromise = w.pipeline.recordPoll(w.account.id);
    } else {
      importPromise = w.pipeline.importObservedItems(w.account.id, observed([existing]));
    }
    await gate.entered;
    if (first === 'poll') {
      importPromise = w.pipeline.importObservedItems(w.account.id, observed([existing]));
    } else {
      pollPromise = w.pipeline.recordPoll(w.account.id);
    }
    await settle();
    gate.release();
    const [pollResult, importResult] = await Promise.all([pollPromise!, importPromise!]);

    assert.equal(importResult.outcomes.unchanged, 1, `${first}-first: import reports the skip`);
    assert.equal(importResult.outcomes.new, 0);
    assert.equal(importResult.delivery.attempted, 0);
    assert.equal(pollResult.created, 0);
    assert.equal(pollResult.unchanged, 1);
    assert.equal(pollResult.delivery.attempted, 0);
    assert.equal(transport.requests.length, requestsBefore, `${first}-first: no redelivery`);
    assert.deepEqual(
      await recordedState(pausable.repo, w.account.id, w.pipeline),
      snapshot,
      `${first}-first: stored records and targets stayed untouched`,
    );
  }
});

test('a concurrent poll and import for the same missing item serialize in both start orders', async () => {
  for (const first of ['poll', 'import'] as const) {
    const clock = new FakeClock(NOW);
    const memory = new InMemoryRepository({ clock, newId: countingIds('rec') });
    const pausable = pausableInteractionLookup(memory);
    const transport = new ScriptedTransport();
    const missing = item({
      id: 'race-1',
      classified: 'in-reply-to',
      nativeId: 'bob',
      author: '@bob@fake.example',
      body: 'Concurrent reply.',
      links: [link(`${OWN}/post/1`)],
      profile: { displayName: 'Bob' },
    });
    const w = await walkthrough({ repo: pausable.repo, clock, transport });
    const gate = pausable.arm();

    let pollPromise: Promise<PollResult> | undefined;
    let importPromise: Promise<ImportObservedItemsResult> | undefined;
    if (first === 'poll') {
      w.extension.setItems([missing]);
      pollPromise = w.pipeline.recordPoll(w.account.id);
    } else {
      importPromise = w.pipeline.importObservedItems(w.account.id, observed([missing]));
    }
    await gate.entered;
    if (first === 'poll') {
      importPromise = w.pipeline.importObservedItems(w.account.id, observed([missing]));
    } else {
      w.extension.setItems([missing]);
      pollPromise = w.pipeline.recordPoll(w.account.id);
    }
    await settle();
    gate.release();
    const [pollResult, importResult] = await Promise.all([pollPromise!, importPromise!]);

    if (first === 'poll') {
      assert.equal(pollResult.created, 1);
      assert.equal(importResult.outcomes.unchanged, 1);
      assert.equal(importResult.outcomes.new, 0);
      assert.equal(importResult.delivery.attempted, 0);
    } else {
      assert.equal(importResult.outcomes.new, 1);
      assert.equal(importResult.outcomes.unchanged, 0);
      assert.equal(pollResult.created, 0);
      assert.equal(pollResult.unchanged, 1);
    }
    assert.equal(pollResult.delivery.attempted + importResult.delivery.attempted, 1);
    assert.deepEqual(
      transport.requests.map((request) => request.target),
      [`${OWN}/post/1`],
      `${first}-first: the one created target was delivered once`,
    );
    const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'race-1');
    assert.ok(interaction !== undefined);
    assert.equal(interaction.body, 'Concurrent reply.');
    const page = await w.repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const targets = await w.repo.listTargets(page.id);
    assert.equal(targets.length, 1);
    assert.equal(targets[0]?.state, 'sent');
    assert.equal(targets[0]?.attempts, 1);
    assert.equal(await w.repo.getSiloAccount(w.account.id).then((account) => account?.cursor), undefined);
  }
});

test('two concurrent imports of one missing item create once and report the other as skipped', async () => {
  const clock = new FakeClock(NOW);
  const memory = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const pausable = pausableInteractionLookup(memory);
  const transport = new ScriptedTransport();
  const missing = item({
    id: 'race-import-1',
    classified: 'like-of',
    body: 'Imported once.',
    links: [link(`${OWN}/post/1`)],
  });
  const w = await walkthrough({ repo: pausable.repo, clock, transport });
  const gate = pausable.arm();
  const first = w.pipeline.importObservedItems(w.account.id, observed([missing]));
  await gate.entered;
  const second = w.pipeline.importObservedItems(w.account.id, observed([missing]));
  await settle();
  gate.release();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult.outcomes.new + secondResult.outcomes.new, 1);
  assert.equal(firstResult.outcomes.unchanged + secondResult.outcomes.unchanged, 1);
  assert.equal(transport.requests.length, 1);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'race-import-1');
  assert.ok(interaction !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const targets = await w.repo.listTargets(page.id);
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(targets[0]?.attempts, 1);
});

interface ImportStorage {
  open(clock: Clock, newId?: () => string): SqliteRepository;
}

function sqliteImportStorage(t: TestContext): ImportStorage {
  const parent = mkdtempSync(join(tmpdir(), 'luigi-import-'));
  const dataDirectory = join(parent, 'data');
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) {
      await repo.close();
    }
    await removeScratchDirectory(parent);
  });
  return {
    open(clock: Clock, newId: () => string = countingIds('rec')): SqliteRepository {
      const repo = new SqliteRepository({ dataDirectory, clock, newId });
      opened.push(repo);
      return repo;
    },
  };
}

function pipelineOver(
  repo: Repository,
  clock: Clock,
  extension: FakeExtension,
  transport: ScriptedTransport,
  mintOpaqueId: () => string = countingIds('opaque'),
): Pipeline {
  const registry = new ExtensionRegistry();
  registry.register(extension);
  return new Pipeline({
    repo,
    registry,
    transport,
    baseUrl: BASE_URL,
    ownSites: DEFAULT_OWN_DOMAINS,
    clock,
    logger: new CollectingLogger(),
    mintOpaqueId,
    fetch: stubFetch(),
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
  });
}

async function recordedState(repo: Repository, accountId: string, pipeline: Pipeline) {
  const interactions: InteractionRecord[] = await repo.listInteractions(accountId);
  const pages: SourcePageRecord[] = [];
  const targets: TargetRecord[] = [];
  for (const interaction of interactions) {
    const page = await repo.findSourcePageByInteraction(interaction.id);
    if (page === undefined) continue;
    pages.push(page);
    targets.push(...(await repo.listTargets(page.id)));
  }
  return {
    account: await repo.getSiloAccount(accountId),
    interactions,
    authors: await repo.listAuthors(),
    siloPosts: await repo.listSiloPosts(accountId),
    pages,
    targets,
    avatarJobs: await repo.listAllAvatarJobs(),
    pending: await repo.listPendingDeliveryTargets(),
    examined: pipeline.examinedWithoutWebmention(),
  };
}

test('imported interactions, authors, source pages and deliveries persist across a SQLite restart', async (t) => {
  const storage = sqliteImportStorage(t);
  const clock = new FakeClock(NOW);
  const firstRepo = storage.open(clock);
  const firstTransport = new ScriptedTransport();
  const existing = item({
    id: 'existing-1',
    classified: 'in-reply-to',
    nativeId: 'live-author',
    author: '@live@fake.example',
    body: 'Seen live.',
    links: [link(`${OWN}/post/1`)],
    profile: { displayName: 'Live Author', handle: '@live', profileUrl: 'https://live.example' },
  });
  const w = await walkthrough({
    repo: firstRepo,
    clock,
    transport: firstTransport,
    items: [existing],
    nextCursor: 'cursor-1',
    mintOpaqueId: countingIds('opaque'),
  });
  await w.pipeline.recordPoll(w.account.id);
  const beforeImport = await w.repo.getSiloAccount(w.account.id);
  assert.ok(beforeImport !== undefined);
  clock.advance(30_000);

  const editedExisting = item({
    id: 'existing-1',
    classified: 'repost-of',
    nativeId: 'live-author',
    author: '@live@fake.example',
    body: 'Archive text.',
    links: [link(`${OWN}/post/9`)],
    profile: { displayName: 'Stale', handle: '@stale' },
  });
  const missing = item({
    id: 'missing-1',
    classified: 'like-of',
    nativeId: 'imported-author',
    author: '@imported@fake.example',
    body: 'Recovered interaction.',
    links: [link(`${OWN}/post/2`)],
    profile: { displayName: 'Imported Author', handle: '@imported' },
  });
  const imported = await w.pipeline.importObservedItems(
    w.account.id,
    observed([editedExisting, missing]),
  );
  assert.equal(imported.outcomes.new, 1);
  assert.equal(imported.outcomes.updated, 1);
  assert.equal(imported.outcomes.requeuedTargets, 1);
  assert.equal(imported.outcomes.targets, 2);
  assert.equal(imported.delivery.sent, 3);
  assert.deepEqual(await w.repo.getSiloAccount(w.account.id), beforeImport);

  const beforeRestart = await recordedState(w.repo, w.account.id, w.pipeline);
  assert.equal(beforeRestart.interactions.length, 2);
  assert.equal(beforeRestart.authors.length, 2);
  assert.equal(beforeRestart.pages.length, 2);
  assert.equal(beforeRestart.targets.length, 3);
  assert.equal(beforeRestart.targets.every((target) => target.state === 'sent'), true);
  await firstRepo.close();

  const secondRepo = storage.open(clock, countingIds('rec2'));
  const secondTransport = new ScriptedTransport();
  const secondExtension = fakeExtension({ id: 'fake', items: [existing, missing] });
  const secondPipeline = pipelineOver(
    secondRepo,
    clock,
    secondExtension,
    secondTransport,
    countingIds('opaque2'),
  );
  const afterReopen = await recordedState(secondRepo, w.account.id, secondPipeline);
  assert.deepEqual(afterReopen, beforeRestart, 'every imported record survived the restart');

  const callsBefore = secondExtension.log.calls.length;
  const repeated = await secondPipeline.importObservedItems(
    w.account.id,
    observed([editedExisting, missing]),
  );
  assert.equal(repeated.fetched, 2);
  assert.equal(repeated.outcomes.new, 0);
  assert.equal(repeated.outcomes.unchanged, 2);
  assert.equal(repeated.delivery.attempted, 0);
  assert.equal(secondTransport.requests.length, 0);
  assert.deepEqual(
    secondExtension.log.calls
      .slice(callsBefore)
      .filter((call) => call.method === 'classify')
      .map((call) => call.values[0]),
    ['existing-1', 'missing-1'],
  );
  assert.deepEqual(await recordedState(secondRepo, w.account.id, secondPipeline), beforeRestart);

  const afterRestartItem = item({
    id: 'after-restart-1',
    classified: 'mention-of',
    body: 'Imported after reopening.',
    links: [link(`${OWN}/post/3`)],
  });
  const afterRestart = await secondPipeline.importObservedItems(
    w.account.id,
    observed([afterRestartItem]),
  );
  assert.equal(afterRestart.outcomes.new, 1);
  assert.equal(afterRestart.delivery.sent, 1);
  assert.deepEqual(
    secondTransport.requests.map((request) => request.target),
    [`${OWN}/post/3`],
  );
  await secondRepo.close();

  const thirdRepo = storage.open(clock, countingIds('rec3'));
  const thirdPipeline = pipelineOver(
    thirdRepo,
    clock,
    fakeExtension({ id: 'fake', items: [] }),
    new ScriptedTransport(),
    countingIds('opaque3'),
  );
  const afterSecondRestart = await recordedState(thirdRepo, w.account.id, thirdPipeline);
  assert.equal(
    afterSecondRestart.interactions.some((interaction) => interaction.siloItemId === 'after-restart-1'),
    true,
  );
  assert.equal(afterSecondRestart.targets.length, 4);
  assert.equal(afterSecondRestart.account?.cursor, 'cursor-1');
  assert.equal(afterSecondRestart.account?.lastPolledAt?.getTime(), new Date(NOW).getTime());
});

async function runImportParity(repo: Repository, clock: FakeClock) {
  const transport = new ScriptedTransport();
  const existing = item({
    id: 'existing-1',
    classified: 'in-reply-to',
    nativeId: 'live-author',
    author: '@live@fake.example',
    body: 'Live body.',
    links: [link(`${OWN}/post/1`)],
    profile: {
      displayName: 'Live Author',
      handle: '@live',
      profileUrl: 'https://live.example',
    },
  });
  const context = item({
    id: 'channel-post-1',
    classified: 'silo-post',
    author: '@alice@fake.example',
    body: 'Initial context.',
    links: [link(`${OWN}/post/1`)],
  });
  const w = await walkthrough({
    repo,
    clock,
    transport,
    items: [existing, context],
    nextCursor: 'cursor-1',
    random: () => 0.5,
  });
  await w.pipeline.recordPoll(w.account.id);
  const polled = await w.repo.getSiloAccount(w.account.id);
  assert.ok(polled !== undefined);
  await w.repo.updateSiloAccount({
    ...polled,
    lossWindows: [
      {
        from: new Date('2025-12-31T23:00:00.000Z'),
        to: new Date('2025-12-31T23:30:00.000Z'),
        reason: 'gap before polling started',
      },
    ],
  });
  const accountBeforeImport = await w.repo.getSiloAccount(w.account.id);
  await w.pipeline.blocklist.add({
    scope: 'fake:channel:ops',
    authorIdentity: '@blocked@fake.example',
  });
  clock.advance(5_000);

  const editedExisting = item({
    id: 'existing-1',
    classified: 'repost-of',
    nativeId: 'live-author',
    author: '@live@fake.example',
    body: 'Stale archive body.',
    links: [link(`${OWN}/post/9`)],
    profile: { displayName: 'Stale Name', handle: '@stale' },
  });
  const missing = item({
    id: 'missing-1',
    classified: 'in-reply-to',
    nativeId: 'imported-author',
    author: '@imported@fake.example',
    body: 'Recovered comment.',
    links: [link(`${OWN}/post/2`), link(`${OWN}/post/3`)],
    profile: { displayName: 'Imported Author', handle: '@imported' },
  });
  const targetless = item({
    id: 'missing-targetless',
    classified: 'mention-of',
    author: '@quiet@fake.example',
    body: 'No own-site link.',
    links: [link('https://friend.example/post/1')],
  });
  const blocked = item({
    id: 'missing-blocked',
    classified: 'like-of',
    author: '@blocked@fake.example',
    channelKey: 'channel:ops',
    links: [link(`${OWN}/post/4`)],
  });
  const nonPublic = item({
    id: 'missing-private',
    classified: 'like-of',
    isPublic: false,
    links: [link(`${OWN}/post/5`)],
  });
  const contextEdit = item({
    id: 'channel-post-1',
    classified: 'silo-post',
    author: '@alice@fake.example',
    body: 'Edited context from the bundle.',
    links: [link(`${OWN}/post/1`)],
  });
  const noise = item({ id: 'noise-1', classified: null });
  const firstBatch = [editedExisting, missing, targetless, blocked, nonPublic, contextEdit, noise];

  const firstImport = await w.pipeline.importObservedItems(
    w.account.id,
    observed(firstBatch),
  );
  const afterFirst = await recordedState(w.repo, w.account.id, w.pipeline);
  assert.deepEqual(afterFirst.account, accountBeforeImport);
  const repeated = await w.pipeline.importObservedItems(
    w.account.id,
    observed([editedExisting, missing, targetless, contextEdit]),
  );
  const afterRepeated = await recordedState(w.repo, w.account.id, w.pipeline);
  assert.deepEqual(afterRepeated.account, accountBeforeImport);

  return {
    firstImport,
    repeated,
    accountBeforeImport,
    afterFirst,
    afterRepeated,
    requests: transport.requests.map((request) => request.target),
  };
}

test('the in-memory and SQLite repositories reach the same state through mixed import batches', async (t) => {
  const storage = sqliteImportStorage(t);
  const sqliteClock = new FakeClock(NOW);
  const memoryClock = new FakeClock(NOW);
  const overSqlite = await runImportParity(storage.open(sqliteClock), sqliteClock);
  const overMemory = await runImportParity(
    new InMemoryRepository({ clock: memoryClock, newId: countingIds('rec') }),
    memoryClock,
  );

  // Ciphertext uses a random nonce; JSON normalization also drops the optional
  // properties the memory repository materializes as explicit `undefined`.
  const comparable = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (key, entry: unknown) => (key === 'credential' ? undefined : entry)),
    );
  assert.deepEqual(comparable(overSqlite), comparable(overMemory));
  assert.equal(overSqlite.firstImport.fetched, 7);
  assert.equal(overSqlite.firstImport.outcomes.new, 2);
  assert.equal(overSqlite.firstImport.outcomes.updated, 1);
  assert.equal(overSqlite.firstImport.outcomes.unchanged, 0);
  assert.equal(overSqlite.firstImport.outcomes.siloPosts, 1);
  assert.equal(overSqlite.firstImport.outcomes.ignored, 1);
  assert.equal(overSqlite.firstImport.outcomes.refusedNotPublic + overSqlite.firstImport.outcomes.refusedBlocklist, 2);
  assert.equal(overSqlite.firstImport.sourcePagesMinted.length, 1);
  assert.equal(overSqlite.firstImport.targetsCreated.length, 3);
  assert.equal(overSqlite.firstImport.outcomes.requeuedTargets, 1);
  assert.equal(overSqlite.firstImport.delivery.attempted, 4);
  assert.equal(overSqlite.firstImport.delivery.sent, 4);
  assert.deepEqual(overSqlite.requests, [
    `${OWN}/post/1`,
    `${OWN}/post/1`,
    `${OWN}/post/9`,
    `${OWN}/post/2`,
    `${OWN}/post/3`,
  ]);
  assert.equal(overSqlite.repeated.outcomes.new, 0);
  assert.equal(overSqlite.repeated.outcomes.unchanged, 3);
  assert.equal(overSqlite.repeated.outcomes.siloPosts, 1);
  assert.equal(overSqlite.repeated.delivery.attempted, 0);
  assert.deepEqual(overSqlite.afterFirst.authors.map((author) => author.authorNativeId).sort(), [
    'imported-author',
    'live-author',
  ]);
  assert.equal(
    overSqlite.afterFirst.siloPosts.find((post) => post.siloItemId === 'channel-post-1')?.body,
    'Edited context from the bundle.',
  );
  assert.equal(
    overSqlite.afterFirst.examined.some(
      (entry) => entry.siloItemId === 'missing-blocked' && entry.channelScope === 'fake:channel:ops',
    ),
    true,
  );
});

async function runFailureParity(repo: Repository, clock: FakeClock) {
  let phase: 'poll' | 'aborted' | 'retry' | 'ordinary' = 'poll';
  const transport = new ScriptedTransport(() => {
    if (phase === 'poll') return erroredOutcome('server-error');
    if (phase === 'retry') return failedOutcome(404);
    return sentOutcome(200);
  });
  const existing = item({
    id: 'existing-1',
    classified: 'like-of',
    author: '@existing@fake.example',
    body: 'Existing live body.',
    links: [link(`${OWN}/post/1`)],
  });
  const w = await walkthrough({
    repo,
    clock,
    transport,
    items: [existing],
    nextCursor: 'cursor-1',
  });
  await w.pipeline.recordPoll(w.account.id);
  const accountBefore = await w.repo.getSiloAccount(w.account.id);
  assert.ok(accountBefore !== undefined);
  const existingInteraction = await w.repo.findInteractionBySiloItem(
    w.account.id,
    'existing-1',
  );
  assert.ok(existingInteraction !== undefined);
  const existingPage = await w.repo.findSourcePageByInteraction(existingInteraction.id);
  assert.ok(existingPage !== undefined);
  const [existingTarget] = await w.repo.listTargets(existingPage.id);
  assert.equal(existingTarget?.state, 'error');
  clock.advance(60_000);
  assert.equal(
    (await w.repo.listTargetsAwaitingDelivery(clock.now())).some(
      (target) => target.id === existingTarget?.id,
    ),
    true,
  );

  const editedExisting = item({
    id: 'existing-1',
    classified: 'repost-of',
    author: '@existing@fake.example',
    body: 'Stale archive body.',
    links: [link(`${OWN}/post/9`)],
  });
  const pending = item({
    id: 'pending-1',
    classified: 'in-reply-to',
    author: '@pending@fake.example',
    body: 'Created before the failure.',
    links: [link(`${OWN}/post/2`)],
  });
  const invalid = item({ id: 'invalid-1', classified: 'not-a-real-type' });

  phase = 'aborted';
  await assert.rejects(
    w.pipeline.importObservedItems(w.account.id, observed([editedExisting, pending, invalid])),
    (error: unknown) => error instanceof InvalidClassificationError,
  );
  const afterAbort = await recordedState(w.repo, w.account.id, w.pipeline);
  assert.deepEqual(afterAbort.account, accountBefore);
  const existingAfterAbort = await w.repo.listTargets(existingPage.id);
  assert.equal(existingAfterAbort.length, 2);
  const restaged = existingAfterAbort.find((target) => target.id === existingTarget?.id);
  assert.equal(restaged?.state, 'unsent');
  assert.equal(restaged?.attempts, existingTarget?.attempts);
  assert.equal(
    existingAfterAbort.some((target) => target.targetUrl === `${OWN}/post/9`),
    true,
  );
  const pendingInteraction = await w.repo.findInteractionBySiloItem(w.account.id, 'pending-1');
  assert.ok(pendingInteraction !== undefined);
  const pendingPage = await w.repo.findSourcePageByInteraction(pendingInteraction.id);
  assert.ok(pendingPage !== undefined);
  const pendingTargets = await w.repo.listTargets(pendingPage.id);
  assert.equal(pendingTargets.length, 1);
  assert.equal(pendingTargets[0]?.state, 'unsent');
  assert.equal(pendingTargets[0]?.attempts, 0);

  phase = 'retry';
  const fixed = item({
    id: 'invalid-1',
    classified: 'like-of',
    author: '@fixed@fake.example',
    body: 'Fixed after failure.',
    links: [link(`${OWN}/post/3`)],
  });
  const retry = await w.pipeline.importObservedItems(
    w.account.id,
    observed([editedExisting, pending, fixed]),
  );
  assert.equal(retry.outcomes.new, 1);
  assert.equal(retry.outcomes.unchanged, 2);
  assert.equal(retry.delivery.attempted, 4);
  assert.equal(retry.delivery.failed, 4);
  const afterRetry = await recordedState(w.repo, w.account.id, w.pipeline);
  assert.deepEqual(afterRetry.account, accountBefore);
  assert.equal(
    (await w.repo.listTargets(existingPage.id)).every((target) => target.state === 'failed'),
    true,
  );
  assert.equal(
    (await w.repo.listTargets(pendingPage.id)).every((target) => target.state === 'failed'),
    true,
  );

  phase = 'ordinary';
  const ordinary = await w.pipeline.deliverPending();
  assert.equal(ordinary.attempted, 0);
  assert.equal(ordinary.sent, 0);
  const afterOrdinary = await recordedState(w.repo, w.account.id, w.pipeline);
  assert.deepEqual(afterOrdinary.account, accountBefore);

  return {
    accountBefore,
    afterAbort,
    retry,
    afterRetry,
    ordinary,
    afterOrdinary,
    requests: transport.requests.map((request) => request.target),
  };
}

test('invalid classification mid-batch and an existing due target reach the same durable state on SQLite and memory', async (t) => {
  const storage = sqliteImportStorage(t);
  const sqliteClock = new FakeClock(NOW);
  const memoryClock = new FakeClock(NOW);
  const overSqlite = await runFailureParity(storage.open(sqliteClock), sqliteClock);
  const overMemory = await runFailureParity(
    new InMemoryRepository({ clock: memoryClock, newId: countingIds('rec') }),
    memoryClock,
  );
  const comparable = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (key, entry: unknown) => (key === 'credential' ? undefined : entry)),
    );
  assert.deepEqual(comparable(overSqlite), comparable(overMemory));
  assert.deepEqual(overSqlite.requests, [
    `${OWN}/post/1`,
    `${OWN}/post/1`,
    `${OWN}/post/9`,
    `${OWN}/post/2`,
    `${OWN}/post/3`,
  ]);
  assert.equal(overSqlite.afterAbort.account?.lastPolledAt?.getTime(), new Date(NOW).getTime());
  assert.equal(overSqlite.afterAbort.account?.cursor, 'cursor-1');
  assert.deepEqual(overSqlite.afterAbort.account?.lossWindows, undefined);
});
