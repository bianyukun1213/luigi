import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { jpegBytes } from '../support/fixtures/avatar-images.ts';
import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { AuthorRecord, AvatarJobRecord, Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { NoSuchRecordError } from '../../src/repository/errors.ts';
import { DEFAULT_DATABASE_FILE, SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-avatar-jobs-'));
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
    { name: 'memory', repo: new InMemoryRepository({ clock: memoryClock, newId: countingIds('rec') }), clock: memoryClock },
  ];
}

async function createAccount(
  backend: Backend,
  suffix = '',
): Promise<string> {
  const account = await backend.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: `@alice${suffix}@fake.example`, displayName: 'Alice' },
    credential: 'a-credential',
  });
  return account.id;
}

async function createAuthor(
  backend: Backend,
  nativeId = 'instance.example:2',
): Promise<AuthorRecord> {
  return backend.repo.createAuthor({
    extensionId: 'fake',
    authorNativeId: nativeId,
    authorIdentity: `fake:${nativeId}`,
    displayName: 'Bob B.',
  });
}

async function createInteraction(
  backend: Backend,
  siloAccountId: string,
  authorId: string | undefined,
  itemId: string,
) {
  const interaction = await backend.repo.createInteraction({
    siloAccountId,
    siloItemId: itemId,
    type: 'in-reply-to',
    authorIdentity: authorId === undefined ? '@bob@fake.example' : 'fake:instance.example:2',
    ...(authorId === undefined ? {} : { authorId }),
    authorDisplayName: 'Bob B.',
    body: 'A reply.',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [],
    contentHash: `hash-${itemId}`,
  });
  return interaction;
}

async function liveInteraction(
  backend: Backend,
  authorId: string,
  itemId = 'reply-1',
): Promise<{ interactionId: string; accountId: string }> {
  const accountId = await createAccount(backend, `-${itemId}`);
  const interaction = await createInteraction(backend, accountId, authorId, itemId);
  await backend.repo.createSourcePage({
    interactionId: interaction.id,
    opaqueId: `opaque-${itemId}`,
    state: 'live',
  });
  return { interactionId: interaction.id, accountId };
}

test('interaction avatar fields default to no URL and version 0, round-trip, and clear with undefined', async (t) => {
  for (const backend of backends(t)) {
    assert.equal(backend.repo instanceof InMemoryRepository || backend.repo instanceof SqliteRepository, true);
    const accountId = await createAccount(backend);
    const author = await createAuthor(backend);
    const created = await createInteraction(backend, accountId, author.id, 'reply-1');
    const stored = await backend.repo.getInteraction(created.id);
    assert.ok(stored !== undefined, backend.name);
    assert.equal(stored.avatarVersion, 0, backend.name);
    assert.equal(stored.authorAvatarUrl, undefined, backend.name);

    backend.clock.advance(1_000);
    await backend.repo.updateInteraction({
      ...stored,
      authorAvatarUrl: 'https://avatars.example.com/avatars/abc.jpg',
      avatarVersion: 3,
    });
    const updated = await backend.repo.getInteraction(created.id);
    assert.equal(updated?.authorAvatarUrl, 'https://avatars.example.com/avatars/abc.jpg', backend.name);
    assert.equal(updated?.avatarVersion, 3, backend.name);
    assert.notEqual(updated?.updatedAt.getTime(), stored.updatedAt.getTime(), `${backend.name} updatedAt advanced`);

    backend.clock.advance(1_000);
    await backend.repo.updateInteraction({ ...updated!, authorAvatarUrl: undefined, avatarVersion: 4 });
    const cleared = await backend.repo.getInteraction(created.id);
    assert.equal(cleared?.authorAvatarUrl, undefined, backend.name);
    assert.equal(cleared?.avatarVersion, 4, backend.name);
  }
});

