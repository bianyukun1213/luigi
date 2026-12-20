import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AuthorProfile, AuthorProfileResult } from '../extension/interface.ts';
import type { AvatarUploader, AvatarUploadInput } from './avatar-storage.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeItem } from '../fixtures/fake-extension.ts';
import { BASE_URL, countingIds, item, link, walkthrough } from '../fixtures/harness.ts';
import {
  FakeClock,
  ScriptedTransport,
  fields,
  one,
  type LogEntry,
} from '../fixtures/test-doubles.ts';
import { SqliteRepository } from '../repository/sqlite.ts';

/**
 * Ticket 19: an interaction is recorded without a source page until its first
 * own-site target appears; that first target creates the page and every first
 * target row atomically, and the normal pending-delivery path sends them.
 */

const OWN = 'https://own.example';
const FRIEND = 'https://friend.example';
const BOB_NATIVE = 'bob-native';
const BOB_IDENTITY = '@bob@fake.example';

const BOB_PROFILE: AuthorProfile = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};

function entriesFor(entries: readonly LogEntry[], message: string): LogEntry[] {
  return entries.filter((entry) => entry.message === message);
}

function mention(id: string, links: readonly ReturnType<typeof link>[], body = 'A mention.'): FakeItem {
  return item({
    id,
    classified: 'mention-of',
    author: BOB_IDENTITY,
    nativeId: BOB_NATIVE,
    body,
    links,
    profile: BOB_PROFILE,
  });
}

class FakeUploader implements AvatarUploader {
  readonly uploads: AvatarUploadInput[] = [];

  publicUrl(key: string): string {
    return `https://avatars.example/avatars/${key}`;
  }

  async upload(input: AvatarUploadInput): Promise<{ url: string }> {
    this.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) });
    return { url: this.publicUrl(input.key) };
  }
}

test('polling an admitted interaction with no own-site target records it and its author snapshot without minting a page, targets or delivery', async () => {
  const transport = new ScriptedTransport();
  let opaqueMints = 0;
  const w = await walkthrough({
    transport,
    mintOpaqueId: () => {
      opaqueMints += 1;
      return `opaque-${opaqueMints}`;
    },
    items: [mention('mention-1', [link(`${FRIEND}/post/1`, 'reply-to')])],
  });

  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.equal(poll.created, 1);
  assert.equal(poll.fetched, 1);
  assert.deepEqual(poll.sourcePagesMinted, []);
  assert.deepEqual(poll.targetsCreated, []);
  assert.equal(poll.delivery.attempted, 0);
  assert.equal(transport.requests.length, 0);
  assert.equal(opaqueMints, 0, 'a targetless interaction consumes no opaque source-page id');

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.ok(interaction !== undefined, 'the interaction itself is recorded');
  assert.equal(interaction.type, 'mention-of');
  assert.equal(interaction.body, 'A mention.');
  assert.equal(interaction.authorIdentity, BOB_IDENTITY);
  assert.equal(interaction.authorDisplayName, 'Bob B.');
  assert.equal(interaction.authorHandle, '@bob@fake.example');
  assert.equal(interaction.authorProfileUrl, 'https://fake.example/@bob');
  assert.equal(await w.repo.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(await w.repo.findSourcePageByOpaqueId('opaque-1'), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);

  const author = await w.repo.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.ok(author !== undefined, 'the targetless interaction still records its author');
  assert.equal(interaction.authorId, author.id);
  assert.equal(author.displayName, 'Bob B.');
  assert.equal(author.handle, '@bob@fake.example');
  assert.equal(author.profileUrl, 'https://fake.example/@bob');
  assert.deepEqual(
    (await w.repo.listAuthors({ extensionId: 'fake' })).map((record) => record.id),
    [author.id],
    'the Authors listing still includes an author with only targetless interactions',
  );
  assert.equal(await w.repo.authorHasLiveSourcePage(author.id), false);

  const mintLogs = entriesFor(w.logger.entries, 'source page minted');
  assert.deepEqual(mintLogs, [], 'a targetless poll logs no source-page mint');
  const producedNothing = one(w.logger.entries, 'interaction produced no targets');
  assert.equal(fields(producedNothing)['siloItemId'], 'mention-1');
  assert.match(String(fields(producedNothing)['reason']), /own-site/i);
  const created = one(w.logger.entries, 'interaction created');
  assert.equal(fields(created)['sourcePageId'], null);
  assert.equal(fields(created)['sourceUrl'], null);
});

test('an author with only targetless interactions is refused author refresh and avatar work until a page exists', async () => {
  const uploader = new FakeUploader();
  let wakes = 0;
  const lookups: string[] = [];
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        author: BOB_IDENTITY,
        nativeId: BOB_NATIVE,
        links: [link(`${FRIEND}/post/1`)],
        profile: {
          ...BOB_PROFILE,
          avatar: { kind: 'descriptor', descriptor: 'https://fake.example/avatar.jpg' },
        },
      }),
    ],
    fetchAuthorProfile: async (_ctx, _identity, authorNativeId): Promise<AuthorProfileResult> => {
      lookups.push(authorNativeId);
      return { kind: 'ok', profile: { ...BOB_PROFILE, displayName: 'Bobby' } };
    },
  });
  const w = await walkthrough({
    extension,
    avatarStorage: uploader,
    onAvatarWork: () => {
      wakes += 1;
    },
  });
  await w.pipeline.recordPoll(w.account.id);
  const author = await w.repo.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.ok(author !== undefined);
  assert.equal(await w.repo.authorHasLiveSourcePage(author.id), false);

  const refresh = await w.pipeline.authorRefresh.refreshAuthor(author.id);
  assert.equal(refresh.ok, false);
  assert.equal(refresh.outcome, 'rejected');
  assert.match(refresh.reason ?? '', /live source page/);
  assert.deepEqual(lookups, [], 'no silo author lookup happens for a targetless-only author');
  assert.equal(await w.repo.getAvatarJob(author.id), undefined);
  const avatars = await w.pipeline.runAvatarJobs();
  assert.equal(avatars.attempted, 0);
  assert.equal(uploader.uploads.length, 0);
  assert.equal(wakes, 0);
  assert.equal((await w.repo.getAuthor(author.id))?.avatarVersion, 0);

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'like-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorDisplayName, 'Bob B.');
  assert.equal(interaction.authorHandle, '@bob@fake.example');
  assert.equal(interaction.authorProfileUrl, 'https://fake.example/@bob');
});

