import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { NoSuchRecordError, UniqueViolationError } from '../../src/repository/errors.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 02's author record at the repository seam: one row per
 * `(extensionId, authorNativeId)`, shared across silo accounts of the
 * extension, with the latest profile text and an interaction link that
 * survives reopen.
 */

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-authors-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const sqliteClock = new FakeClock('2026-01-01T00:00:00.000Z');
  const memoryClock = new FakeClock('2026-01-01T00:00:00.000Z');
  const sqlite = new SqliteRepository({
    dataDirectory: join(directory, 'data'),
    clock: sqliteClock,
    newId: countingIds('rec'),
  });
  opened.push(sqlite);
  return [
    { name: 'sqlite', repo: sqlite, clock: sqliteClock },
    {
      name: 'memory',
      repo: new InMemoryRepository({ clock: memoryClock, newId: countingIds('rec') }),
      clock: memoryClock,
    },
  ];
}

const NATIVE = 'instance.example:2';

function authorFields(overrides: Record<string, unknown> = {}) {
  return {
    extensionId: 'social',
    authorNativeId: NATIVE,
    authorIdentity: `social:${NATIVE}`,
    displayName: 'Bob B.',
    handle: '@bob@instance.example',
    profileUrl: 'https://instance.example/@bob',
    ...overrides,
  };
}

test('authors round-trip, apply profile changes, advance avatar state and list deterministically in both repositories', async (t) => {
  for (const backend of backends(t)) {
    const { repo } = backend;
    const created = await repo.createAuthor(authorFields());
    assert.equal(created.extensionId, 'social', backend.name);
    assert.equal(created.authorNativeId, NATIVE);
    assert.equal(created.authorIdentity, `social:${NATIVE}`);
    assert.equal(created.displayName, 'Bob B.');
    assert.equal(created.handle, '@bob@instance.example');
    assert.equal(created.profileUrl, 'https://instance.example/@bob');
    assert.equal(created.avatarUrl, undefined);
    assert.equal(created.avatarVersion, 0);
    assert.ok(created.id !== '');

    assert.deepEqual(await repo.getAuthor(created.id), created, backend.name);
    assert.deepEqual(await repo.findAuthorByNativeId('social', NATIVE), created, backend.name);
    assert.equal(await repo.findAuthorByNativeId('other', NATIVE), undefined, backend.name);

    // The same native id on another extension is a different author, and the
    // same extension keeps one author across all of its silo accounts.
    const otherExtension = await repo.createAuthor(
      authorFields({ extensionId: 'social-work', authorIdentity: `social:${NATIVE}` }),
    );
    assert.notEqual(otherExtension.id, created.id);

    // Listing order is extension id, then author native id, ascending.
    const secondOnMastodon = await repo.createAuthor(
      authorFields({ authorNativeId: 'instance.example:10', authorIdentity: 'social:instance.example:10' }),
    );
    const beforeZ = await repo.createAuthor(
      authorFields({ authorNativeId: 'instance.example:9', authorIdentity: 'social:instance.example:9' }),
    );
    const all = await repo.listAuthors();
    assert.deepEqual(
      all.map((author) => `${author.extensionId} ${author.authorNativeId}`),
      [
        'social instance.example:10',
        'social instance.example:2',
        'social instance.example:9',
        'social-work instance.example:2',
      ],
      `${backend.name}: deterministic listing order`,
    );
    assert.deepEqual(
      (await repo.listAuthors({ extensionId: 'social' })).map((author) => author.id),
      [secondOnMastodon.id, created.id, beforeZ.id],
      `${backend.name}: extension filter`,
    );
    assert.deepEqual(await repo.listAuthors({ extensionId: 'none' }), [], backend.name);

    const updatedAt = created.updatedAt;
    backend.clock.set('2026-01-02T00:00:00.000Z');
    const applied = await repo.applyAuthorProfile(created.id, {
      displayName: 'Bobby',
      profileUrl: 'https://instance.example/@bobby',
    });
    assert.equal(applied.changed, true, backend.name);
    assert.equal(applied.author.displayName, 'Bobby', backend.name);
    assert.equal(applied.author.handle, undefined, `${backend.name}: absent clears`);
    assert.equal(applied.author.profileUrl, 'https://instance.example/@bobby', backend.name);
    assert.equal(applied.author.avatarUrl, undefined, backend.name);
    assert.equal(applied.author.avatarVersion, 0, backend.name);
    assert.equal(applied.author.authorNativeId, NATIVE, backend.name);
    assert.equal(applied.author.authorIdentity, `social:${NATIVE}`, backend.name);
    assert.ok(applied.author.updatedAt.getTime() > updatedAt.getTime(), backend.name);
    assert.deepEqual(await repo.getAuthor(created.id), applied.author, backend.name);

    backend.clock.advance(1_000);
    const versioned = await repo.advanceAuthorAvatarVersion(created.id, 0);
    assert.ok(versioned !== undefined, backend.name);
    assert.equal(versioned.avatarVersion, 1, backend.name);
    assert.equal(versioned.avatarUrl, undefined, backend.name);
    const avatarUrl = 'https://avatars.example.com/avatars/bob.jpg';
    assert.equal(await repo.completeAuthorAvatar(created.id, 1, avatarUrl), true, backend.name);
    const updated = await repo.getAuthor(created.id);
    assert.ok(updated !== undefined, backend.name);
    assert.equal(updated.avatarUrl, avatarUrl, backend.name);
    assert.equal(updated.avatarVersion, 1, backend.name);
    assert.equal(updated.displayName, 'Bobby', backend.name);
    assert.equal(updated.profileUrl, 'https://instance.example/@bobby', backend.name);
    assert.equal(updated.authorIdentity, `social:${NATIVE}`, backend.name);

    await assert.rejects(
      () => repo.createAuthor(authorFields({ displayName: 'Someone else' })),
      (error: unknown) =>
        error instanceof UniqueViolationError &&
        error.constraint === 'author' &&
        error.detail === `social ${NATIVE}`,
      `${backend.name}: uniqueness is extension plus native id`,
    );
    assert.equal((await repo.listAuthors({ extensionId: 'social' })).length, 3, backend.name);
  }
});

