import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { AuthorRecord, InteractionRecord, Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { NoSuchRecordError } from '../../src/repository/errors.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 03's shared author-profile write at the repository seam: applying one
 * observed profile to an author also rewrites every live interaction snapshot
 * of that author, in one serialized step that leaves tombstones and other
 * authors alone. An unchanged application writes nothing at all.
 */

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-author-profile-'));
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
const PROFILE = {
  displayName: 'Bob B.',
  handle: '@bob@instance.example',
  profileUrl: 'https://instance.example/@bob',
};

async function seed(backend: Backend): Promise<{
  readonly author: AuthorRecord;
  readonly otherAuthor: AuthorRecord;
  readonly live: readonly InteractionRecord[];
  readonly gone: InteractionRecord;
  readonly otherLive: InteractionRecord;
}> {
  const { repo } = backend;
  const account = await repo.createSiloAccount({
    extensionId: 'social',
    identity: { accountId: `social:${NATIVE}`, displayName: 'Alice' },
    credential: 'a-credential',
  });
  const author = await repo.createAuthor({
    extensionId: 'social',
    authorNativeId: NATIVE,
    authorIdentity: `social:${NATIVE}`,
    ...PROFILE,
  });
  const otherAuthor = await repo.createAuthor({
    extensionId: 'social',
    authorNativeId: 'instance.example:3',
    authorIdentity: 'social:instance.example:3',
    displayName: 'Carol',
    handle: '@carol@instance.example',
  });
  const interaction = async (
    siloItemId: string,
    owner: AuthorRecord,
    extras: Partial<InteractionRecord> = {},
  ): Promise<InteractionRecord> =>
    repo.createInteraction({
      siloAccountId: account.id,
      siloItemId,
      type: 'in-reply-to',
      authorIdentity: owner.authorIdentity,
      authorId: owner.id,
      authorDisplayName: owner.displayName,
      ...(owner.handle === undefined ? {} : { authorHandle: owner.handle }),
      ...(owner.profileUrl === undefined ? {} : { authorProfileUrl: owner.profileUrl }),
      body: 'A reply.',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [],
      contentHash: `hash-${siloItemId}`,
      ...extras,
    });
  const mint = async (record: InteractionRecord, state: 'live' | 'tombstone'): Promise<void> => {
    await repo.createSourcePage({
      interactionId: record.id,
      opaqueId: `opaque-${record.siloItemId}`,
      state,
      ...(state === 'tombstone' ? { tombstoneCause: 'silo-deleted' as const } : {}),
    });
  };

  const live = [
    await interaction('live-1', author, {
      authorAvatarUrl: 'https://avatars.example/bob.jpg',
      avatarVersion: 3,
    }),
    await interaction('live-2', author),
  ];
  for (const record of live) await mint(record, 'live');
  const gone = await interaction('gone-1', author, {
    authorDisplayName: 'Old Bob',
    authorHandle: '@old@instance.example',
  });
  await mint(gone, 'tombstone');
  const otherLive = await interaction('other-1', otherAuthor);
  await mint(otherLive, 'live');
  return { author, otherAuthor, live, gone, otherLive };
}

test('applying an author profile updates the author and every live snapshot of that author only', async (t) => {
  for (const backend of backends(t)) {
    const { name, repo, clock } = backend;
    const { author, live, gone, otherLive } = await seed(backend);
    const goneBefore = await repo.getInteraction(gone.id);
    const otherBefore = await repo.getInteraction(otherLive.id);
    const authorBefore = await repo.getAuthor(author.id);
    assert.ok(goneBefore !== undefined && otherBefore !== undefined && authorBefore !== undefined);

    clock.advance(60_000);
    const applied = await repo.applyAuthorProfile(author.id, {
      displayName: 'Bobby',
      handle: undefined,
      profileUrl: 'https://instance.example/@bobby',
    });
    assert.equal(applied.changed, true, name);
    assert.equal(applied.interactionsUpdated, live.length, name);
    assert.equal(applied.author.displayName, 'Bobby', name);
    assert.equal(applied.author.handle, undefined, `${name}: an absent handle clears`);
    assert.equal(applied.author.profileUrl, 'https://instance.example/@bobby', name);
    assert.ok(applied.author.updatedAt.getTime() > authorBefore.updatedAt.getTime(), name);
    assert.deepEqual(await repo.getAuthor(author.id), applied.author, name);

    for (const before of live) {
      const after = await repo.getInteraction(before.id);
      assert.ok(after !== undefined, name);
      assert.equal(after.authorDisplayName, 'Bobby', name);
      assert.equal(after.authorHandle, undefined, `${name}: the absent handle clears on every snapshot`);
      assert.equal(after.authorProfileUrl, 'https://instance.example/@bobby', name);
      assert.ok(after.updatedAt.getTime() > before.updatedAt.getTime(), name);
      assert.equal(after.authorAvatarUrl, before.authorAvatarUrl, `${name}: avatar URL is untouched`);
      assert.equal(after.avatarVersion, before.avatarVersion, `${name}: avatar version is untouched`);
      assert.equal(after.contentHash, before.contentHash, name);
    }
    assert.deepEqual(await repo.getInteraction(gone.id), goneBefore, `${name}: a tombstone keeps its snapshot`);
    assert.deepEqual(
      await repo.getInteraction(otherLive.id),
      otherBefore,
      `${name}: another author's live snapshot is untouched`,
    );

    // Applying the same profile again, even with explicit absent keys, writes
    // nothing and advances no timestamp.
    const snapshotsBeforeRepeat: InteractionRecord[] = [];
    for (const before of live) {
      const snapshot = await repo.getInteraction(before.id);
      assert.ok(snapshot !== undefined, name);
      snapshotsBeforeRepeat.push(snapshot);
    }
    clock.advance(60_000);
    const repeated = await repo.applyAuthorProfile(author.id, {
      displayName: 'Bobby',
      handle: undefined,
      profileUrl: 'https://instance.example/@bobby',
    });
    assert.equal(repeated.changed, false, name);
    assert.equal(repeated.interactionsUpdated, 0, name);
    assert.deepEqual(repeated.author, applied.author, `${name}: no timestamp advance`);
    for (const [index, snapshot] of snapshotsBeforeRepeat.entries()) {
      assert.deepEqual(await repo.getInteraction(live[index]!.id), snapshot, `${name}: no snapshot write`);
    }

    await assert.rejects(
      () => repo.applyAuthorProfile('no-such-author', PROFILE),
      (error: unknown) => error instanceof NoSuchRecordError && error.what === 'author',
      name,
    );
  }
});

test('concurrent profile observations for one author never leave its live snapshots on different versions', async (t) => {
  for (const backend of backends(t)) {
    const { name, repo } = backend;
    const { author, live } = await seed(backend);
    const versions = Array.from({ length: 12 }, (_, index) => ({
      displayName: `Bob ${index}`,
      handle: `@bob${index}@instance.example`,
      profileUrl: `https://instance.example/@bob-${index}`,
    }));

    const results = await Promise.all(
      versions.map((profile) => repo.applyAuthorProfile(author.id, profile)),
    );
    assert.equal(results.length, versions.length, name);

    const settledAuthor = await repo.getAuthor(author.id);
    assert.ok(settledAuthor !== undefined, name);
    const chosen = versions.find((version) => version.displayName === settledAuthor.displayName);
    assert.ok(chosen !== undefined, `${name}: the author holds one of the observations`);
    assert.equal(settledAuthor.handle, chosen.handle, name);
    assert.equal(settledAuthor.profileUrl, chosen.profileUrl, name);
    for (const before of live) {
      const after = await repo.getInteraction(before.id);
      assert.ok(after !== undefined, name);
      assert.equal(after.authorDisplayName, chosen.displayName, `${name}: all live pages agree on the version`);
      assert.equal(after.authorHandle, chosen.handle, name);
      assert.equal(after.authorProfileUrl, chosen.profileUrl, name);
    }
  }
});

test('an applied author profile fans out on the stored snapshots across closing and reopening SQLite', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-author-profile-reopen-'));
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
  const seeded = await seed({ name: 'sqlite', repo: first, clock: new FakeClock() });
  const applied = await first.applyAuthorProfile(seeded.author.id, {
    displayName: 'Bobby',
    profileUrl: 'https://instance.example/@bobby',
  });
  assert.equal(applied.changed, true);
  await first.close();

  const second = open();
  assert.deepEqual(await second.getAuthor(seeded.author.id), applied.author);
  for (const before of seeded.live) {
    const after = await second.getInteraction(before.id);
    assert.ok(after !== undefined);
    assert.equal(after.authorDisplayName, 'Bobby');
    assert.equal(after.authorHandle, undefined);
    assert.equal(after.authorProfileUrl, 'https://instance.example/@bobby');
  }
  assert.deepEqual(await second.getInteraction(seeded.gone.id), seeded.gone);
  await second.close();
});
