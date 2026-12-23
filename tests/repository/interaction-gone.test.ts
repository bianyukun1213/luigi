import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { InteractionRecord, Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 23: the gone lifecycle state is a persisted field of the interaction
 * record in both repository implementations, and reopening SQLite preserves it.
 */

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-interaction-gone-'));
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

async function newInteraction(repo: Repository, siloItemId = 'like-1'): Promise<InteractionRecord> {
  const account =
    (await repo.listSiloAccounts())[0] ??
    (await repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'a-credential',
    }));
  return await repo.createInteraction({
    siloAccountId: account.id,
    siloItemId,
    type: 'like-of',
    authorIdentity: '@bob@fake.example',
    body: 'A like that waits for an own-site target.',
    siloPermalink: 'https://fake.example/@bob/1',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [],
    contentHash: 'hash-1',
  });
}

test('both repositories start an interaction without gone state and persist a gone timestamp without creating a page or target', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name, clock } = backend;
    const created = await newInteraction(repo);
    assert.equal(created.goneAt, undefined, `${name}: a fresh interaction is waiting`);

    clock.advance(5_000);
    const goneAt = clock.now();
    await repo.updateInteraction({ ...created, goneAt });

    const loaded = await repo.getInteraction(created.id);
    assert.ok(loaded !== undefined, name);
    assert.equal(loaded.goneAt?.getTime(), goneAt.getTime(), `${name}: goneAt round-trips`);
    assert.equal(loaded.body, created.body, `${name}: the stored interaction stays intact`);
    assert.equal(loaded.contentHash, created.contentHash, name);
    assert.deepEqual(await repo.findInteractionBySiloItem(created.siloAccountId, 'like-1'), loaded, name);
    assert.deepEqual(await repo.listInteractions(created.siloAccountId), [loaded], name);
    assert.equal(await repo.findSourcePageByInteraction(created.id), undefined, name);
    assert.deepEqual(await repo.listPendingDeliveryTargets(), [], name);
  }
});

test('creating an interaction directly with gone state round-trips through both repositories', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const account = await repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'a-credential',
    });
    const goneAt = new Date('2026-02-01T00:00:00.000Z');
    const created = await repo.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'already-gone',
      type: 'like-of',
      authorIdentity: '@bob@fake.example',
      body: 'Gone before any page existed.',
      siloPermalink: 'https://fake.example/@bob/1',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [],
      contentHash: 'hash-gone',
      goneAt,
    });
    const loaded = await repo.getInteraction(created.id);
    assert.equal(loaded?.goneAt?.getTime(), goneAt.getTime(), name);
  }
});

test('closing and reopening SQLite preserves a gone interaction and its page-less, target-less shape', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-interaction-gone-reopen-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const first = new SqliteRepository({
    dataDirectory: directory,
    clock,
    newId: countingIds('rec'),
  });
  opened.push(first);
  const created = await newInteraction(first);
  clock.advance(1_000);
  const goneAt = clock.now();
  await first.updateInteraction({ ...created, goneAt });
  await first.close();

  const reopened = new SqliteRepository({
    dataDirectory: directory,
    clock,
    newId: countingIds('again'),
  });
  opened.push(reopened);
  const loaded = await reopened.getInteraction(created.id);
  assert.equal(loaded?.goneAt?.getTime(), goneAt.getTime());
  assert.deepEqual(await reopened.listInteractions(created.siloAccountId), [loaded]);
  assert.equal(await reopened.findSourcePageByInteraction(created.id), undefined);
  assert.deepEqual(await reopened.listPendingDeliveryTargets(), []);
});