test('author avatar fields default to version 0 and no URL, and advance and complete through author operations', async (t) => {
  for (const backend of backends(t)) {
    const author = await createAuthor(backend);
    assert.equal(author.avatarVersion, 0, backend.name);
    assert.equal(author.avatarUrl, undefined, backend.name);
    assert.deepEqual(await backend.repo.getAuthor(author.id), author, backend.name);

    backend.clock.advance(1_000);
    const versioned = await backend.repo.advanceAuthorAvatarVersion(author.id, 0);
    assert.ok(versioned !== undefined, backend.name);
    assert.equal(versioned.avatarVersion, 1, backend.name);
    assert.equal(versioned.avatarUrl, undefined, backend.name);
    assert.deepEqual(await backend.repo.getAuthor(author.id), versioned, backend.name);

    backend.clock.advance(1_000);
    const url = 'https://avatars.example.com/avatars/author.jpg';
    assert.equal(await backend.repo.completeAuthorAvatar(author.id, 1, url), true, backend.name);
    const stored = await backend.repo.getAuthor(author.id);
    assert.equal(stored?.avatarUrl, url, backend.name);
    assert.equal(stored?.avatarVersion, 1, backend.name);
    assert.deepEqual(await backend.repo.findAuthorByNativeId('fake', author.authorNativeId), stored, backend.name);
    assert.deepEqual(await backend.repo.listAuthors(), [stored], backend.name);
  }
});

test('both repositories store, read, and replace one upload job per author', async (t) => {
  for (const backend of backends(t)) {
    const author = await createAuthor(backend);
    const bytes = jpegBytes(5);
    const due = new Date(backend.clock.now().getTime() + 1_000);
    const first = await backend.repo.replaceAvatarJob({
      authorId: author.id,
      mode: 'upload',
      bytes,
      mediaType: 'image/jpeg',
      contentHash: 'hash-a',
      snapshotVersion: 1,
      nextAttemptAt: due,
    });
    assert.equal(first.mode, 'upload', backend.name);
    assert.equal(first.authorId, author.id, backend.name);
    assert.equal(first.snapshotVersion, 1, backend.name);
    assert.equal(first.attempts, 0, backend.name);
    assert.equal(first.lastError, undefined, backend.name);
    assert.equal(first.nextAttemptAt.getTime(), due.getTime(), backend.name);
    assert.equal(first.createdAt.getTime(), backend.clock.now().getTime(), backend.name);
    assert.equal(first.updatedAt.getTime(), backend.clock.now().getTime(), backend.name);
    assert.deepEqual(Buffer.from(first.bytes ?? []), Buffer.from(bytes), backend.name);
    assert.equal(first.mediaType, 'image/jpeg', backend.name);
    assert.equal(first.contentHash, 'hash-a', backend.name);
    assert.equal(first.descriptor, undefined, backend.name);
    assert.deepEqual(await backend.repo.getAvatarJob(author.id), first, backend.name);

    backend.clock.advance(500);
    const second = await backend.repo.replaceAvatarJob({
      authorId: author.id,
      mode: 'upload',
      bytes: jpegBytes(6),
      mediaType: 'image/jpeg',
      contentHash: 'hash-b',
      snapshotVersion: 2,
      nextAttemptAt: due,
    });
    assert.notEqual(second.id, first.id, `${backend.name} replacement gets a new id`);
    const found = await backend.repo.getAvatarJob(author.id);
    assert.equal(found?.id, second.id, backend.name);
    assert.equal(found?.contentHash, 'hash-b', backend.name);
    assert.equal(found?.snapshotVersion, 2, backend.name);
    assert.deepEqual(Buffer.from(found?.bytes ?? []), Buffer.from(jpegBytes(6)), backend.name);
    assert.equal((await backend.repo.listDueAvatarJobs(due)).length, 1, backend.name);
  }
});

