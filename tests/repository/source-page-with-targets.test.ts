import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import { UniqueViolationError } from '../../src/repository/errors.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 19: a source page and its complete first batch of target rows are one
 * atomic repository operation, and both implementations leave nothing behind
 * when any part of it fails.
 */

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-first-targets-'));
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

async function newInteraction(repo: Repository, siloItemId = 'like-1'): Promise<string> {
  const account =
    (await repo.listSiloAccounts())[0] ??
    (await repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'a-credential',
    }));
  const interaction = await repo.createInteraction({
    siloAccountId: account.id,
    siloItemId,
    type: 'like-of',
    authorIdentity: '@bob@fake.example',
    body: 'A like.',
    siloPermalink: 'https://fake.example/@bob/1',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [{ url: 'https://own.example/post/1', role: 'reply-to' }],
    contentHash: 'hash-1',
  });
  return interaction.id;
}

test('both repositories create a live source page and its complete first target batch atomically', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const interactionId = await newInteraction(repo);
    const created = await repo.createSourcePageWithTargets(
      { interactionId, opaqueId: 'opaque-1', state: 'live' },
      ['https://own.example/post/1', 'https://own.example/post/2'],
    );

    assert.equal(created.page.interactionId, interactionId, name);
    assert.equal(created.page.opaqueId, 'opaque-1', name);
    assert.equal(created.page.state, 'live', name);
    assert.deepEqual(created.targets.map((target) => target.targetUrl), [
      'https://own.example/post/1',
      'https://own.example/post/2',
    ], name);
    assert.deepEqual(
      created.targets.map((target) => [target.state, target.attempts, target.sourcePageId]),
      [
        ['unsent', 0, created.page.id],
        ['unsent', 0, created.page.id],
      ],
      `${name}: every first target starts unsent with zero attempts on the new page`,
    );
    assert.equal(new Set(created.targets.map((target) => target.id)).size, 2, name);

    assert.deepEqual(await repo.getSourcePage(created.page.id), created.page, name);
    assert.deepEqual(
      await repo.findSourcePageByInteraction(interactionId),
      created.page,
      name,
    );
    assert.deepEqual(await repo.listTargets(created.page.id), created.targets, name);
    assert.deepEqual(
      (await repo.listPendingDeliveryTargets()).map((target) => target.id),
      created.targets.map((target) => target.id),
      `${name}: both first targets enter the normal pending-delivery query`,
    );
    assert.deepEqual(
      (await repo.listTargetsAwaitingDelivery(backend.clock.now())).map((target) => target.id),
      created.targets.map((target) => target.id),
      name,
    );
  }
});

test('both repositories leave no page and no target rows when the atomic creation fails, and a later retry succeeds', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const interactionId = await newInteraction(repo);

    // The duplicate second target fails after the page and the first target
    // would have been written, so only a real rollback leaves nothing behind.
    await assert.rejects(
      () =>
        repo.createSourcePageWithTargets(
          { interactionId, opaqueId: 'opaque-1', state: 'live' },
          ['https://own.example/post/1', 'https://own.example/post/1'],
        ),
      (error: unknown) => error instanceof UniqueViolationError,
      name,
    );
    assert.equal(await repo.findSourcePageByInteraction(interactionId), undefined, name);
    assert.equal(await repo.findSourcePageByOpaqueId('opaque-1'), undefined, name);
    assert.deepEqual(await repo.listPendingDeliveryTargets(), [], name);

    const retried = await repo.createSourcePageWithTargets(
      { interactionId, opaqueId: 'opaque-1', state: 'live' },
      ['https://own.example/post/1', 'https://own.example/post/2'],
    );
    assert.equal(retried.page.opaqueId, 'opaque-1', name);
    assert.equal((await repo.listTargets(retried.page.id)).length, 2, name);

    // One page per interaction and one page per opaque identifier stay unique.
    await assert.rejects(
      () =>
        repo.createSourcePageWithTargets(
          { interactionId, opaqueId: 'opaque-2', state: 'live' },
          ['https://own.example/post/3'],
        ),
      (error: unknown) => error instanceof UniqueViolationError,
      name,
    );
    const otherInteractionId = await newInteraction(repo, 'like-2');
    await assert.rejects(
      () =>
        repo.createSourcePageWithTargets(
          { interactionId: otherInteractionId, opaqueId: 'opaque-1', state: 'live' },
          ['https://own.example/post/3'],
        ),
      (error: unknown) => error instanceof UniqueViolationError,
      name,
    );
    assert.equal(await repo.findSourcePageByInteraction(otherInteractionId), undefined, name);
    assert.deepEqual(
      (await repo.listPendingDeliveryTargets()).map((target) => target.id).sort(),
      retried.targets.map((target) => target.id).sort(),
      `${name}: the refused creations added no rows`,
    );
  }
});

test('both repositories refuse a source page with an empty first target batch and leave no page', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const interactionId = await newInteraction(repo);
    await assert.rejects(
      () =>
        repo.createSourcePageWithTargets(
          { interactionId, opaqueId: 'opaque-1', state: 'live' },
          [],
        ),
      /at least one target/i,
      name,
    );
    assert.equal(await repo.findSourcePageByInteraction(interactionId), undefined, name);
    assert.equal(await repo.findSourcePageByOpaqueId('opaque-1'), undefined, name);
    assert.deepEqual(await repo.listPendingDeliveryTargets(), [], name);
  }
});

test('a committed source page and its first targets survive closing and reopening SQLite', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-first-targets-reopen-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const first = new SqliteRepository({
    dataDirectory: directory,
    newId: countingIds('rec'),
  });
  opened.push(first);
  const interactionId = await newInteraction(first);
  const created = await first.createSourcePageWithTargets(
    { interactionId, opaqueId: 'opaque-1', state: 'live' },
    ['https://own.example/post/1', 'https://own.example/post/2'],
  );
  await first.close();

  const reopened = new SqliteRepository({
    dataDirectory: directory,
    newId: countingIds('again'),
  });
  opened.push(reopened);
  assert.deepEqual(await reopened.findSourcePageByInteraction(interactionId), created.page);
  assert.deepEqual(await reopened.listTargets(created.page.id), created.targets);
  assert.deepEqual(
    (await reopened.listPendingDeliveryTargets()).map((target) => target.id),
    created.targets.map((target) => target.id),
  );
});
