import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AuthorProfile } from '../../src/extension/interface.ts';
import { jpegBytes } from '../support/fixtures/avatar-images.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { countingIds, item, link, walkthrough } from '../support/harness/harness.ts';
import { FakeClock, FakeUploader, ScriptedTransport } from '../support/doubles/test-doubles.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 20: a syndication mapping that appears or changes recalculates every
 * recorded interaction. A page-less interaction whose target set becomes
 * non-empty is promoted through the same atomic page-plus-first-targets write
 * as a fresh observation, and the normal pending-delivery path sends it.
 */

const COPY = 'https://fake.example/@alice/copy-1';
const OTHER_COPY = 'https://fake.example/@alice/copy-2';
const OWN_POST = 'https://own.example/posts/1';
const OTHER_OWN_POST = 'https://own.example/posts/2';
const BOB_NATIVE = 'bob-native';
const BOB_IDENTITY = '@bob@fake.example';
const BOB_PROFILE: AuthorProfile = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};
const RENAMED_PROFILE: AuthorProfile = {
  displayName: 'Bobby',
  handle: '@bobby@fake.example',
  profileUrl: 'https://fake.example/@bobby',
};

test('importing a mapping promotes a recorded targetless interaction into a live page with first targets and delivers once', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    transport,
    ownSites: ['own.example'],
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        siloPermalink: COPY,
        links: [],
        nativeId: 'alice-native',
        author: '@alice@fake.example',
      }),
    ],
  });

  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.deepEqual(poll.sourcePagesMinted, []);
  assert.deepEqual(poll.targetsCreated, []);
  assert.equal(transport.requests.length, 0);
  const before = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(before !== undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(before.id), undefined);

  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(interaction !== undefined);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined, 'the mapping import promoted the interaction');
  assert.equal(page.state, 'live');
  assert.equal(page.opaqueId, 'opaque-1');
  const targets = await w.repo.listTargets(page.id);
  assert.deepEqual(
    targets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[OWN_POST, 'sent', 1]],
  );
  assert.deepEqual(
    transport.requests.map((request) => [request.source, request.target]),
    [[`${w.baseUrl}/i/${page.opaqueId}`, OWN_POST]],
    'the promoted first target was delivered exactly once',
  );
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.statusCode, 200);
  assert.ok(rendered.html.includes(OWN_POST));

  // An unchanged poll sees the promoted page and duplicates nothing.
  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, 1);
  assert.deepEqual(second.sourcePagesMinted, []);
  assert.deepEqual(second.targetsCreated, []);
  assert.equal(transport.requests.length, 1);
  assert.equal((await w.repo.findSourcePageByInteraction(interaction.id))?.opaqueId, page.opaqueId);
  assert.deepEqual(
    (await w.repo.listTargets(page.id)).map((target) => target.id),
    targets.map((target) => target.id),
  );
});

test('discovery-driven mapping changes promote matching page-less interactions, while non-matching or retracted mappings create no target and remove none', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    transport,
    ownSites: ['own.example'],
    items: [
      item({ id: 'like-1', classified: 'like-of', siloPermalink: COPY, links: [] }),
      item({ id: 'like-2', classified: 'like-of', siloPermalink: OTHER_COPY, links: [] }),
    ],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 2);
  assert.deepEqual(poll.sourcePagesMinted, []);
  assert.deepEqual(poll.targetsCreated, []);
  assert.equal(transport.requests.length, 0);
  const first = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  const second = await w.repo.findInteractionBySiloItem(w.account.id, 'like-2');
  assert.ok(first !== undefined && second !== undefined);

  await w.pipeline.syncDiscoveredSyndicationMappingsBatch([
    { ownSiteUrl: OWN_POST, siloCopyUrls: [COPY] },
  ]);

  const promotedPage = await w.repo.findSourcePageByInteraction(first.id);
  assert.ok(promotedPage !== undefined);
  assert.equal(promotedPage.state, 'live');
  const promotedTargets = await w.repo.listTargets(promotedPage.id);
  assert.deepEqual(
    promotedTargets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[OWN_POST, 'sent', 1]],
  );
  assert.deepEqual(
    transport.requests.map((request) => [request.source, request.target]),
    [[`${w.baseUrl}/i/${promotedPage.opaqueId}`, OWN_POST]],
  );
  assert.equal(
    await w.repo.findSourcePageByInteraction(second.id),
    undefined,
    'a page-less interaction the discovery did not reach stays targetless',
  );
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);

  // A discovery reading that matches nothing creates no target for the other
  // page-less interaction.
  await w.pipeline.syncDiscoveredSyndicationMappingsBatch([
    { ownSiteUrl: OTHER_OWN_POST, siloCopyUrls: ['https://fake.example/@alice/unrelated'] },
  ]);
  assert.equal(await w.repo.findSourcePageByInteraction(second.id), undefined);
  assert.equal(transport.requests.length, 1);

  // Retracting the matching discovered claim leaves the existing page and its
  // target row exactly as they were.
  await w.pipeline.syncDiscoveredSyndicationMappings(OWN_POST, []);
  const mappings = await w.repo.listSyndicationMappings();
  const retracted = mappings.find((mapping) => mapping.siloCopyUrl === COPY);
  assert.equal(retracted?.discovered, false);
  assert.equal(retracted?.manual, false);
  assert.deepEqual(await w.repo.getSourcePage(promotedPage.id), promotedPage);
  assert.deepEqual(await w.repo.listTargets(promotedPage.id), promotedTargets);
  assert.equal(transport.requests.length, 1);
  assert.equal((await w.pipeline.renderSourcePage(promotedPage.opaqueId))?.statusCode, 200);
  assert.equal(await w.repo.findSourcePageByInteraction(second.id), undefined);
});

