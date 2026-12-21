import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { countingIds } from '../fixtures/harness.ts';
import { FakeClock } from '../fixtures/test-doubles.ts';
import { SCHEMA_BASELINE_VERSION, SCHEMA_VERSION } from './schema.ts';
import { DEFAULT_DATABASE_FILE, SqliteRepository } from './sqlite.ts';

/**
 * Ticket 23: the schema version increments with a forward migration that adds
 * the persisted gone state. A populated version 16 database migrates in place
 * without touching its rows; no historical targetless page is changed.
 */

function directoryFor(t: TestContext): string {
  const parent = mkdtempSync(join(tmpdir(), 'luigi-schema-gone-'));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return parent;
}

interface RawColumn {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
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

function interactionColumns(file: string): RawColumn[] {
  return withRaw(file, (db) =>
    db.prepare('PRAGMA table_info(interactions)').all().map((row) => ({
      name: String(row['name']),
      type: String(row['type']),
      notnull: Number(row['notnull']),
    })),
  );
}

function rawRows(file: string, table: string): Record<string, unknown>[] {
  return withRaw(file, (db) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row })),
  );
}

test('a fresh database is created at the incremented schema version with the gone state column', async (t) => {
  assert.equal(SCHEMA_BASELINE_VERSION, 16);
  assert.equal(SCHEMA_VERSION, 18);
  const directory = directoryFor(t);
  const repo = new SqliteRepository({ dataDirectory: join(directory, 'fresh') });
  try {
    assert.equal(repo.schemaVersion, 18);
    assert.equal(marker(repo.databaseFile), 18);
    const column = interactionColumns(repo.databaseFile).find((entry) => entry.name === 'gone_at');
    assert.deepEqual(column, { name: 'gone_at', type: 'INTEGER', notnull: 0 });
  } finally {
    await repo.close();
  }
});

test('opening a populated version 16 database applies the forward migration, preserves every row and persists newly recorded gone state across reopen', async (t) => {
  const directory = directoryFor(t);
  const dataDirectory = join(directory, 'data');
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const first = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec'),
  });
  let waitingId: string;
  let liveInteractionId: string;
  let pageId: string;
  try {
    const account = await first.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'encrypted-credential',
    });
    const waiting = await first.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'waiting-1',
      type: 'like-of',
      authorIdentity: '@bob@fake.example',
      body: 'A targetless interaction recorded under version 16.',
      siloPermalink: 'https://fake.example/@bob/1',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [],
      contentHash: 'hash-waiting',
    });
    waitingId = waiting.id;
    const live = await first.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'live-1',
      type: 'in-reply-to',
      authorIdentity: '@bob@fake.example',
      body: 'An interaction with an existing live page.',
      siloPermalink: 'https://fake.example/@bob/2',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [{ url: 'https://own.example/post/1', role: 'reply-to' }],
      contentHash: 'hash-live',
    });
    liveInteractionId = live.id;
    const created = await first.createSourcePageWithTargets(
      { interactionId: live.id, opaqueId: 'opaque-1', state: 'live' },
      ['https://own.example/post/1'],
    );
    pageId = created.page.id;
  } finally {
    await first.close();
  }

  const file = join(dataDirectory, DEFAULT_DATABASE_FILE);
  // Turn the fresh current schema into the exact previous version: the
  // interactions table without gone_at, carrying legacy rows.
  withRaw(file, (db) => {
    assert.ok(
      (db.prepare('PRAGMA table_info(interactions)').all() as { name: unknown }[]).some(
        (column) => column.name === 'gone_at',
      ),
    );
    db.exec('ALTER TABLE interactions DROP COLUMN gone_at');
    db.exec('PRAGMA user_version = 16');
  });
  assert.equal(marker(file), 16);
  assert.equal(
    interactionColumns(file).some((column) => column.name === 'gone_at'),
    false,
  );
  const interactionsBefore = rawRows(file, 'interactions');
  const pagesBefore = rawRows(file, 'source_pages');
  const targetsBefore = rawRows(file, 'targets');

  const migrated = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('migrated'),
  });
  try {
    assert.equal(migrated.schemaVersion, 18);
    assert.equal(marker(file), 18);
    assert.ok(interactionColumns(file).some((column) => column.name === 'gone_at'));

    // The migration only adds the nullable state column: every old row keeps
    // its values, and neither interaction is retroactively marked gone.
    assert.deepEqual(
      rawRows(file, 'interactions').map(({ gone_at, ...rest }) => {
        assert.equal(gone_at, null, 'no historical interaction is backfilled as gone');
        return rest;
      }),
      interactionsBefore,
    );
    assert.deepEqual(rawRows(file, 'source_pages'), pagesBefore);
    assert.deepEqual(rawRows(file, 'targets'), targetsBefore);

    const waiting = await migrated.getInteraction(waitingId);
    assert.equal(waiting?.goneAt, undefined);
    assert.deepEqual(waiting?.links, []);
    const live = await migrated.getInteraction(liveInteractionId);
    assert.equal(live?.goneAt, undefined);
    assert.deepEqual(
      (await migrated.listTargets(pageId)).map((target) => [target.targetUrl, target.state]),
      [['https://own.example/post/1', 'unsent']],
    );
    assert.equal((await migrated.getSourcePage(pageId))?.opaqueId, 'opaque-1');

    // Recording the new lifecycle state writes through the migrated column.
    clock.advance(10_000);
    const goneAt = clock.now();
    assert.ok(waiting !== undefined);
    await migrated.updateInteraction({ ...waiting, goneAt });
    assert.equal((await migrated.getInteraction(waitingId))?.goneAt?.getTime(), goneAt.getTime());
    assert.equal((await migrated.getInteraction(liveInteractionId))?.goneAt, undefined);
    assert.equal(await migrated.findSourcePageByInteraction(waitingId), undefined);
  } finally {
    await migrated.close();
  }

  const reopened = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('reopened'),
  });
  try {
    assert.equal(reopened.schemaVersion, 18);
    const waiting = await reopened.getInteraction(waitingId);
    assert.equal(waiting?.goneAt?.getTime(), clock.now().getTime());
    assert.equal(await reopened.findSourcePageByInteraction(waitingId), undefined);
    assert.equal(
      (await reopened.getInteraction(liveInteractionId))?.goneAt,
      undefined,
      'the existing page interaction stays live and untouched',
    );
    assert.equal((await reopened.getSourcePage(pageId))?.state, 'live');
  } finally {
    await reopened.close();
  }
});