test('an interaction links to its author, and an unknown author link is refused by both repositories', async (t) => {
  for (const backend of backends(t)) {
    const { repo } = backend;
    const account = await repo.createSiloAccount({
      extensionId: 'social',
      identity: { accountId: `social:${NATIVE}`, displayName: 'Alice' },
      credential: 'a-credential',
    });
    const author = await repo.createAuthor(authorFields());
    const interaction = await repo.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'reply-1',
      type: 'in-reply-to',
      authorIdentity: author.authorIdentity,
      authorId: author.id,
      body: 'A reply.',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [],
      contentHash: 'hash-1',
    });
    assert.equal(interaction.authorId, author.id, backend.name);
    assert.equal((await repo.getInteraction(interaction.id))?.authorId, author.id, backend.name);
    assert.equal(
      (await repo.findInteractionBySiloItem(account.id, 'reply-1'))?.authorId,
      author.id,
      backend.name,
    );

    // The link is optional and an interaction without one reads back without it.
    const unlinked = await repo.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'like-2',
      type: 'like-of',
      authorIdentity: '@bob@fake.example',
      body: '',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [],
      contentHash: 'hash-2',
    });
    assert.equal(unlinked.authorId, undefined, backend.name);

    await assert.rejects(
      () =>
        repo.createInteraction({
          siloAccountId: account.id,
          siloItemId: 'reply-3',
          type: 'in-reply-to',
          authorIdentity: author.authorIdentity,
          authorId: 'no-such-author',
          body: 'Another reply.',
          publishedAt: new Date('2026-01-01T00:00:00.000Z'),
          links: [],
          contentHash: 'hash-3',
        }),
      (error: unknown) => error instanceof NoSuchRecordError && error.what === 'author',
      backend.name,
    );

    // A later observation can attach an author to an existing interaction.
    await repo.updateInteraction({ ...unlinked, authorId: author.id });
    assert.equal((await repo.getInteraction(unlinked.id))?.authorId, author.id, backend.name);
  }
});

