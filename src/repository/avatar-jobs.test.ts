import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { jpegBytes } from '../fixtures/avatar-images.ts';
import { countingIds } from '../fixtures/harness.ts';
import { FakeClock } from '../fixtures/test-doubles.ts';
import type { AvatarJobRecord, Repository } from './interface.ts';
import { InMemoryRepository } from './memory.ts';
import { LATEST_SCHEMA_VERSION, SCHEMA_MIGRATIONS } from './migrations.ts';
import { NoSuchRecordError } from './errors.ts';
import { DEFAULT_DATABASE_FILE, SqliteRepository } from './sqlite.ts';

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
    rmSync(directory, { recursive: true, force: true });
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

async function accountAndInteraction(backend: Backend, itemId = 'reply-1'): Promise<{ interactionId: string }> {
  const account = await backend.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  });
  return { interactionId: (await createInteraction(backend, account.id, itemId)).id };
}

async function createInteraction(
  backend: Backend,
  siloAccountId: string,
  itemId: string,
) {
  const interaction = await backend.repo.createInteraction({
    siloAccountId,
    siloItemId: itemId,
    kind: 'in-reply-to',
    authorIdentity: '@bob@fake.example',
    authorDisplayName: 'Bob B.',
    body: 'A reply.',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [],
    contentHash: `hash-${itemId}`,
  });
  return interaction;
}

test('interaction avatar fields default to no URL and version 0, round-trip, and clear with undefined', async (t) => {
  for (const backend of backends(t)) {
    assert.equal(backend.repo instanceof InMemoryRepository || backend.repo instanceof SqliteRepository, true);
    const { interactionId } = await accountAndInteraction(backend);
    const created = await backend.repo.getInteraction(interactionId);
    assert.ok(created !== undefined, backend.name);
    assert.equal(created.avatarVersion, 0, backend.name);
    assert.equal(created.authorAvatarUrl, undefined, backend.name);

    backend.clock.advance(1_000);
    await backend.repo.updateInteraction({
      ...created,
      authorAvatarUrl: 'https://avatars.example.com/avatars/abc.jpg',
      avatarVersion: 3,
    });
    const updated = await backend.repo.getInteraction(interactionId);
    assert.equal(updated?.authorAvatarUrl, 'https://avatars.example.com/avatars/abc.jpg', backend.name);
    assert.equal(updated?.avatarVersion, 3, backend.name);
    assert.notEqual(updated?.updatedAt.getTime(), created.updatedAt.getTime(), `${backend.name} updatedAt advanced`);

    backend.clock.advance(1_000);
    await backend.repo.updateInteraction({ ...updated!, authorAvatarUrl: undefined, avatarVersion: 4 });
    const cleared = await backend.repo.getInteraction(interactionId);
    assert.equal(cleared?.authorAvatarUrl, undefined, backend.name);
    assert.equal(cleared?.avatarVersion, 4, backend.name);
  }
});

test('both repositories store, read, and replace one upload job per interaction', async (t) => {
  for (const backend of backends(t)) {
    const { interactionId } = await accountAndInteraction(backend);
    const bytes = jpegBytes(5);
    const due = new Date(backend.clock.now().getTime() + 1_000);
    const first = await backend.repo.replaceAvatarJob({
      interactionId,
      mode: 'upload',
      bytes,
      mediaType: 'image/jpeg',
      contentHash: 'hash-a',
      snapshotVersion: 1,
      nextAttemptAt: due,
    });
    assert.equal(first.mode, 'upload', backend.name);
    assert.equal(first.interactionId, interactionId, backend.name);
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
    assert.deepEqual(await backend.repo.getAvatarJob(interactionId), first, backend.name);

    backend.clock.advance(500);
    const second = await backend.repo.replaceAvatarJob({
      interactionId,
      mode: 'upload',
      bytes: jpegBytes(6),
      mediaType: 'image/jpeg',
      contentHash: 'hash-b',
      snapshotVersion: 2,
      nextAttemptAt: due,
    });
    assert.notEqual(second.id, first.id, `${backend.name} replacement gets a new id`);
    const found = await backend.repo.getAvatarJob(interactionId);
    assert.equal(found?.id, second.id, backend.name);
    assert.equal(found?.contentHash, 'hash-b', backend.name);
    assert.equal(found?.snapshotVersion, 2, backend.name);
    assert.deepEqual(Buffer.from(found?.bytes ?? []), Buffer.from(jpegBytes(6)), backend.name);
  }
});

