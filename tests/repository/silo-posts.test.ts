import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import { NoSuchRecordError, UniqueViolationError } from '../../src/repository/errors.ts';
import type { NewSiloPost, Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 13: silo posts are their own record kind with their own lifecycle. The
 * two repository implementations share this contract, and interactions keep a
 * namespace of their own.
 */

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-silo-posts-'));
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

function accountFields(accountId = '@alice@fake.example') {
  return {
    extensionId: 'fake',
    identity: { accountId, displayName: 'Alice' },
    credential: 'a-credential',
  };
}

function siloPostFields(siloAccountId: string, overrides: Partial<NewSiloPost> = {}): NewSiloPost {
  return {
    siloAccountId,
    siloItemId: 'post-1',
    authorIdentity: 'fake:channel:1',
    authorDisplayName: 'Alice',
    authorHandle: '@alice@fake.example',
    authorProfileUrl: 'https://fake.example/@alice',
    body: 'A silo post.',
    siloPermalink: 'https://fake.example/@alice/1',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [{ url: 'https://own.example/post/1', role: 'in-body' }],
    contentHash: 'hash-1',
    ...overrides,
  };
}

test('both repositories create, read, find, list and update silo posts with account isolation', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock, name } = backend;
    const first = await repo.createSiloAccount(accountFields());
    const second = await repo.createSiloAccount(accountFields('@carol@fake.example'));

    const created = await repo.createSiloPost(siloPostFields(first.id));
    assert.equal(created.siloAccountId, first.id, name);
    assert.equal(created.siloItemId, 'post-1');
    assert.equal(created.authorIdentity, 'fake:channel:1');
    assert.equal(created.authorDisplayName, 'Alice');
    assert.equal(created.authorHandle, '@alice@fake.example');
    assert.equal(created.authorProfileUrl, 'https://fake.example/@alice');
    assert.equal(created.body, 'A silo post.');
    assert.equal(created.siloPermalink, 'https://fake.example/@alice/1');
    assert.equal(created.contentHash, 'hash-1');
    assert.equal(created.publishedAt.getTime(), new Date('2026-01-01T00:00:00.000Z').getTime());
    assert.deepEqual(created.links, [{ url: 'https://own.example/post/1', role: 'in-body' }]);
    assert.equal(created.createdAt.getTime(), clock.now().getTime());
    assert.equal(created.updatedAt.getTime(), clock.now().getTime());
    assert.ok(created.id !== '');

    assert.deepEqual(await repo.getSiloPost(created.id), created, name);
    assert.deepEqual(await repo.findSiloPostBySiloItem(first.id, 'post-1'), created, name);
    assert.equal(await repo.findSiloPostBySiloItem(second.id, 'post-1'), undefined, name);
    assert.deepEqual(await repo.listSiloPosts(first.id), [created], name);
    assert.deepEqual(await repo.listSiloPosts(second.id), [], name);

    // Another account's post is stored under its own account and never leaks.
    const other = await repo.createSiloPost(
      siloPostFields(second.id, { body: 'Someone else.', contentHash: 'hash-other' }),
    );
    assert.deepEqual(await repo.listSiloPosts(first.id), [created], name);
    assert.deepEqual(await repo.listSiloPosts(second.id), [other], name);
    assert.equal(await repo.findSiloPostBySiloItem(first.id, 'post-1') !== undefined, true, name);

    // The same silo item id is unique within one account.
    await assert.rejects(
      () => repo.createSiloPost(siloPostFields(first.id)),
      (error: unknown) =>
        error instanceof UniqueViolationError &&
        error.message.startsWith('silo post for silo item already recorded: '),
      name,
    );

    clock.advance(5_000);
    const updated = {
      ...created,
      body: 'An edited silo post.',
      siloPermalink: 'https://fake.example/@alice/1-edited',
      contentHash: 'hash-2',
      authorDisplayName: undefined,
      authorHandle: undefined,
      authorProfileUrl: undefined,
    };
    await repo.updateSiloPost(updated);
    const stored = await repo.getSiloPost(created.id);
    assert.ok(stored !== undefined);
    assert.equal(stored.body, 'An edited silo post.');
    assert.equal(stored.siloPermalink, 'https://fake.example/@alice/1-edited');
    assert.equal(stored.contentHash, 'hash-2');
    assert.equal(stored.authorDisplayName, undefined);
    assert.equal(stored.authorHandle, undefined);
    assert.equal(stored.authorProfileUrl, undefined);
    assert.equal(stored.createdAt.getTime(), created.createdAt.getTime(), name);
    assert.equal(stored.updatedAt.getTime(), clock.now().getTime(), name);
    assert.deepEqual(await repo.findSiloPostBySiloItem(first.id, 'post-1'), stored, name);
    assert.deepEqual(await repo.listSiloPosts(first.id), [stored], name);

    await assert.rejects(
      () => repo.updateSiloPost({ ...stored, id: 'missing-silo-post' }),
      (error: unknown) => error instanceof NoSuchRecordError && error.message.includes('silo post'),
      name,
    );
    assert.equal(await repo.getSiloPost('missing-silo-post'), undefined, name);
  }
});

