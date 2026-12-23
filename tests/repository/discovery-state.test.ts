import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Discovery's own persisted state: the negative-result readings, when a run
 * last completed, and the batch form of mapping sync. Both repository
 * implementations must agree, and SQLite must keep the state across a reopen.
 */

function storage(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-discovery-state-'));
  t.after(() => removeScratchDirectory(directory));
  return directory;
}

test('both repositories store the discovery schedule and replace a crawled page reading', async (t) => {
  const repos: Repository[] = [
    new InMemoryRepository({ newId: countingIds('mem') }),
    new SqliteRepository({
      dataDirectory: storage(t),
      newId: countingIds('sql'),
    }),
  ];
  for (const repo of repos) {
    assert.deepEqual(await repo.getDiscoveryState(), {});

    const firstRun = new Date('2026-01-02T03:04:05.000Z');
    await repo.recordDiscoveryRun(firstRun);
    assert.deepEqual((await repo.getDiscoveryState()).lastRunAt, firstRun);

    const laterRun = new Date('2026-01-02T04:00:00.000Z');
    await repo.recordDiscoveryRun(laterRun);
    assert.deepEqual((await repo.getDiscoveryState()).lastRunAt, laterRun);

    const examinedAt = new Date('2026-01-02T03:00:00.000Z');
    await repo.recordCrawledPages([
      {
        ownSiteUrl: 'https://own.example/posts/b',
        hasSyndication: false,
        lastExaminedAt: examinedAt,
      },
      {
        ownSiteUrl: 'https://own.example/posts/a',
        hasSyndication: true,
        lastExaminedAt: examinedAt,
      },
    ]);
    let pages = await repo.listCrawledPages();
    assert.deepEqual(
      pages.map((page) => [page.ownSiteUrl, page.hasSyndication]),
      [
        ['https://own.example/posts/a', true],
        ['https://own.example/posts/b', false],
      ],
    );

    const recheckedAt = new Date('2026-01-03T00:00:00.000Z');
    await repo.recordCrawledPages([
      {
        ownSiteUrl: 'https://own.example/posts/b',
        hasSyndication: true,
        lastExaminedAt: recheckedAt,
      },
    ]);
    pages = await repo.listCrawledPages();
    assert.equal(pages.length, 2);
    assert.equal(pages[1]?.hasSyndication, true);
    assert.deepEqual(pages[1]?.lastExaminedAt, recheckedAt);
    assert.equal(
      (await repo.getCrawledPage('https://own.example/posts/b'))?.hasSyndication,
      true,
    );
    assert.equal(await repo.getCrawledPage('https://own.example/posts/missing'), undefined);

    if (repo instanceof SqliteRepository) await repo.close();
  }
});

test('discovery state and crawled page readings survive a SQLite reopen', async (t) => {
  const dataDirectory = join(storage(t), 'data');
  const first = new SqliteRepository({ dataDirectory, newId: countingIds('one') });
  const ranAt = new Date('2026-02-01T12:34:56.000Z');
  const page = {
    ownSiteUrl: 'https://own.example/posts/persisted',
    hasSyndication: false,
    lastExaminedAt: new Date('2026-02-01T12:30:00.000Z'),
  } as const;
  await first.recordDiscoveryRun(ranAt);
  await first.recordCrawledPages([page]);
  await first.close();

  const reopened = new SqliteRepository({ dataDirectory, newId: countingIds('two') });
  try {
    assert.deepEqual((await reopened.getDiscoveryState()).lastRunAt, ranAt);
    assert.deepEqual(await reopened.listCrawledPages(), [page]);
  } finally {
    await reopened.close();
  }
});

test('a batch of discovered readings retracts only the previous discovered claims of each own-site post', async () => {
  const repo = new InMemoryRepository({ newId: countingIds('batch') });
  await repo.upsertSyndicationMapping({
    siloCopyUrl: 'https://silo.example/copy/manual',
    ownSiteUrl: 'https://own.example/posts/one',
    manual: true,
  });
  await repo.syncDiscoveredSyndicationMappingsBatch([
    {
      ownSiteUrl: 'https://own.example/posts/one',
      siloCopyUrls: ['https://silo.example/copy/one', 'https://silo.example/copy/two'],
    },
    {
      ownSiteUrl: 'https://own.example/posts/two',
      siloCopyUrls: ['https://silo.example/copy/three'],
    },
  ]);

  let mappings = await repo.listSyndicationMappings();
  assert.equal(mappings.length, 4);
  assert.deepEqual(
    mappings
      .filter((mapping) => mapping.discovered)
      .map((mapping) => mapping.siloCopyUrl)
      .sort(),
    [
      'https://silo.example/copy/one',
      'https://silo.example/copy/three',
      'https://silo.example/copy/two',
    ],
  );
  assert.equal(
    mappings.find((mapping) => mapping.siloCopyUrl.endsWith('/manual'))?.manual,
    true,
  );

  await repo.syncDiscoveredSyndicationMappingsBatch([
    {
      ownSiteUrl: 'https://own.example/posts/one',
      siloCopyUrls: ['https://silo.example/copy/two'],
    },
    { ownSiteUrl: 'https://own.example/posts/two', siloCopyUrls: [] },
  ]);
  mappings = await repo.listSyndicationMappings();
  assert.equal(mappings.length, 4, 'existing records are not deleted');
  const active = await repo.listSyndicationMappings({ activeOnly: true });
  assert.deepEqual(
    active.map((mapping) => mapping.siloCopyUrl).sort(),
    ['https://silo.example/copy/manual', 'https://silo.example/copy/two'].sort(),
  );
});
