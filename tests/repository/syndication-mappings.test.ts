import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { isActiveSyndicationMapping } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 10: syndication mappings are persisted records with the same
 * uniqueness in both repository implementations. Every assertion is on the
 * repository's public behaviour: what comes back after writes and a reopen.
 */

const COPY = 'https://social.example/@alice/copy-1';
const OTHER_COPY = 'https://social.example/@alice/copy-2';
const OWN_POST = 'https://own.example/posts/1';

function sqliteStorage(t: TestContext): {
  open(): SqliteRepository;
  readonly directory: string;
} {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-mappings-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  return {
    directory,
    open(): SqliteRepository {
      const repo = new SqliteRepository({
        dataDirectory: directory,
        newId: countingIds('rec'),
        clock: new FakeClock('2026-01-01T00:00:00.000Z'),
      });
      opened.push(repo);
      return repo;
    },
  };
}

test('a manually imported mapping persists across a SQLite reopen and re-importing the pair keeps one record', async (t) => {
  const storage = sqliteStorage(t);
  const first = storage.open();
  const saved = await first.upsertSyndicationMapping({
    siloCopyUrl: COPY,
    ownSiteUrl: OWN_POST,
    manual: true,
  });
  assert.equal(saved.manual, true);
  assert.equal(saved.discovered, false);
  assert.equal(isActiveSyndicationMapping(saved), true);
  await first.close();

  const reopened = storage.open();
  const listed = await reopened.listSyndicationMappings();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, saved.id);
  assert.equal(listed[0]?.siloCopyUrl, COPY);
  assert.equal(listed[0]?.ownSiteUrl, OWN_POST);

  const again = await reopened.upsertSyndicationMapping({
    siloCopyUrl: COPY,
    ownSiteUrl: OWN_POST,
    manual: true,
  });
  assert.equal(again.id, saved.id);
  assert.equal((await reopened.listSyndicationMappings()).length, 1);
});

test('manual and discovered claims for the same pair resolve to one mapping in both repositories', async (t) => {
  const storage = sqliteStorage(t);
  const repositories: Repository[] = [
    storage.open(),
    new InMemoryRepository({
      newId: countingIds('rec'),
      clock: new FakeClock('2026-01-01T00:00:00.000Z'),
    }),
  ];

  for (const repo of repositories) {
    const manual = await repo.upsertSyndicationMapping({
      siloCopyUrl: COPY,
      ownSiteUrl: OWN_POST,
      manual: true,
    });
    await repo.syncDiscoveredSyndicationMappings(OWN_POST, [COPY]);
    let listed = await repo.listSyndicationMappings();
    assert.equal(listed.length, 1, 'one mapping for the pair across both routes');
    assert.equal(listed[0]?.id, manual.id);
    assert.equal(listed[0]?.manual, true);
    assert.equal(listed[0]?.discovered, true);

    // Discovery retracting its claim leaves the manual claim active and keeps
    // the record.
    await repo.syncDiscoveredSyndicationMappings(OWN_POST, []);
    listed = await repo.listSyndicationMappings();
    assert.equal(listed.length, 1, 'the mapping record is preserved when it disappears');
    assert.equal(listed[0]?.id, manual.id);
    assert.equal(listed[0]?.manual, true);
    assert.equal(listed[0]?.discovered, false);
    assert.equal(isActiveSyndicationMapping(listed[0]!), true);
    assert.equal((await repo.listSyndicationMappings({ activeOnly: true })).length, 1);

    // Discovery seeing it again reactivates the same row rather than adding one.
    await repo.syncDiscoveredSyndicationMappings(OWN_POST, [COPY]);
    listed = await repo.listSyndicationMappings();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, manual.id);
    assert.equal(listed[0]?.discovered, true);
  }
});

test('a discovered mapping that disappears stops being active, stays listed, and a manual mapping is unaffected', async (t) => {
  const storage = sqliteStorage(t);
  const repositories: Repository[] = [
    storage.open(),
    new InMemoryRepository({
      newId: countingIds('rec'),
      clock: new FakeClock('2026-01-01T00:00:00.000Z'),
    }),
  ];

  for (const repo of repositories) {
    const manual = await repo.upsertSyndicationMapping({
      siloCopyUrl: COPY,
      ownSiteUrl: OWN_POST,
      manual: true,
    });
    await repo.syncDiscoveredSyndicationMappings(OWN_POST, [OTHER_COPY]);
    let all = await repo.listSyndicationMappings();
    assert.equal(all.length, 2);
    const discovered = all.find((mapping) => mapping.siloCopyUrl === OTHER_COPY);
    assert.ok(discovered !== undefined);
    assert.equal(discovered.manual, false);
    assert.equal(discovered.discovered, true);
    assert.equal((await repo.listSyndicationMappings({ activeOnly: true })).length, 2);

    // The own-site post no longer lists the other copy.
    await repo.syncDiscoveredSyndicationMappings(OWN_POST, []);
    all = await repo.listSyndicationMappings();
    assert.equal(all.length, 2, 'existing mapping records are not destroyed');
    const retracted = all.find((mapping) => mapping.siloCopyUrl === OTHER_COPY);
    assert.ok(retracted !== undefined);
    assert.equal(retracted.id, discovered.id);
    assert.equal(retracted.discovered, false);
    assert.equal(isActiveSyndicationMapping(retracted), false);
    assert.equal(isActiveSyndicationMapping(all.find((mapping) => mapping.id === manual.id)!), true);

    const active = await repo.listSyndicationMappings({ activeOnly: true });
    assert.deepEqual(
      active.map((mapping) => mapping.siloCopyUrl),
      [COPY],
      'the retracted discovered mapping stops being used while the manual one stays active',
    );
  }
});

test('a discovered mapping is written once per pair and drop-and-reappear keeps the same row', async (t) => {
  const storage = sqliteStorage(t);
  const repository = storage.open();
  await repository.syncDiscoveredSyndicationMappings(OWN_POST, [COPY, COPY]);
  let listed = await repository.listSyndicationMappings();
  assert.equal(listed.length, 1);
  const id = listed[0]?.id;
  assert.equal(listed[0]?.discovered, true);
  assert.equal(listed[0]?.manual, false);

  await repository.syncDiscoveredSyndicationMappings(OWN_POST, []);
  listed = await repository.listSyndicationMappings({ activeOnly: true });
  assert.equal(listed.length, 0);
  assert.equal((await repository.listSyndicationMappings()).length, 1);

  await repository.syncDiscoveredSyndicationMappings(OWN_POST, [COPY]);
  listed = await repository.listSyndicationMappings();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, id);
  assert.equal(listed[0]?.discovered, true);
});