test('an author with several interactions still owns exactly one job, and jobs are looked up by author', async (t) => {
  for (const backend of backends(t)) {
    const accountId = await createAccount(backend);
    const author = await createAuthor(backend);
    const reply = await createInteraction(backend, accountId, author.id, 'reply-1');
    const like = await createInteraction(backend, accountId, author.id, 'like-2');
    const other = await backend.repo.createAuthor({
      extensionId: 'fake',
      authorNativeId: 'instance.example:3',
      authorIdentity: 'fake:instance.example:3',
      displayName: 'Carol',
    });
    await backend.repo.replaceAvatarJob({
      authorId: author.id,
      mode: 'download',
      descriptor: 'https://silo.example/avatar/bob',
      snapshotVersion: 1,
      nextAttemptAt: backend.clock.now(),
    });
    assert.equal((await backend.repo.listDueAvatarJobs(backend.clock.now())).length, 1, backend.name);
    const job = await backend.repo.getAvatarJob(author.id);
    assert.equal(job?.authorId, author.id, backend.name);
    assert.equal(await backend.repo.getAvatarJob(other.id), undefined, backend.name);
    assert.equal(await backend.repo.getAvatarJob(reply.id), undefined, `${backend.name}: an interaction id is not an author id`);
    assert.equal(await backend.repo.getAvatarJob(like.id), undefined, backend.name);
    assert.deepEqual(
      (await backend.repo.listInteractionsByAuthor(author.id)).map((interaction) => interaction.id).sort(),
      [reply.id, like.id].sort(),
      backend.name,
    );
    assert.deepEqual(await backend.repo.listInteractionsByAuthor(other.id), [], backend.name);
  }
});

test('both repositories store a download-mode descriptor job and its missing upload fields', async (t) => {
  for (const backend of backends(t)) {
    const author = await createAuthor(backend);
    const job = await backend.repo.replaceAvatarJob({
      authorId: author.id,
      mode: 'download',
      descriptor: 'https://silo.example/avatar/1',
      snapshotVersion: 1,
      nextAttemptAt: backend.clock.now(),
    });
    assert.equal(job.mode, 'download', backend.name);
    assert.equal(job.descriptor, 'https://silo.example/avatar/1', backend.name);
    assert.equal(job.bytes, undefined, backend.name);
    assert.equal(job.mediaType, undefined, backend.name);
    assert.equal(job.contentHash, undefined, backend.name);
    assert.deepEqual(await backend.repo.getAvatarJob(author.id), job, backend.name);
  }
});

test('replacing a job for a missing author is refused by both repositories', async (t) => {
  for (const backend of backends(t)) {
    await assert.rejects(
      () =>
        backend.repo.replaceAvatarJob({
          authorId: 'missing-author',
          mode: 'upload',
          bytes: jpegBytes(),
          mediaType: 'image/jpeg',
          contentHash: 'hash',
          snapshotVersion: 1,
          nextAttemptAt: backend.clock.now(),
        }),
      (error: unknown) => error instanceof NoSuchRecordError,
      backend.name,
    );
    assert.equal(await backend.repo.getAvatarJob('missing-author'), undefined, backend.name);
  }
});

test('both repositories list due jobs ascending by next attempt, creation time, and id', async (t) => {
  for (const backend of backends(t)) {
    const authors: AuthorRecord[] = [];
    for (const nativeId of ['a', 'b', 'c']) {
      authors.push(await createAuthor(backend, `native-${nativeId}`));
    }
    const [a, b, c] = authors as [AuthorRecord, AuthorRecord, AuthorRecord];
    const start = backend.clock.now();
    await backend.repo.replaceAvatarJob({
      authorId: b.id,
      mode: 'download',
      descriptor: 'b',
      snapshotVersion: 1,
      nextAttemptAt: start,
    });
    backend.clock.advance(10);
    await backend.repo.replaceAvatarJob({
      authorId: c.id,
      mode: 'download',
      descriptor: 'c',
      snapshotVersion: 1,
      nextAttemptAt: start,
    });
    backend.clock.advance(10);
    await backend.repo.replaceAvatarJob({
      authorId: a.id,
      mode: 'download',
      descriptor: 'a',
      snapshotVersion: 1,
      nextAttemptAt: new Date(start.getTime() + 5_000),
    });

    assert.deepEqual(
      (await backend.repo.listDueAvatarJobs(new Date(start.getTime() + 3_000))).map((job) => job.descriptor),
      ['b', 'c'],
      backend.name,
    );
    assert.deepEqual(
      (await backend.repo.listDueAvatarJobs(new Date(start.getTime() + 10_000))).map((job) => job.descriptor),
      ['b', 'c', 'a'],
      backend.name,
    );
    assert.equal((await backend.repo.nextAvatarJobAt())?.getTime(), start.getTime(), backend.name);
    assert.equal((await backend.repo.listDueAvatarJobs(new Date(start.getTime() - 1))).length, 0, backend.name);
  }
});

