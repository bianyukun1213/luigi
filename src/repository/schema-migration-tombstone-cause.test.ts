import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { countingIds } from '../fixtures/harness.ts';
import { FakeClock } from '../fixtures/test-doubles.ts';
import { SCHEMA_VERSION } from './schema.ts';
import { DEFAULT_DATABASE_FILE, SqliteRepository } from './sqlite.ts';

/**
 * Ticket 50: schema version 18 adds nullable `source_pages.tombstone_cause`.
 * A populated version 17 database migrates forward in place: live rows stay
 * NULL, existing tombstones are backfilled as `silo-deleted`, and the
 * migrated table has the same shape and consistency constraint as a fresh one.
 */

function tempDirectory(t: TestContext): string {
  const parent = mkdtempSync(join(tmpdir(), 'luigi-schema-tombstone-'));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return parent;
}

function withRaw<T>(file: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function marker(file: string): number {
  return withRaw(file, (db) => Number(db.prepare('PRAGMA user_version').get()?.['user_version']));
}

const V17_SOURCE_PAGES_SQL = `CREATE TABLE source_pages_v17 (
   id             TEXT PRIMARY KEY,
   interaction_id TEXT NOT NULL UNIQUE REFERENCES interactions(id) ON DELETE CASCADE,
   opaque_id      TEXT NOT NULL UNIQUE,
   state          TEXT NOT NULL CHECK (state IN ('live', 'tombstone')),
   created_at     INTEGER NOT NULL,
   updated_at     INTEGER NOT NULL
 ) STRICT`;

/** Turn one current database into a populated version 17 one, preserving every row. */
function downgradeToVersion17(file: string): void {
  withRaw(file, (db) => {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(V17_SOURCE_PAGES_SQL);
      db.exec(
        `INSERT INTO source_pages_v17
           (id, interaction_id, opaque_id, state, created_at, updated_at)
         SELECT id, interaction_id, opaque_id, state, created_at, updated_at
           FROM source_pages`,
      );
      db.exec('DROP TABLE source_pages');
      db.exec('ALTER TABLE source_pages_v17 RENAME TO source_pages');
      db.exec('PRAGMA user_version = 17');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
}

interface Shape {
  readonly columns: readonly Record<string, unknown>[];
  readonly foreignKeys: readonly Record<string, unknown>[];
  readonly indexes: readonly Record<string, unknown>[];
}

function sourcePageShape(file: string): Shape {
  return withRaw(file, (db) => ({
    columns: db
      .prepare('PRAGMA table_info(source_pages)')
      .all()
      .map((row) => ({ ...row })),
    foreignKeys: db
      .prepare('PRAGMA foreign_key_list(source_pages)')
      .all()
      .map((row) => ({ ...row })),
    indexes: db
      .prepare('PRAGMA index_list(source_pages)')
      .all()
      .map((row) => ({
        name: String(row['name']),
        unique: Number(row['unique']),
        origin: String(row['origin']),
        partial: Number(row['partial']),
      })),
  }));
}

function rawRows(file: string, table: string): Record<string, unknown>[] {
  return withRaw(file, (db) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row })),
  );
}