test('mapping-triggered promotion renders the author record latest profile and avatar on the new page', async () => {
  const uploader = new FakeUploader();
  const bytes = jpegBytes(4);
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'live-1',
        classified: 'in-reply-to',
        nativeId: BOB_NATIVE,
        author: BOB_IDENTITY,
        links: [link(`${OWN_POST}/0`)],
        body: 'A live reply.',
        profile: BOB_PROFILE,
      }),
      item({
        id: 'like-1',
        classified: 'like-of',
        nativeId: BOB_NATIVE,
        author: BOB_IDENTITY,
        siloPermalink: COPY,
        links: [],
        body: 'A targetless like.',
        profile: BOB_PROFILE,
      }),
    ],
    fetchAuthorProfile: async () => ({
      kind: 'ok',
      profile: { ...RENAMED_PROFILE, avatar: { kind: 'bytes', bytes, mediaType: 'image/jpeg' } },
    }),
  });
  const w = await walkthrough({
    extension,
    avatarStorage: uploader,
    ownSites: ['own.example'],
  });
  const transport = w.transport as ScriptedTransport;
  const initial = await w.pipeline.recordPoll(w.account.id);
  assert.equal(initial.created, 2);
  assert.equal(initial.sourcePagesMinted.length, 1);
  const author = await w.repo.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.ok(author !== undefined);
  const stale = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(stale !== undefined);
  assert.equal(stale.authorDisplayName, 'Bob B.');
  assert.equal(stale.authorAvatarUrl, undefined);
  assert.equal(stale.avatarVersion, 0);
  assert.equal(await w.repo.findSourcePageByInteraction(stale.id), undefined);

  // The author record learns a newer profile and uploaded avatar through the
  // ordinary refresh and avatar paths. Only the live page follows those writes.
  w.clock.advance(60_000);
  const refreshed = await w.pipeline.authorRefresh.refreshAuthor(author.id);
  assert.equal(refreshed.ok, true);
  const uploaded = await w.pipeline.runAvatarJobs();
  assert.equal(uploaded.succeeded, 1);
  assert.equal(uploader.uploads.length, 1);
  const latestAuthor = await w.repo.getAuthor(author.id);
  assert.ok(latestAuthor?.avatarUrl !== undefined);
  assert.equal(latestAuthor.displayName, 'Bobby');
  assert.equal(latestAuthor.avatarVersion, 1);
  const stillStale = await w.repo.getInteraction(stale.id);
  assert.equal(stillStale?.authorDisplayName, 'Bob B.', 'the targetless record keeps its creation-time snapshot for now');
  assert.equal(stillStale?.authorAvatarUrl, undefined);
  const deliveredBefore = transport.requests.length;

  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);

  const promoted = await w.repo.getInteraction(stale.id);
  assert.ok(promoted !== undefined);
  assert.equal(promoted.authorDisplayName, 'Bobby');
  assert.equal(promoted.authorHandle, '@bobby@fake.example');
  assert.equal(promoted.authorProfileUrl, 'https://fake.example/@bobby');
  assert.equal(promoted.authorAvatarUrl, latestAuthor.avatarUrl);
  assert.equal(promoted.avatarVersion, latestAuthor.avatarVersion);
  assert.equal(transport.requests.length, deliveredBefore + 1);
  assert.equal(transport.requests.at(-1)?.target, OWN_POST);

  // Render stored snapshots only: a silo refetch would report the fixture's
  // older item profile and legitimately replace the current one.
  const promotedAccount = await w.repo.getSiloAccount(w.account.id);
  assert.ok(promotedAccount !== undefined);
  await w.repo.updateSiloAccount({ ...promotedAccount, disabledAt: w.clock.now() });
  const page = await w.repo.findSourcePageByInteraction(stale.id);
  assert.ok(page !== undefined);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Bobby'));
  assert.equal(rendered.html.includes('Bob B.'), false);
  assert.ok(rendered.html.includes(latestAuthor.avatarUrl));
});