test('both repositories move a silo post key on update so find and list follow it', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const first = await repo.createSiloAccount(accountFields());
    const second = await repo.createSiloAccount(accountFields('@carol@fake.example'));
    const created = await repo.createSiloPost(siloPostFields(first.id));

    const moved = { ...created, siloAccountId: second.id, siloItemId: 'post-moved' };
    await repo.updateSiloPost(moved);

    const stored = await repo.getSiloPost(created.id);
    assert.equal(stored?.siloAccountId, second.id, name);
    assert.equal(stored?.siloItemId, 'post-moved', name);
    assert.equal(await repo.findSiloPostBySiloItem(first.id, 'post-1'), undefined, name);
    assert.deepEqual(await repo.findSiloPostBySiloItem(second.id, 'post-moved'), stored, name);
    assert.deepEqual(await repo.listSiloPosts(first.id), [], name);
    assert.deepEqual(await repo.listSiloPosts(second.id), [stored], name);

    // A same-account item-id move follows the same key.
    assert.ok(stored !== undefined);
    await repo.updateSiloPost({ ...stored, siloItemId: 'post-renamed' });
    assert.equal(await repo.findSiloPostBySiloItem(second.id, 'post-moved'), undefined, name);
    const renamed = await repo.findSiloPostBySiloItem(second.id, 'post-renamed');
    assert.equal(renamed?.id, created.id, name);
    assert.deepEqual(await repo.listSiloPosts(second.id), [renamed], name);
  }
});

test('both repositories refuse a silo-post update onto another post key without corrupting either record', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock, name } = backend;
    const first = await repo.createSiloAccount(accountFields());
    const second = await repo.createSiloAccount(accountFields('@carol@fake.example'));
    const kept = await repo.createSiloPost(siloPostFields(first.id, { body: 'Kept.' }));
    const otherAccount = await repo.createSiloPost(
      siloPostFields(second.id, { body: 'Other account.' }),
    );
    const secondInFirst = await repo.createSiloPost(
      siloPostFields(first.id, { siloItemId: 'post-2', body: 'Second in first.' }),
    );
    clock.advance(5_000);

    const isCollision = (error: unknown): boolean =>
      error instanceof UniqueViolationError &&
      error.message.startsWith('silo post for silo item already recorded: ');

    await assert.rejects(
      () => repo.updateSiloPost({ ...otherAccount, siloAccountId: first.id, body: 'Colliding edit.' }),
      isCollision,
      name,
    );
    await assert.rejects(
      () => repo.updateSiloPost({ ...secondInFirst, siloItemId: 'post-1', body: 'Colliding edit.' }),
      isCollision,
      name,
    );

    assert.deepEqual(await repo.getSiloPost(kept.id), kept, name);
    assert.deepEqual(await repo.getSiloPost(otherAccount.id), otherAccount, name);
    assert.deepEqual(await repo.getSiloPost(secondInFirst.id), secondInFirst, name);
    assert.deepEqual(await repo.findSiloPostBySiloItem(first.id, 'post-1'), kept, name);
    assert.deepEqual(await repo.findSiloPostBySiloItem(second.id, 'post-1'), otherAccount, name);
    assert.deepEqual(await repo.findSiloPostBySiloItem(first.id, 'post-2'), secondInFirst, name);
    assert.deepEqual(await repo.listSiloPosts(first.id), [kept, secondInFirst], name);
    assert.deepEqual(await repo.listSiloPosts(second.id), [otherAccount], name);
  }
});

test('silo posts and interactions live in separate namespaces in both repositories', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const account = await repo.createSiloAccount(accountFields());

    const siloPost = await repo.createSiloPost(siloPostFields(account.id, { siloItemId: 'shared-1' }));
    assert.deepEqual(
      await repo.listInteractions(account.id),
      [],
      `${name}: a silo post never appears as an interaction`,
    );
    assert.equal(
      await repo.findInteractionBySiloItem(account.id, 'shared-1'),
      undefined,
      `${name}: a silo post is never found as an interaction`,
    );

    const interaction = await repo.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'shared-1',
      type: 'like-of',
      authorIdentity: '@bob@fake.example',
      body: 'A like.',
      siloPermalink: 'https://fake.example/@bob/1',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [],
      contentHash: 'hash-like',
    });
    assert.deepEqual(await repo.listInteractions(account.id), [interaction], name);
    assert.deepEqual(
      await repo.findInteractionBySiloItem(account.id, 'shared-1'),
      interaction,
      name,
    );
    assert.deepEqual(await repo.listSiloPosts(account.id), [siloPost], name);
    assert.deepEqual(await repo.findSiloPostBySiloItem(account.id, 'shared-1'), siloPost, name);

    const editedSiloPost = { ...siloPost, body: 'A changed silo post.', contentHash: 'hash-2' };
    await repo.updateSiloPost(editedSiloPost);
    assert.deepEqual(await repo.getInteraction(interaction.id), interaction, name);
    assert.deepEqual(await repo.getSiloPost(siloPost.id), editedSiloPost, name);

    const editedInteraction = { ...interaction, body: 'A changed like.', contentHash: 'hash-3' };
    await repo.updateInteraction(editedInteraction);
    assert.deepEqual(await repo.getInteraction(interaction.id), editedInteraction, name);
    assert.deepEqual(await repo.getSiloPost(siloPost.id), editedSiloPost, name);
    assert.deepEqual(await repo.listInteractions(account.id), [editedInteraction], name);
    assert.deepEqual(await repo.listSiloPosts(account.id), [editedSiloPost], name);
  }
});

test('both repositories keep optional silo-post fields absent when they were not supplied', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const account = await repo.createSiloAccount(accountFields());
    const minimal: NewSiloPost = {
      siloAccountId: account.id,
      siloItemId: 'minimal-1',
      authorIdentity: 'fake:channel:1',
      body: 'No optional fields.',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [],
      contentHash: 'hash-minimal',
    };
    const created = await repo.createSiloPost(minimal);
    assert.equal(created.authorDisplayName, undefined, name);
    assert.equal(created.authorHandle, undefined, name);
    assert.equal(created.authorProfileUrl, undefined, name);
    assert.equal(created.siloPermalink, undefined, name);
    assert.deepEqual(await repo.getSiloPost(created.id), created, name);
    assert.deepEqual(await repo.findSiloPostBySiloItem(account.id, 'minimal-1'), created, name);
  }
});