test('a fresh database is version 18 with the nullable tombstone_cause column and its consistency constraint', async (t) => {
  assert.equal(SCHEMA_VERSION, 18);
  const directory = tempDirectory(t);
  const repo = new SqliteRepository({ dataDirectory: join(directory, 'fresh') });
  try {
    assert.equal(repo.schemaVersion, 18);
    assert.equal(marker(repo.databaseFile), 18);
    const columns = sourcePageShape(repo.databaseFile).columns;
    assert.deepEqual(
      columns.find((column) => column['name'] === 'tombstone_cause'),
      { cid: 6, name: 'tombstone_cause', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    );
  } finally {
    await repo.close();
  }
});

test('migrating a populated version 17 database backfills tombstone rows as silo-deleted, leaves live rows null, keeps targets and matches the fresh shape', async (t) => {
  const directory = tempDirectory(t);
  const dataDirectory = join(directory, 'data');
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const first = new SqliteRepository({ dataDirectory, clock, newId: countingIds('rec') });
  let livePageId: string;
  let tombstonePageId: string;
  let liveInteractionId: string;
  let tombstoneInteractionId: string;
  let liveTargetId: string;
  let tombstoneTargetId: string;
  try {
    const account = await first.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'encrypted-credential',
    });
    const live = await first.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'live-1',
      type: 'in-reply-to',
      authorIdentity: '@bob@fake.example',
      body: 'A live interaction.',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [{ url: 'https://own.example/post/1', role: 'reply-to' }],
      contentHash: 'hash-live',
    });
    liveInteractionId = live.id;
    const tombstone = await first.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'tombstone-1',
      type: 'in-reply-to',
      authorIdentity: '@carol@fake.example',
      body: 'An interaction whose page was tombstoned under version 17.',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [{ url: 'https://own.example/post/2', role: 'reply-to' }],
      contentHash: 'hash-tombstone',
    });
    tombstoneInteractionId = tombstone.id;
    const livePage = await first.createSourcePageWithTargets(
      { interactionId: live.id, opaqueId: 'opaque-live', state: 'live' },
      ['https://own.example/post/1'],
    );
    livePageId = livePage.page.id;
    liveTargetId = livePage.targets[0]?.id ?? '';
    const tombstonePage = await first.createSourcePageWithTargets(
      { interactionId: tombstone.id, opaqueId: 'opaque-tombstone', state: 'live' },
      ['https://own.example/post/2'],
    );
    tombstonePageId = tombstonePage.page.id;
    tombstoneTargetId = tombstonePage.targets[0]?.id ?? '';
  } finally {
    await first.close();
  }

  const file = join(dataDirectory, DEFAULT_DATABASE_FILE);
  downgradeToVersion17(file);
  withRaw(file, (db) => {
    db.prepare("UPDATE source_pages SET state = 'tombstone' WHERE id = ?").run(tombstonePageId);
  });
  assert.equal(marker(file), 17);
  assert.equal(
    withRaw(file, (db) =>
      (db.prepare('PRAGMA table_info(source_pages)').all() as { name: unknown }[]).some(
        (column) => column.name === 'tombstone_cause',
      ),
    ),
    false,
  );
  const interactionsBefore = rawRows(file, 'interactions');
  const otherPagesBefore = rawRows(file, 'source_pages').map(
    ({ tombstone_cause: _ignored, ...rest }) => rest,
  );
  const targetsBefore = rawRows(file, 'targets');

  const migrated = new SqliteRepository({ dataDirectory, clock, newId: countingIds('migrated') });
  try {
    assert.equal(migrated.schemaVersion, 18);
    assert.equal(marker(file), 18);
    assert.deepEqual(rawRows(file, 'interactions'), interactionsBefore);
    assert.deepEqual(rawRows(file, 'targets'), targetsBefore, 'target rows survive the rebuild');

    const livePage = await migrated.getSourcePage(livePageId);
    assert.ok(livePage !== undefined);
    assert.equal(livePage.state, 'live');
    assert.equal(livePage.tombstoneCause, undefined);
    const tombstonePage = await migrated.getSourcePage(tombstonePageId);
    assert.ok(tombstonePage !== undefined);
    assert.equal(tombstonePage.state, 'tombstone');
    assert.equal(tombstonePage.tombstoneCause, 'silo-deleted');
    assert.equal((await migrated.getTarget(liveTargetId))?.sourcePageId, livePageId);
    assert.equal((await migrated.getTarget(tombstoneTargetId))?.sourcePageId, tombstonePageId);
    assert.equal(
      (await migrated.getInteraction(liveInteractionId))?.siloItemId,
      'live-1',
    );
    assert.equal(
      (await migrated.getInteraction(tombstoneInteractionId))?.siloItemId,
      'tombstone-1',
    );
    assert.deepEqual(
      rawRows(file, 'source_pages').map(({ tombstone_cause: _ignored, ...rest }) => rest),
      otherPagesBefore,
      'the migration changes no existing page field',
    );

    // The migrated column is writable and reads back through the interface.
    clock.advance(1000);
    await migrated.updateSourcePage({ ...livePage, state: 'tombstone', tombstoneCause: 'operator' });
    assert.equal((await migrated.getSourcePage(livePageId))?.tombstoneCause, 'operator');
    assert.equal((await migrated.getSourcePage(tombstonePageId))?.tombstoneCause, 'silo-deleted');
  } finally {
    await migrated.close();
  }

  const freshDirectory = join(directory, 'fresh');
  const fresh = new SqliteRepository({
    dataDirectory: freshDirectory,
    clock,
    newId: countingIds('fresh'),
  });
  let freshFile: string;
  let freshLiveId: string;
  let freshTombstoneId: string;
  try {
    freshFile = fresh.databaseFile;
    const account = await fresh.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'encrypted-credential',
    });
    const create = async (siloItemId: string, opaqueId: string): Promise<string> => {
      const interaction = await fresh.createInteraction({
        siloAccountId: account.id,
        siloItemId,
        type: 'in-reply-to',
        authorIdentity: '@bob@fake.example',
        body: 'Body.',
        publishedAt: new Date('2026-01-01T00:00:00.000Z'),
        links: [{ url: 'https://own.example/post/1', role: 'reply-to' }],
        contentHash: `hash-${siloItemId}`,
      });
      return (
        await fresh.createSourcePageWithTargets(
          { interactionId: interaction.id, opaqueId, state: 'live' },
          ['https://own.example/post/1'],
        )
      ).page.id;
    };
    freshLiveId = await create('fresh-live', 'fresh-opaque-live');
    freshTombstoneId = await create('fresh-tombstone', 'fresh-opaque-tombstone');
  } finally {
    await fresh.close();
  }

  assert.deepEqual(sourcePageShape(file), sourcePageShape(freshFile), 'migrated and fresh shapes match');

  for (const [label, candidate, liveId, tombstoneId] of [
    ['migrated', file, livePageId, tombstonePageId],
    ['fresh', freshFile, freshLiveId, freshTombstoneId],
  ] as const) {
    withRaw(candidate, (db) => {
      const update = db.prepare(
        'UPDATE source_pages SET state = ?, tombstone_cause = ? WHERE id = ?',
      );
      assert.throws(
        () => update.run('tombstone', null, liveId),
        /CHECK constraint failed/,
        `${label}: a tombstone without a cause is refused`,
      );
      assert.throws(
        () => update.run('live', 'operator', liveId),
        /CHECK constraint failed/,
        `${label}: a live page carrying a cause is refused`,
      );
      assert.throws(
        () => update.run('tombstone', 'somebody-else', liveId),
        /CHECK constraint failed/,
        `${label}: a cause outside the closed vocabulary is refused`,
      );
      update.run('tombstone', 'operator', liveId);
      assert.equal(
        db.prepare('SELECT tombstone_cause FROM source_pages WHERE id = ?').get(liveId)?.[
          'tombstone_cause'
        ],
        'operator',
      );
      update.run('tombstone', 'silo-deleted', tombstoneId);
    });
  }
});