test('a first observation with a non-empty target set creates the page and every first target, then delivers each once', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    transport,
    items: [mention('mention-1', [link(`${OWN}/post/1`), link(`${OWN}/post/2`)])],
  });

  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.equal(poll.created, 1);
  assert.equal(poll.sourcePagesMinted.length, 1);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  assert.equal(page.opaqueId, 'opaque-1');
  assert.deepEqual(
    poll.targetsCreated.map((target) => target.targetUrl),
    [`${OWN}/post/1`, `${OWN}/post/2`],
  );
  assert.deepEqual(
    (await w.repo.listTargets(page.id)).map((target) => [target.targetUrl, target.state, target.attempts]),
    [
      [`${OWN}/post/1`, 'sent', 1],
      [`${OWN}/post/2`, 'sent', 1],
    ],
  );
  assert.deepEqual(
    transport.requests.map((request) => [request.source, request.target]),
    [
      [`${BASE_URL}/i/opaque-1`, `${OWN}/post/1`],
      [`${BASE_URL}/i/opaque-1`, `${OWN}/post/2`],
    ],
    'every first target is delivered once from the new page URL',
  );
});

test('a later edit that adds an own-site link promotes the targetless interaction, retries after a failed atomic write, and keeps the page URL stable across edits and reopen', async (t: TestContext) => {
  const parent = mkdtempSync(join(tmpdir(), 'luigi-first-target-walkthrough-'));
  const dataDirectory = join(parent, 'data');
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    rmSync(parent, { recursive: true, force: true });
  });

  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = new SqliteRepository({ dataDirectory, clock, newId: countingIds('rec') });
  opened.push(repo);
  const transport = new ScriptedTransport();
  let opaqueMints = 0;
  const w = await walkthrough({
    repo,
    clock,
    transport,
    mintOpaqueId: () => {
      opaqueMints += 1;
      return `opaque-${opaqueMints}`;
    },
    items: [mention('mention-1', [link(`${FRIEND}/post/1`, 'reply-to')], 'Before the edit.')],
  });

  const first = await w.pipeline.recordPoll(w.account.id);
  assert.equal(first.created, 1);
  assert.deepEqual(first.sourcePagesMinted, []);
  assert.equal(opaqueMints, 0);
  const originalInteraction = await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.ok(originalInteraction !== undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(originalInteraction.id), undefined);
  assert.equal(transport.requests.length, 0);

  w.extension.setItems([
    mention(
      'mention-1',
      [link(`${FRIEND}/post/1`, 'reply-to'), link(`${OWN}/post/9`, 'in-body')],
      'After the edit adds the own-site link.',
    ),
  ]);
  const realCreate = w.repo.createSourcePageWithTargets.bind(w.repo);
  let failures = 1;
  w.repo.createSourcePageWithTargets = async (page, targetUrls) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('simulated atomic page creation failure');
    }
    return realCreate(page, targetUrls);
  };
  await assert.rejects(
    () => w.pipeline.recordPoll(w.account.id),
    /simulated atomic page creation failure/,
  );
  assert.equal(await w.repo.findSourcePageByInteraction(originalInteraction.id), undefined);
  assert.equal(await w.repo.findSourcePageByOpaqueId('opaque-1'), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);
  assert.equal(transport.requests.length, 0, 'the failed promotion committed no delivery');

  const retried = await w.pipeline.recordPoll(w.account.id);
  assert.equal(retried.created, 0);
  assert.equal(retried.updated, 1, 'the stored targetless interaction is promoted on retry');
  assert.equal(retried.sourcePagesMinted.length, 1);
  const page = retried.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  assert.deepEqual(
    retried.targetsCreated.map((target) => target.targetUrl),
    [`${OWN}/post/9`],
  );
  const firstTargets = await w.repo.listTargets(page.id);
  assert.deepEqual(
    firstTargets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[`${OWN}/post/9`, 'sent', 1]],
  );
  assert.deepEqual(
    transport.requests.map((request) => [request.source, request.target]),
    [[`${BASE_URL}/i/${page.opaqueId}`, `${OWN}/post/9`]],
  );
  const promoted = await w.repo.getInteraction(originalInteraction.id);
  assert.ok(promoted !== undefined);
  assert.equal(promoted.body, 'After the edit adds the own-site link.');
  assert.equal((await w.repo.findSourcePageByInteraction(promoted.id))?.opaqueId, page.opaqueId);

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.statusCode, 200);
  assert.ok(rendered.html.includes(promoted.body));
  assert.ok(rendered.html.includes(`${OWN}/post/9`));

  // A later content edit re-notifies the same target and leaves the URL alone.
  w.extension.setItems([
    mention(
      'mention-1',
      [link(`${FRIEND}/post/1`, 'reply-to'), link(`${OWN}/post/9`, 'in-body')],
      'Edited after the page exists.',
    ),
  ]);
  const edited = await w.pipeline.recordPoll(w.account.id);
  assert.equal(edited.updated, 1);
  assert.deepEqual(edited.sourcePagesMinted, []);
  assert.equal((await w.repo.findSourcePageByInteraction(promoted.id))?.opaqueId, page.opaqueId);
  const afterEditTargets = await w.repo.listTargets(page.id);
  assert.equal(afterEditTargets.length, 1);
  assert.equal(afterEditTargets[0]?.id, firstTargets[0]?.id);
  assert.equal(afterEditTargets[0]?.attempts, 2);
  assert.equal(afterEditTargets[0]?.state, 'sent');
  assert.equal(transport.requests.length, 2);

  // Removing the link re-notifies the existing target and removes no rows.
  w.extension.setItems([
    mention('mention-1', [link(`${FRIEND}/post/1`, 'reply-to')], 'Link removed.'),
  ]);
  const removedLink = await w.pipeline.recordPoll(w.account.id);
  assert.equal(removedLink.updated, 1);
  const survivingPage = await w.repo.findSourcePageByInteraction(promoted.id);
  assert.equal(survivingPage?.opaqueId, page.opaqueId);
  const survivingTargets = await w.repo.listTargets(page.id);
  assert.equal(survivingTargets.length, 1);
  assert.equal(survivingTargets[0]?.id, firstTargets[0]?.id);
  assert.equal(survivingTargets[0]?.attempts, 3);
  assert.equal(transport.requests.length, 3);
  const renderedWithoutLink = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(renderedWithoutLink?.sourceUrl, rendered.sourceUrl);
  assert.equal(renderedWithoutLink?.html.includes(`${OWN}/post/9`), false);

  await repo.close();
  const reopened = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec-reopened'),
  });
  opened.push(reopened);
  const storedInteraction = await reopened.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.ok(storedInteraction !== undefined);
  const storedPage = await reopened.findSourcePageByInteraction(storedInteraction.id);
  assert.equal(storedPage?.opaqueId, page.opaqueId, 'the minted URL survives a restart');
  const storedTargets = await reopened.listTargets(storedPage.id);
  assert.equal(storedTargets.length, 1);
  assert.equal(storedTargets[0]?.id, firstTargets[0]?.id);
  assert.equal(storedTargets[0]?.state, 'sent');
  assert.equal(storedTargets[0]?.attempts, 3);
});