test('both repositories list every avatar job ignoring time in the same deterministic order', async (t) => {
  for (const backend of backends(t)) {
    assert.deepEqual(await backend.repo.listAllAvatarJobs(), [], `${backend.name}: no jobs yet`);
    const authors: AuthorRecord[] = [];
    for (const nativeId of ['a', 'b', 'c', 'd']) {
      authors.push(await createAuthor(backend, `native-${nativeId}`));
    }
    const [a, b, c, d] = authors as [
      AuthorRecord,
      AuthorRecord,
      AuthorRecord,
      AuthorRecord,
    ];
    const start = backend.clock.now();
    await backend.repo.replaceAvatarJob({
      authorId: b.id,
      mode: 'download',
      descriptor: 'b',
      snapshotVersion: 1,
      nextAttemptAt: new Date(start.getTime() + 60_000),
    });
    backend.clock.advance(10);
    await backend.repo.replaceAvatarJob({
      authorId: c.id,
      mode: 'download',
      descriptor: 'c',
      snapshotVersion: 1,
      nextAttemptAt: new Date(start.getTime() + 5_000),
    });
    backend.clock.advance(10);
    await backend.repo.replaceAvatarJob({
      authorId: a.id,
      mode: 'download',
      descriptor: 'a',
      snapshotVersion: 1,
      nextAttemptAt: new Date(start.getTime() + 60_000),
    });
    await backend.repo.replaceAvatarJob({
      authorId: d.id,
      mode: 'download',
      descriptor: 'd',
      snapshotVersion: 1,
      nextAttemptAt: new Date(start.getTime() + 5_000),
    });

    // Nothing is due at the start; every queued job is still listed regardless of time.
    assert.deepEqual(
      (await backend.repo.listDueAvatarJobs(start)).map((job) => job.descriptor),
      [],
      backend.name,
    );
    assert.deepEqual(
      (await backend.repo.listDueAvatarJobs(new Date(start.getTime() + 5_000))).map(
        (job) => job.descriptor,
      ),
      ['c', 'd'],
      backend.name,
    );
    assert.deepEqual(
      (await backend.repo.listAllAvatarJobs()).map((job) => job.descriptor),
      ['c', 'd', 'b', 'a'],
      `${backend.name}: ascending next attempt, then creation time`,
    );
    assert.deepEqual(
      await backend.repo.listAllAvatarJobs(),
      await backend.repo.listAllAvatarJobs(),
      `${backend.name}: repeated reads return the same order`,
    );
    assert.deepEqual(
      (await backend.repo.listAllAvatarJobs()).map((job) => job.descriptor),
      (await backend.repo.listDueAvatarJobs(new Date(start.getTime() + 120_000))).map(
        (job) => job.descriptor,
      ),
      `${backend.name}: once all are due the all-jobs query matches the due query`,
    );
  }
});

test('updateAvatarJob records attempts and updates updatedAt, and a gone id throws without resurrecting', async (t) => {
  for (const backend of backends(t)) {
    const author = await createAuthor(backend);
    const job = await backend.repo.replaceAvatarJob({
      authorId: author.id,
      mode: 'upload',
      bytes: jpegBytes(),
      mediaType: 'image/jpeg',
      contentHash: 'hash-a',
      snapshotVersion: 1,
      nextAttemptAt: backend.clock.now(),
    });
    backend.clock.advance(1_000);
    const nextAttemptAt = new Date(backend.clock.now().getTime() + 5_000);
    const updated: AvatarJobRecord = {
      ...job,
      attempts: 1,
      lastError: 'status 500',
      nextAttemptAt,
    };
    await backend.repo.updateAvatarJob(updated);
    const stored = await backend.repo.getAvatarJob(author.id);
    assert.equal(stored?.attempts, 1, backend.name);
    assert.equal(stored?.lastError, 'status 500', backend.name);
    assert.equal(stored?.nextAttemptAt.getTime(), nextAttemptAt.getTime(), backend.name);
    assert.equal(stored?.createdAt.getTime(), job.createdAt.getTime(), backend.name);
    assert.equal(stored?.updatedAt.getTime(), backend.clock.now().getTime(), backend.name);

    await backend.repo.deleteAvatarJob(job.id);
    assert.equal(await backend.repo.getAvatarJob(author.id), undefined, backend.name);
    assert.equal(await backend.repo.nextAvatarJobAt(), undefined, backend.name);
    await assert.rejects(
      () => backend.repo.updateAvatarJob({ ...updated, attempts: 2 }),
      (error: unknown) => error instanceof NoSuchRecordError,
      backend.name,
    );
    await backend.repo.deleteAvatarJob(job.id); // idempotent
    assert.equal(await backend.repo.getAvatarJob(author.id), undefined, backend.name);
  }
});

