import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { Repository, TargetRecord } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * The pending-delivery query contract shared by both repository implementations:
 * every `unsent` and `error` target regardless of `nextAttemptAt`, in creation
 * order, with terminal states left out.
 */

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-pending-targets-'));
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

async function createSourcePage(repo: Repository): Promise<string> {
  const account = await repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'a-credential',
  });
  const interaction = await repo.createInteraction({
    siloAccountId: account.id,
    siloItemId: 'item-1',
    type: 'like-of',
    authorIdentity: '@bob@fake.example',
    authorDisplayName: 'Bob B.',
    body: 'What a lovely post.',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [],
    contentHash: 'hash-1',
  });
  const page = await repo.createSourcePage({
    interactionId: interaction.id,
    opaqueId: 'opaque-1',
    state: 'live',
  });
  return page.id;
}

async function createTarget(
  backend: Backend,
  sourcePageId: string,
  name: string,
  fields: Partial<TargetRecord>,
): Promise<TargetRecord> {
  return backend.repo.createTarget({
    sourcePageId,
    targetUrl: `https://own.example/post/${name}`,
    state: 'unsent',
    attempts: 0,
    ...fields,
  });
}

test('listPendingDeliveryTargets includes every unsent and error target in creation order and excludes terminal states in both repositories', async (t) => {
  for (const backend of backends(t)) {
    const sourcePageId = await createSourcePage(backend.repo);
    const now = backend.clock.now();
    const future = new Date(now.getTime() + 60 * 60 * 1_000);
    const past = new Date(now.getTime() - 1_000);

    // Interleaved on purpose: creation order is the ordering the query promises.
    const firstSent = await createTarget(backend, sourcePageId, 'first-sent', {
      state: 'sent',
      attempts: 1,
    });
    const unsent = await createTarget(backend, sourcePageId, 'unsent', {
      state: 'unsent',
      attempts: 2,
      nextAttemptAt: future,
    });
    const errorFuture = await createTarget(backend, sourcePageId, 'error-future', {
      state: 'error',
      attempts: 2,
      lastAttemptAt: now,
      nextAttemptAt: future,
      lastReason: 'server-error',
      lastError: 'destination server-error',
      statusCode: 500,
    });
    const skipped = await createTarget(backend, sourcePageId, 'skipped', {
      state: 'skipped',
      attempts: 3,
      lastReason: 'no-endpoint',
    });
    const errorNoTime = await createTarget(backend, sourcePageId, 'error-no-time', {
      state: 'error',
      attempts: 1,
    });
    const failed = await createTarget(backend, sourcePageId, 'failed', {
      state: 'failed',
      attempts: 4,
      lastReason: 'client-error',
      lastError: 'destination answered 404',
      statusCode: 404,
    });
    const errorPast = await createTarget(backend, sourcePageId, 'error-past', {
      state: 'error',
      attempts: 1,
      lastAttemptAt: past,
      nextAttemptAt: past,
      lastReason: 'timeout',
      lastError: 'destination timeout',
    });
    const sentUnchanged = await createTarget(backend, sourcePageId, 'sent-unchanged', {
      state: 'sent',
      attempts: 1,
      lastAttemptAt: past,
      statusCode: 204,
      endpoint: 'https://own.example/webmention',
    });

    // Updating an existing target keeps it in its original creation position.
    backend.clock.advance(1_000);
    const current = await backend.repo.getTarget(firstSent.id);
    assert.ok(current !== undefined, backend.name);
    await backend.repo.updateTarget({
      ...current,
      state: 'error',
      attempts: 2,
      lastAttemptAt: backend.clock.now(),
      nextAttemptAt: future,
      lastReason: 'rate-limited',
      lastError: 'destination rate-limited',
      statusCode: 429,
    });

    const pending = await backend.repo.listPendingDeliveryTargets();
    assert.deepEqual(
      pending.map((target) => target.id),
      [firstSent.id, unsent.id, errorFuture.id, errorNoTime.id, errorPast.id],
      `${backend.name}: unsent and error targets appear in creation order, updated or not`,
    );
    assert.deepEqual(
      pending.map((target) => target.targetUrl),
      [
        'https://own.example/post/first-sent',
        'https://own.example/post/unsent',
        'https://own.example/post/error-future',
        'https://own.example/post/error-no-time',
        'https://own.example/post/error-past',
      ],
      `${backend.name}: creation order survives an update`,
    );
    for (const excluded of [skipped, failed, sentUnchanged]) {
      assert.equal(
        pending.some((target) => target.id === excluded.id),
        false,
        `${backend.name}: ${excluded.state} target ${excluded.targetUrl} is excluded`,
      );
    }
    const futureRecord = pending.find((target) => target.id === errorFuture.id);
    assert.ok(futureRecord !== undefined, backend.name);
    assert.equal(futureRecord.attempts, 2, backend.name);
    assert.equal(futureRecord.nextAttemptAt?.toISOString(), future.toISOString(), backend.name);
    assert.equal(futureRecord.lastReason, 'server-error', backend.name);

    // The ordinary query keeps its time predicate: future errors wait, while
    // every unsent target and due (or timeless error) target remains selected.
    const due = await backend.repo.listTargetsAwaitingDelivery(now);
    assert.deepEqual(
      due.map((target) => target.id),
      [unsent.id, errorNoTime.id, errorPast.id],
      `${backend.name}: the ordinary query still respects nextAttemptAt`,
    );

    // Calling the pending query twice yields the same deterministic order.
    const again = await backend.repo.listPendingDeliveryTargets();
    assert.deepEqual(
      again.map((target) => target.id),
      pending.map((target) => target.id),
      `${backend.name}: repeated reads keep the same order`,
    );
  }
});

test('listPendingDeliveryTargets is empty when no target is pending in either repository', async (t) => {
  for (const backend of backends(t)) {
    const sourcePageId = await createSourcePage(backend.repo);
    await createTarget(backend, sourcePageId, 'only-sent', { state: 'sent', attempts: 1 });
    await createTarget(backend, sourcePageId, 'only-skipped', {
      state: 'skipped',
      attempts: 1,
      lastReason: 'no-endpoint',
    });
    await createTarget(backend, sourcePageId, 'only-failed', {
      state: 'failed',
      attempts: 1,
      lastReason: 'client-error',
    });

    assert.deepEqual(await backend.repo.listPendingDeliveryTargets(), [], backend.name);
  }
});