test('observation-triggered promotion applies the fresh observation profile through the normal author-profile path', async () => {
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'live-1',
        classified: 'in-reply-to',
        nativeId: BOB_NATIVE,
        author: BOB_IDENTITY,
        links: [link(`${OWN_POST}/live`)],
        body: 'A live reply.',
        profile: BOB_PROFILE,
      }),
      item({
        id: 'mention-1',
        classified: 'mention-of',
        nativeId: BOB_NATIVE,
        author: BOB_IDENTITY,
        links: [link('https://friend.example/post/1')],
        body: 'A targetless mention.',
        profile: BOB_PROFILE,
      }),
    ],
    fetchAuthorProfile: async () => ({ kind: 'ok', profile: RENAMED_PROFILE }),
  });
  const w = await walkthrough({ extension, ownSites: ['own.example'] });
  const transport = w.transport as ScriptedTransport;
  const initial = await w.pipeline.recordPoll(w.account.id);
  assert.equal(initial.created, 2);
  assert.equal(initial.sourcePagesMinted.length, 1);
  const author = await w.repo.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.ok(author !== undefined);
  const mention = await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.ok(mention !== undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(mention.id), undefined);

  // The shared author record moves ahead while the targetless snapshot stays
  // at its creation-time profile.
  w.clock.advance(60_000);
  const refreshed = await w.pipeline.authorRefresh.refreshAuthor(author.id);
  assert.equal(refreshed.ok, true);
  assert.equal((await w.repo.getInteraction(mention.id))?.authorDisplayName, 'Bob B.');

  const observed: AuthorProfile = {
    displayName: 'Observed O.',
    handle: '@observed@fake.example',
    profileUrl: 'https://fake.example/@observed',
  };
  extension.setItems([
    item({
      id: 'live-1',
      classified: 'in-reply-to',
      nativeId: BOB_NATIVE,
      author: BOB_IDENTITY,
      links: [link(`${OWN_POST}/live`)],
      body: 'A live reply.',
      profile: observed,
    }),
    item({
      id: 'mention-1',
      classified: 'mention-of',
      nativeId: BOB_NATIVE,
      author: BOB_IDENTITY,
      links: [link('https://friend.example/post/1'), link(OWN_POST)],
      body: 'The edit adds an own-site link.',
      profile: observed,
    }),
  ]);
  const deliveredBefore = transport.requests.length;
  const promoted = await w.pipeline.recordPoll(w.account.id);
  assert.equal(promoted.created, 0);
  assert.ok(promoted.updated >= 1);
  assert.equal(promoted.sourcePagesMinted.length, 1);
  assert.deepEqual(promoted.targetsCreated.map((target) => target.targetUrl), [OWN_POST]);
  assert.equal(transport.requests.length, deliveredBefore + 1);

  const after = await w.repo.getInteraction(mention.id);
  assert.ok(after !== undefined);
  assert.equal(after.authorDisplayName, 'Observed O.');
  assert.equal(after.authorHandle, '@observed@fake.example');
  assert.equal(after.authorProfileUrl, 'https://fake.example/@observed');
  const updatedAuthor = await w.repo.getAuthor(author.id);
  assert.equal(updatedAuthor?.displayName, 'Observed O.');
  const page = await w.repo.findSourcePageByInteraction(mention.id);
  assert.ok(page !== undefined);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Observed O.'));
  assert.equal(rendered.html.includes('Bobby'), false);
});