test('a stale update against a replaced job id throws and leaves the new job intact', async (t) => {
  for (const backend of backends(t)) {
    const author = await createAuthor(backend);
    const first = await backend.repo.replaceAvatarJob({
      authorId: author.id,
      mode: 'upload',
      bytes: jpegBytes(1),
      mediaType: 'image/jpeg',
      contentHash: 'hash-1',
      snapshotVersion: 1,
      nextAttemptAt: backend.clock.now(),
    });
    const second = await backend.repo.replaceAvatarJob({
      authorId: author.id,
      mode: 'upload',
      bytes: jpegBytes(2),
      mediaType: 'image/jpeg',
      contentHash: 'hash-2',
      snapshotVersion: 2,
      nextAttemptAt: backend.clock.now(),
    });
    await assert.rejects(
      () => backend.repo.updateAvatarJob({ ...first, attempts: 4, lastError: 'stale failure' }),
      (error: unknown) => error instanceof NoSuchRecordError,
      backend.name,
    );
    const stored = await backend.repo.getAvatarJob(author.id);
    assert.equal(stored?.id, second.id, backend.name);
    assert.equal(stored?.contentHash, 'hash-2', backend.name);
    assert.equal(stored?.attempts, 0, backend.name);
    assert.equal(stored?.lastError, undefined, backend.name);
  }
});

test('advancing and completing an author avatar version updates the author and every live snapshot, leaving tombstones alone', async (t) => {
  for (const backend of backends(t)) {
    const author = await createAuthor(backend);
    const first = await liveInteraction(backend, author.id, 'live-a');
    const second = await liveInteraction(backend, author.id, 'live-b');
    const other = await createAuthor(backend, 'instance.example:9');
    const otherLive = await liveInteraction(backend, other.id, 'other-live');
    const tomb = await createInteraction(backend, first.accountId, author.id, 'tombstone-c');
    await backend.repo.createSourcePage({
      interactionId: tomb.id,
      opaqueId: 'opaque-tombstone-c',
      state: 'tombstone',
      tombstoneCause: 'silo-deleted',
    });

    assert.equal(await backend.repo.advanceAuthorAvatarVersion(author.id, 7), undefined, `${backend.name}: version mismatch writes nothing`);
    assert.equal(await backend.repo.advanceAuthorAvatarVersion('missing-author', 0), undefined, backend.name);

    const advanced = await backend.repo.advanceAuthorAvatarVersion(author.id, 0);
    assert.equal(advanced?.avatarVersion, 1, backend.name);
    assert.equal(advanced?.avatarUrl, undefined, backend.name);
    assert.equal((await backend.repo.getAuthor(author.id))?.avatarVersion, 1, backend.name);
    for (const id of [first.interactionId, second.interactionId]) {
      const stored = await backend.repo.getInteraction(id);
      assert.equal(stored?.avatarVersion, 1, `${backend.name}: live snapshot version copied`);
      assert.equal(stored?.authorAvatarUrl, undefined, backend.name);
    }
    assert.equal((await backend.repo.getInteraction(tomb.id))?.avatarVersion, 0, `${backend.name}: tombstone untouched`);
    assert.equal((await backend.repo.getInteraction(otherLive.interactionId))?.avatarVersion, 0, `${backend.name}: other author untouched`);

    const url = 'https://avatars.example.com/avatars/first.jpg';
    assert.equal(await backend.repo.completeAuthorAvatar(author.id, 0, url), false, `${backend.name}: stale completion refused`);
    assert.equal((await backend.repo.getAuthor(author.id))?.avatarUrl, undefined, backend.name);
    assert.equal(await backend.repo.completeAuthorAvatar('missing-author', 1, url), false, backend.name);
    assert.equal(await backend.repo.completeAuthorAvatar(author.id, 1, url), true, backend.name);
    const completedAuthor = await backend.repo.getAuthor(author.id);
    assert.equal(completedAuthor?.avatarUrl, url, backend.name);
    assert.equal(completedAuthor?.avatarVersion, 1, backend.name);
    for (const id of [first.interactionId, second.interactionId]) {
      const stored = await backend.repo.getInteraction(id);
      assert.equal(stored?.authorAvatarUrl, url, `${backend.name}: live snapshot URL copied`);
      assert.equal(stored?.avatarVersion, 1, backend.name);
    }
    assert.equal((await backend.repo.getInteraction(tomb.id))?.authorAvatarUrl, undefined, `${backend.name}: tombstone keeps its card`);
    assert.equal((await backend.repo.getInteraction(otherLive.interactionId))?.authorAvatarUrl, undefined, backend.name);
  }
});