test('both repositories report whether an author has a live source page, with silo posts outside that judgment', async (t) => {
  for (const backend of backends(t)) {
    const { repo } = backend;
    const account = await repo.createSiloAccount({
      extensionId: 'social',
      identity: { accountId: `social:${NATIVE}`, displayName: 'Alice' },
      credential: 'a-credential',
    });
    const author = await repo.createAuthor(authorFields());
    const addInteraction = async (
      siloItemId: string,
      type: 'in-reply-to',
      state?: 'live' | 'tombstone',
    ) => {
      const interaction = await repo.createInteraction({
        siloAccountId: account.id,
        siloItemId,
        type,
        authorIdentity: author.authorIdentity,
        authorId: author.id,
        body: 'An interaction.',
        publishedAt: new Date('2026-01-01T00:00:00.000Z'),
        links: [],
        contentHash: `hash-${siloItemId}`,
      });
      const page =
        state === undefined
          ? undefined
          : await repo.createSourcePage({
              interactionId: interaction.id,
              opaqueId: `opaque-${siloItemId}`,
              state,
              ...(state === 'tombstone' ? { tombstoneCause: 'silo-deleted' as const } : {}),
            });
      return { interaction, page };
    };

    assert.equal(await repo.authorHasLiveSourcePage(author.id), false, `${backend.name}: no interactions`);
    assert.equal(await repo.authorHasLiveSourcePage('no-such-author'), false, backend.name);

    // A silo post lives outside interactions and never creates a source page.
    await repo.createSiloPost({
      siloAccountId: account.id,
      siloItemId: 'silo-1',
      authorIdentity: author.authorIdentity,
      body: 'A silo post.',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [],
      contentHash: 'hash-silo-1',
    });
    assert.equal(await repo.authorHasLiveSourcePage(author.id), false, `${backend.name}: silo posts do not count`);

    const tomb = await addInteraction('gone-1', 'in-reply-to', 'tombstone');
    assert.equal(await repo.authorHasLiveSourcePage(author.id), false, `${backend.name}: tombstones do not count`);

    const live = await addInteraction('reply-1', 'in-reply-to', 'live');
    assert.equal(await repo.authorHasLiveSourcePage(author.id), true, `${backend.name}: a live source page counts`);

    assert.ok(live.page !== undefined && tomb.page !== undefined);
    await repo.updateSourcePage({
      ...live.page,
      state: 'tombstone',
      tombstoneCause: 'silo-deleted',
    });
    assert.equal(
      await repo.authorHasLiveSourcePage(author.id),
      false,
      `${backend.name}: tombstoning the last live page removes eligibility`,
    );

    const liveAgain = await addInteraction('reply-2', 'in-reply-to', 'live');
    assert.equal(await repo.authorHasLiveSourcePage(author.id), true, backend.name);
    assert.ok(liveAgain.page !== undefined);
  }
});

test('authors and their interaction links survive closing and reopening a real database', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-authors-reopen-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const open = (): SqliteRepository => {
    const repo = new SqliteRepository({
      dataDirectory: directory,
      clock: new FakeClock('2026-01-01T00:00:00.000Z'),
      newId: countingIds('rec'),
    });
    opened.push(repo);
    return repo;
  };

  const first = open();
  const account = await first.createSiloAccount({
    extensionId: 'social',
    identity: { accountId: `social:${NATIVE}`, displayName: 'Alice' },
    credential: 'a-credential',
  });
  const author = await first.createAuthor(authorFields());
  const interaction = await first.createInteraction({
    siloAccountId: account.id,
    siloItemId: 'reply-1',
    type: 'in-reply-to',
    authorIdentity: author.authorIdentity,
    authorId: author.id,
    body: 'A reply.',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [],
    contentHash: 'hash-1',
  });
  await first.close();

  const second = open();
  assert.deepEqual(await second.getAuthor(author.id), author);
  assert.deepEqual(await second.findAuthorByNativeId('social', NATIVE), author);
  assert.deepEqual(await second.listAuthors(), [author]);
  assert.equal((await second.getInteraction(interaction.id))?.authorId, author.id);
  await second.close();
});