test('a failed atomic promotion leaves neither page nor targets, and the next mapping recalculation retries', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    transport,
    ownSites: ['own.example'],
    items: [item({ id: 'like-1', classified: 'like-of', siloPermalink: COPY, links: [] })],
  });
  await w.pipeline.recordPoll(w.account.id);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(interaction !== undefined);
  const realCreate = w.repo.createSourcePageWithTargets.bind(w.repo);
  let failures = 1;
  w.repo.createSourcePageWithTargets = async (page, targetUrls) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('simulated atomic promotion failure');
    }
    return realCreate(page, targetUrls);
  };

  await assert.rejects(
    () => w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]),
    /simulated atomic promotion failure/,
  );
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal((await w.repo.listSyndicationMappings({ activeOnly: true })).length, 1);
  assert.equal(transport.requests.length, 0);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);

  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  const page = await w.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  const targets = await w.repo.listTargets(page.id);
  assert.deepEqual(
    targets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[OWN_POST, 'sent', 1]],
  );
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, OWN_POST);
});

test('a mapping-promoted page and its first targets persist in SQLite across a restart without duplicating on an unchanged poll', async (t: TestContext) => {
  const parent = mkdtempSync(join(tmpdir(), 'luigi-mapping-promotion-'));
  const dataDirectory = join(parent, 'data');
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(parent);
  });
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  let opaqueMints = 0;
  const mintOpaqueId = (): string => {
    opaqueMints += 1;
    return `opaque-${opaqueMints}`;
  };
  const likeItem = item({
    id: 'like-1',
    classified: 'like-of',
    siloPermalink: COPY,
    links: [],
    nativeId: BOB_NATIVE,
    author: BOB_IDENTITY,
    profile: BOB_PROFILE,
  });

  const firstRepo = new SqliteRepository({ dataDirectory, clock, newId: countingIds('rec') });
  opened.push(firstRepo);
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    repo: firstRepo,
    clock,
    transport,
    ownSites: ['own.example'],
    mintOpaqueId,
    items: [likeItem],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.deepEqual(poll.sourcePagesMinted, []);
  assert.equal(opaqueMints, 0);
  const interaction = await firstRepo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(interaction !== undefined);
  assert.equal(await firstRepo.findSourcePageByInteraction(interaction.id), undefined);

  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  const page = await firstRepo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.equal(page.opaqueId, 'opaque-1');
  const targets = await firstRepo.listTargets(page.id);
  assert.deepEqual(
    targets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[OWN_POST, 'sent', 1]],
  );
  assert.deepEqual(
    transport.requests.map((request) => [request.source, request.target]),
    [[`${w.baseUrl}/i/opaque-1`, OWN_POST]],
  );
  await firstRepo.close();

  const reopenedRepo = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec-reopened'),
  });
  opened.push(reopenedRepo);
  const reopenedTransport = new ScriptedTransport();
  const w2 = await walkthrough({
    repo: reopenedRepo,
    clock,
    transport: reopenedTransport,
    ownSites: ['own.example'],
    mintOpaqueId,
    items: [likeItem],
  });
  assert.equal(w2.account.id, w.account.id, 'the restart reconnects the same silo account');
  const storedInteraction = await reopenedRepo.findInteractionBySiloItem(w2.account.id, 'like-1');
  assert.equal(storedInteraction?.id, interaction.id);
  const storedPage = await reopenedRepo.findSourcePageByInteraction(interaction.id);
  assert.equal(storedPage?.id, page.id);
  assert.equal(storedPage?.opaqueId, page.opaqueId);
  assert.equal(storedPage?.state, 'live');
  assert.deepEqual(await reopenedRepo.listTargets(page.id), targets);

  const afterRestart = await w2.pipeline.recordPoll(w2.account.id);
  assert.equal(afterRestart.created, 0);
  assert.equal(afterRestart.updated, 0);
  assert.equal(afterRestart.unchanged, 1);
  assert.deepEqual(afterRestart.sourcePagesMinted, []);
  assert.deepEqual(afterRestart.targetsCreated, []);
  assert.equal(reopenedTransport.requests.length, 0);
  assert.equal((await reopenedRepo.findSourcePageByInteraction(interaction.id))?.opaqueId, page.opaqueId);
  assert.deepEqual(await reopenedRepo.listTargets(page.id), targets);
});

