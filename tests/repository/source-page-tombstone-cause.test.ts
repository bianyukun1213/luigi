import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { Repository, SourcePageTombstoneCause } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 50: both repositories keep the source page's optional tombstone cause
 * as a read-only record field with one closed vocabulary and the same live /
 * tombstone consistency rule.
 */

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-tombstone-cause-'));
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

async function newPage(repo: Repository, opaqueId: string) {
  const account =
    (await repo.listSiloAccounts())[0] ??
    (await repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'a-credential',
    }));
  const interaction = await repo.createInteraction({
    siloAccountId: account.id,
    siloItemId: `item-${opaqueId}`,
    type: 'like-of',
    authorIdentity: '@bob@fake.example',
    body: 'A like.',
    siloPermalink: 'https://fake.example/@bob/1',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [{ url: 'https://own.example/post/1', role: 'reply-to' }],
    contentHash: `hash-${opaqueId}`,
  });
  return repo.createSourcePageWithTargets(
    { interactionId: interaction.id, opaqueId, state: 'live' },
    ['https://own.example/post/1'],
  );
}

test('both repositories persist each tombstone cause and keep live pages without one', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name, clock } = backend;
    const created = await newPage(repo, 'opaque-1');
    assert.equal(created.page.state, 'live', name);
    assert.equal(created.page.tombstoneCause, undefined, `${name}: a live page has no cause`);
    assert.deepEqual(await repo.getSourcePage(created.page.id), created.page, name);

    for (const cause of ['silo-deleted', 'operator'] as const) {
      clock.advance(1000);
      await repo.updateSourcePage({ ...created.page, state: 'tombstone', tombstoneCause: cause });
      const stored = await repo.getSourcePage(created.page.id);
      assert.equal(stored?.state, 'tombstone', name);
      assert.equal(stored?.tombstoneCause, cause, `${name}: ${cause} is persisted`);
      assert.deepEqual(await repo.findSourcePageByInteraction(created.page.interactionId), stored, name);
      assert.deepEqual(await repo.findSourcePageByOpaqueId('opaque-1'), stored, name);
      assert.equal(stored?.updatedAt.getTime(), clock.now().getTime(), name);
    }

    const targets = await repo.listTargets(created.page.id);
    assert.deepEqual(
      targets.map((target) => [target.targetUrl, target.state, target.attempts]),
      [['https://own.example/post/1', 'unsent', 0]],
      `${name}: changing the page cause leaves its targets alone`,
    );

    // Returning to live clears the cause through the same record shape.
    const stored = await repo.getSourcePage(created.page.id);
    assert.ok(stored !== undefined);
    await repo.updateSourcePage({ ...stored, state: 'live', tombstoneCause: undefined });
    const liveAgain = await repo.getSourcePage(created.page.id);
    assert.equal(liveAgain?.state, 'live', name);
    assert.equal(liveAgain?.tombstoneCause, undefined, name);
  }
});

test('both repositories refuse an inconsistent or unknown tombstone cause on create and update', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const created = await newPage(repo, 'opaque-bad');
    const page = created.page;

    await assert.rejects(
      () => repo.updateSourcePage({ ...page, state: 'tombstone' }),
      /tombstone cause/i,
      `${name}: a tombstone requires a cause`,
    );
    await assert.rejects(
      () => repo.updateSourcePage({ ...page, tombstoneCause: 'operator' }),
      /tombstone cause/i,
      `${name}: a live page may not carry a cause`,
    );
    await assert.rejects(
      () =>
        repo.updateSourcePage({
          ...page,
          state: 'tombstone',
          tombstoneCause: 'somebody-else' as SourcePageTombstoneCause,
        }),
      /tombstone cause/i,
      `${name}: an unknown cause is refused`,
    );
    await assert.rejects(
      () =>
        repo.createSourcePage({
          interactionId: page.interactionId,
          opaqueId: 'opaque-other',
          state: 'tombstone',
          tombstoneCause: 'somebody-else' as SourcePageTombstoneCause,
        }),
      /tombstone cause/i,
      `${name}: create also refuses an unknown cause`,
    );
    assert.deepEqual(await repo.getSourcePage(page.id), page, `${name}: refused updates write nothing`);
  }
});