test('both repositories store a download-mode descriptor job and its missing upload fields', async (t) => {
  for (const backend of backends(t)) {
    const { interactionId } = await accountAndInteraction(backend);
    const job = await backend.repo.replaceAvatarJob({
      interactionId,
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
    assert.deepEqual(await backend.repo.getAvatarJob(interactionId), job, backend.name);
  }
});

test('replacing a job for a missing interaction is refused by both repositories', async (t) => {
  for (const backend of backends(t)) {
    await assert.rejects(
      () =>
        backend.repo.replaceAvatarJob({
          interactionId: 'missing-interaction',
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
    assert.equal(await backend.repo.getAvatarJob('missing-interaction'), undefined, backend.name);
  }
});

test('both repositories list due jobs ascending by next attempt, creation time, and id', async (t) => {
  for (const backend of backends(t)) {
    const account = await backend.repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'a-credential',
    });
    const a = { interactionId: (await createInteraction(backend, account.id, 'a')).id };
    const b = { interactionId: (await createInteraction(backend, account.id, 'b')).id };
    const c = { interactionId: (await createInteraction(backend, account.id, 'c')).id };
    const start = backend.clock.now();
    await backend.repo.replaceAvatarJob({
      interactionId: b.interactionId,
      mode: 'download',
      descriptor: 'b',
      snapshotVersion: 1,
      nextAttemptAt: start,
    });
    backend.clock.advance(10);
    await backend.repo.replaceAvatarJob({
      interactionId: c.interactionId,
      mode: 'download',
      descriptor: 'c',
      snapshotVersion: 1,
      nextAttemptAt: start,
    });
    backend.clock.advance(10);
    await backend.repo.replaceAvatarJob({
      interactionId: a.interactionId,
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

test('updateAvatarJob records attempts and updates updatedAt, and a gone id throws without resurrecting', async (t) => {
  for (const backend of backends(t)) {
    const { interactionId } = await accountAndInteraction(backend);
    const job = await backend.repo.replaceAvatarJob({
      interactionId,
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
    const stored = await backend.repo.getAvatarJob(interactionId);
    assert.equal(stored?.attempts, 1, backend.name);
    assert.equal(stored?.lastError, 'status 500', backend.name);
    assert.equal(stored?.nextAttemptAt.getTime(), nextAttemptAt.getTime(), backend.name);
    assert.equal(stored?.createdAt.getTime(), job.createdAt.getTime(), backend.name);
    assert.equal(stored?.updatedAt.getTime(), backend.clock.now().getTime(), backend.name);

    await backend.repo.deleteAvatarJob(job.id);
    assert.equal(await backend.repo.getAvatarJob(interactionId), undefined, backend.name);
    assert.equal(await backend.repo.nextAvatarJobAt(), undefined, backend.name);
    await assert.rejects(
      () => backend.repo.updateAvatarJob({ ...updated, attempts: 2 }),
      (error: unknown) => error instanceof NoSuchRecordError,
      backend.name,
    );
    await backend.repo.deleteAvatarJob(job.id); // idempotent
    assert.equal(await backend.repo.getAvatarJob(interactionId), undefined, backend.name);
  }
});

test('a stale update against a replaced job id throws and leaves the new job intact', async (t) => {
  for (const backend of backends(t)) {
    const { interactionId } = await accountAndInteraction(backend);
    const first = await backend.repo.replaceAvatarJob({
      interactionId,
      mode: 'upload',
      bytes: jpegBytes(1),
      mediaType: 'image/jpeg',
      contentHash: 'hash-1',
      snapshotVersion: 1,
      nextAttemptAt: backend.clock.now(),
    });
    const second = await backend.repo.replaceAvatarJob({
      interactionId,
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
    const stored = await backend.repo.getAvatarJob(interactionId);
    assert.equal(stored?.id, second.id, backend.name);
    assert.equal(stored?.contentHash, 'hash-2', backend.name);
    assert.equal(stored?.attempts, 0, backend.name);
    assert.equal(stored?.lastError, undefined, backend.name);
  }
});

test('migration 8 adds avatar fields with old rows at version 0 and creates the avatar_jobs table', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-avatar-migration-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const before = new SqliteRepository({
    dataDirectory: directory,
    migrations: SCHEMA_MIGRATIONS.filter((migration) => migration.version <= 7),
  });
  assert.equal(before.schemaVersion, 7);
  await before.close();

  const db = new DatabaseSync(join(directory, DEFAULT_DATABASE_FILE));
  try {
    db.prepare(
      `INSERT INTO silo_accounts
         (id, extension_id, identity_account, identity_json, credential, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'old-account',
      'fake',
      '@alice@fake.example',
      JSON.stringify({ accountId: '@alice@fake.example', displayName: 'Alice' }),
      'credential',
      1,
    );
    db.prepare(
      `INSERT INTO interactions
         (id, silo_account_id, silo_item_id, kind, author_identity, body,
          silo_url, published_at, links_json, content_hash, created_at, updated_at,
          author_display_name, author_handle, author_profile_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'old-interaction',
      'old-account',
      'reply-1',
      'in-reply-to',
      '@bob@fake.example',
      'An old reply.',
      null,
      1767225600000,
      '[]',
      'old-hash',
      1767225600000,
      1767225600000,
      'Bob B.',
      '@bob@fake.example',
      'https://fake.example/@bob',
    );
  } finally {
    db.close();
  }

  const migrated = new SqliteRepository({ dataDirectory: directory });
  opened.push(migrated);
  assert.equal(migrated.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.equal(migrated.schemaVersion, 8);
  const old = await migrated.getInteraction('old-interaction');
  assert.equal(old?.authorDisplayName, 'Bob B.');
  assert.equal(old?.authorAvatarUrl, undefined);
  assert.equal(old?.avatarVersion, 0);

  const due = new Date('2026-01-02T00:00:00.000Z');
  const job = await migrated.replaceAvatarJob({
    interactionId: 'old-interaction',
    mode: 'upload',
    bytes: jpegBytes(9),
    mediaType: 'image/jpeg',
    contentHash: 'hash-old',
    snapshotVersion: 1,
    nextAttemptAt: due,
  });
  await migrated.updateInteraction({
    ...old!,
    authorAvatarUrl: 'https://avatars.example.com/avatars/hash-old.jpg',
    avatarVersion: 1,
  });
  await migrated.close();

  const reopened = new SqliteRepository({ dataDirectory: directory });
  opened.push(reopened);
  const stored = await reopened.getAvatarJob('old-interaction');
  assert.equal(stored?.id, job.id);
  assert.deepEqual(Buffer.from(stored?.bytes ?? []), Buffer.from(jpegBytes(9)));
  assert.equal((await reopened.getInteraction('old-interaction'))?.authorAvatarUrl, 'https://avatars.example.com/avatars/hash-old.jpg');
  assert.equal((await reopened.getInteraction('old-interaction'))?.avatarVersion, 1);
});

test('a download job with attempts and backoff survives a real SQLite close and reopen, and is removed when its interaction is deleted', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-avatar-download-durability-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    rmSync(directory, { recursive: true, force: true });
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
  const account = await first.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  });
  const interaction = await createInteraction(backend, account.id, 'durable-download');
  await first.updateInteraction({ ...interaction, avatarVersion: 4 });

  const createdAt = clock.now();
  const job = await first.replaceAvatarJob({
    interactionId: interaction.id,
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
  const beforeClose = await first.getAvatarJob(interaction.id);
  assert.ok(beforeClose !== undefined);
  await first.close();

  const reopened = new SqliteRepository({ dataDirectory, clock });
  opened.push(reopened);
  const stored = await reopened.getAvatarJob(interaction.id);
  assert.ok(stored !== undefined);
  assert.equal(stored.id, job.id);
  assert.equal(stored.interactionId, interaction.id);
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
  assert.equal((await reopened.getInteraction(interaction.id))?.avatarVersion, 4);
  assert.equal((await reopened.listDueAvatarJobs(createdAt)).length, 0, 'the backoff survived the restart');
  assert.equal((await reopened.listDueAvatarJobs(nextAttemptAt)).length, 1);

  // Deleting the interaction cascades to its job through the foreign key.
  const db = new DatabaseSync(join(dataDirectory, DEFAULT_DATABASE_FILE));
  try {
    db.prepare('DELETE FROM interactions WHERE id = ?').run(interaction.id);
  } finally {
    db.close();
  }
  assert.equal(await reopened.getAvatarJob(interaction.id), undefined);
  assert.equal(await reopened.nextAvatarJobAt(), undefined);
});