test('two identical polls of a targetless shared-author interaction after an author rename report unchanged while promotion uses the latest profile and avatar', async () => {
  const uploader = new FakeUploader();
  const bytes = jpegBytes(4);
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'live-1',
        classified: 'in-reply-to',
        nativeId: BOB_NATIVE,
        author: BOB_IDENTITY,
        links: [link(`${OWN_POST}/live`)],
        body: 'A live reply.',
        profile: BOB_PROFILE,
      }),
      item({
        id: 'like-1',
        classified: 'like-of',
        nativeId: BOB_NATIVE,
        author: BOB_IDENTITY,
        siloPermalink: COPY,
        links: [],
        body: 'A targetless like.',
        profile: BOB_PROFILE,
      }),
    ],
    fetchAuthorProfile: async () => ({
      kind: 'ok',
      profile: { ...RENAMED_PROFILE, avatar: { kind: 'bytes', bytes, mediaType: 'image/jpeg' } },
    }),
  });
  const w = await walkthrough({
    extension,
    avatarStorage: uploader,
    ownSites: ['own.example'],
  });
  const initial = await w.pipeline.recordPoll(w.account.id);
  assert.equal(initial.created, 2);
  const author = await w.repo.findAuthorByNativeId('fake', BOB_NATIVE);
  const like = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(author !== undefined && like !== undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(like.id), undefined);

  // The shared author moves ahead through the ordinary refresh and avatar
  // paths. Only the live page follows; the targetless record keeps its
  // creation-time snapshot until promotion.
  w.clock.advance(60_000);
  const refreshed = await w.pipeline.authorRefresh.refreshAuthor(author.id);
  assert.equal(refreshed.ok, true);
  const uploaded = await w.pipeline.runAvatarJobs();
  assert.equal(uploaded.succeeded, 1);
  const latestAuthor = await w.repo.getAuthor(author.id);
  assert.ok(latestAuthor?.avatarUrl !== undefined);
  assert.equal(latestAuthor.displayName, 'Bobby');

  extension.setItems([
    item({
      id: 'live-1',
      classified: 'in-reply-to',
      nativeId: BOB_NATIVE,
      author: BOB_IDENTITY,
      links: [link(`${OWN_POST}/live`)],
      body: 'A live reply.',
      profile: RENAMED_PROFILE,
    }),
    item({
      id: 'like-1',
      classified: 'like-of',
      nativeId: BOB_NATIVE,
      author: BOB_IDENTITY,
      siloPermalink: COPY,
      links: [],
      body: 'A targetless like.',
      profile: RENAMED_PROFILE,
    }),
  ]);

  const entriesBefore = w.logger.entries.length;
  for (const pollNumber of [1, 2]) {
    const poll = await w.pipeline.recordPoll(w.account.id);
    assert.equal(poll.updated, 0, `identical poll ${pollNumber} reports no update`);
    assert.equal(poll.unchanged, 2, `identical poll ${pollNumber} sees both interactions unchanged`);
  }
  const pollEntries = w.logger.entries.slice(entriesBefore);
  assert.equal(
    pollEntries.some((entry) => entry.message === 'interaction updated'),
    false,
    'identical polls emit no interaction updated log',
  );
  const stillTargetless = await w.repo.getInteraction(like.id);
  assert.equal(stillTargetless?.authorDisplayName, 'Bob B.', 'the creation-time snapshot stays intact');
  assert.equal(stillTargetless?.authorAvatarUrl, undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(like.id), undefined);

  // Promotion still seeds the new page from the author record's latest
  // presentation rather than the targetless creation snapshot.
  await w.pipeline.importSyndicationMappings([{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }]);
  const promoted = await w.repo.getInteraction(like.id);
  assert.ok(promoted !== undefined);
  assert.equal(promoted.authorDisplayName, 'Bobby');
  assert.equal(promoted.authorHandle, '@bobby@fake.example');
  assert.equal(promoted.authorAvatarUrl, latestAuthor.avatarUrl);
  assert.equal(promoted.avatarVersion, latestAuthor.avatarVersion);
  const page = await w.repo.findSourcePageByInteraction(like.id);
  assert.ok(page !== undefined);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Bobby'));
  assert.ok(rendered.html.includes(latestAuthor.avatarUrl));
});