test('a download job with attempts and backoff survives a real SQLite close and reopen, and is removed when its author is deleted', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-avatar-download-durability-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const dataDirectory = join(directory, 'data');
  const clock = new FakeClock('2026-02-01T00:00:00.000Z');
  const first = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec'),
  });
  opened.push(first);
  const backend: Backend = { name: 'sqlite', repo: first, clock };
  const author = await createAuthor(backend);
  const interaction = await liveInteraction(backend, author.id, 'durable-download');
  for (let expectedVersion = 0; expectedVersion < 4; expectedVersion += 1) {
    const advanced = await first.advanceAuthorAvatarVersion(author.id, expectedVersion);
    assert.equal(advanced?.avatarVersion, expectedVersion + 1);
  }

  const createdAt = clock.now();
  const job = await first.replaceAvatarJob({
    authorId: author.id,
    mode: 'download',
    descriptor: 'https://silo.example/avatars/durable',
    snapshotVersion: 4,
    nextAttemptAt: new Date(createdAt.getTime() + 60_000),
  });
  clock.advance(1_000);
  const nextAttemptAt = new Date(createdAt.getTime() + 300_000);
  await first.updateAvatarJob({
    ...job,
    attempts: 3,
    lastError: 'the silo answered 503 for a deferred avatar',
    nextAttemptAt,
    updatedAt: createdAt,
  });
  const beforeClose = await first.getAvatarJob(author.id);
  assert.ok(beforeClose !== undefined);
  await first.close();

  const reopened = new SqliteRepository({ dataDirectory, clock });
  opened.push(reopened);
  const stored = await reopened.getAvatarJob(author.id);
  assert.ok(stored !== undefined);
  assert.equal(stored.id, job.id);
  assert.equal(stored.authorId, author.id);
  assert.equal(stored.mode, 'download');
  assert.equal(stored.descriptor, 'https://silo.example/avatars/durable');
  assert.equal(stored.bytes, undefined);
  assert.equal(stored.mediaType, undefined);
  assert.equal(stored.contentHash, undefined);
  assert.equal(stored.snapshotVersion, 4);
  assert.equal(stored.attempts, 3);
  assert.equal(stored.lastError, beforeClose.lastError);
  assert.equal(stored.nextAttemptAt.getTime(), nextAttemptAt.getTime());
  assert.equal(stored.createdAt.getTime(), beforeClose.createdAt.getTime());
  assert.equal(stored.updatedAt.getTime(), beforeClose.updatedAt.getTime());
  assert.equal((await reopened.getAuthor(author.id))?.avatarVersion, 4);
  assert.equal((await reopened.getInteraction(interaction.interactionId))?.avatarVersion, 4);
  assert.equal((await reopened.listDueAvatarJobs(createdAt)).length, 0, 'the backoff survived the restart');
  assert.equal((await reopened.listDueAvatarJobs(nextAttemptAt)).length, 1);

  // Deleting the author cascades to its job through the foreign key.
  const db = new DatabaseSync(join(dataDirectory, DEFAULT_DATABASE_FILE));
  try {
    db.prepare('DELETE FROM interactions WHERE id = ?').run(interaction.interactionId);
    db.prepare('DELETE FROM authors WHERE id = ?').run(author.id);
  } finally {
    db.close();
  }
  assert.equal(await reopened.getAvatarJob(author.id), undefined);
  assert.equal(await reopened.nextAvatarJobAt(), undefined);
});
