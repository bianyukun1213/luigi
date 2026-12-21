import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

import { RETIRED_CLASSIFICATION } from '../core/retired-vocabulary.ts';
import { countingIds } from '../fixtures/harness.ts';
import { FakeClock } from '../fixtures/test-doubles.ts';
import { SCHEMA_BASELINE_VERSION, SCHEMA_VERSION } from './schema.ts';
import { DEFAULT_DATABASE_FILE, SqliteRepository } from './sqlite.ts';

/**
 * Ticket 13 set the version 16 baseline; ticket 23 added the gone interaction
 * state and ticket 50 added the tombstone cause. A fresh database is created
 * at 18, a current database reopens unchanged, and
 * a pre-baseline or future marker is refused without modifying the file.
 */

function tempDataDirectory(t: TestContext): { parent: string; dataDirectory: string } {
  const parent = mkdtempSync(join(tmpdir(), 'luigi-schema-baseline-'));
  const dataDirectory = join(parent, 'data');
  t.after(() =>
    rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  );
  return { parent, dataDirectory };
}

function withRawDatabase<T>(file: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function schemaObjects(file: string): { type: string; name: string; sql: string }[] {
  return withRawDatabase(file, (db) =>
    db
      .prepare(
        `SELECT type, name, sql FROM sqlite_master
          WHERE name NOT LIKE 'sqlite_%'
          ORDER BY type, name`,
      )
      .all()
      .map((row) => ({
        type: String(row['type']),
        name: String(row['name']),
        sql: String(row['sql']),
      })),
  );
}

function tableNames(file: string): string[] {
  return schemaObjects(file)
    .filter((object) => object.type === 'table')
    .map((object) => object.name);
}

function indexNames(file: string): string[] {
  return schemaObjects(file)
    .filter((object) => object.type === 'index')
    .map((object) => object.name);
}

function schemaMarker(file: string): number {
  return withRawDatabase(file, (db) => {
    const held = db.prepare('PRAGMA user_version').get()?.['user_version'];
    if (typeof held !== 'number') throw new Error(`no schema marker in ${file}`);
    return held;
  });
}

function setSchemaVersion(file: string, version: number): void {
  withRawDatabase(file, (db) => {
    db.exec(`PRAGMA user_version = ${version}`);
  });
}

interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly pk: number;
}

function columns(file: string, table: string): ColumnInfo[] {
  return withRawDatabase(file, (db) =>
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => ({
        name: String(row['name']),
        type: String(row['type']),
        notnull: Number(row['notnull']),
        pk: Number(row['pk']),
      })),
  );
}

interface IndexInfo {
  readonly name: string;
  readonly unique: boolean;
  readonly columns: readonly string[];
}

function indexesOf(file: string, table: string): IndexInfo[] {
  return withRawDatabase(file, (db) => {
    const listed = db
      .prepare(`PRAGMA index_list(${table})`)
      .all()
      .filter((row) => !String(row['name']).startsWith('sqlite_'));
    return listed
      .map((row) => ({
        name: String(row['name']),
        unique: Number(row['unique']) === 1,
        columns: db
          .prepare(`PRAGMA index_info(${row['name']})`)
          .all()
          .map((column) => String(column['name'])),
      }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  });
}

interface ForeignKeyInfo {
  readonly table: string;
  readonly from: string;
  readonly to: string;
  readonly on_delete: string;
}

function foreignKeys(file: string, table: string): ForeignKeyInfo[] {
  return withRawDatabase(file, (db) =>
    db
      .prepare(`PRAGMA foreign_key_list(${table})`)
      .all()
      .map((row) => ({
        table: String(row['table']),
        from: String(row['from']),
        to: String(row['to']),
        on_delete: String(row['on_delete']),
      })),
  );
}

function rawTableRows(file: string, tables: readonly string[]): Record<string, unknown[]> {
  return withRawDatabase(file, (db) => {
    const snapshot: Record<string, unknown[]> = {};
    for (const table of tables) {
      snapshot[table] = db
        .prepare(`SELECT * FROM ${table} ORDER BY rowid`)
        .all()
        .map((row) => ({ ...row }));
    }
    return snapshot;
  });
}

function insertRow(
  db: DatabaseSync,
  table: string,
  row: Readonly<Record<string, SQLInputValue>>,
): void {
  const names = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
  ).run(...names.map((name) => row[name] as SQLInputValue));
}

test('a fresh database is version 18 with the gone state and tombstone cause columns and has the final silo_posts, interactions and syndication_mappings shapes', async (t) => {
  assert.equal(SCHEMA_BASELINE_VERSION, 16);
  assert.equal(SCHEMA_VERSION, 18);

  const { dataDirectory } = tempDataDirectory(t);
  const repo = new SqliteRepository({ dataDirectory, newId: countingIds('rec') });
  try {
    const file = repo.databaseFile;
    assert.equal(repo.schemaVersion, 18);
    assert.equal(schemaMarker(file), 18);

    assert.deepEqual(tableNames(file), [
      'account_blocklist',
      'authors',
      'avatar_jobs',
      'crawled_pages',
      'discovery_state',
      'extension_registration_ledger',
      'interactions',
      'silo_accounts',
      'silo_posts',
      'source_pages',
      'syndication_mappings',
      'targets',
    ]);
    assert.deepEqual(indexNames(file), [
      'authors_extension_native_id',
      'authors_next_refresh',
      'avatar_jobs_due',
      'interactions_account',
      'interactions_author',
      'interactions_silo_item',
      'silo_accounts_identity',
      'silo_posts_account',
      'silo_posts_silo_item',
      'syndication_mappings_own_site',
      'syndication_mappings_pair',
      'targets_due',
      'targets_pair',
    ]);

    // The new silo-post table has exactly the decided columns and types.
    assert.deepEqual(columns(file, 'silo_posts'), [
      { name: 'id', type: 'TEXT', notnull: 1, pk: 1 },
      { name: 'silo_account_id', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'silo_item_id', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'author_identity', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'author_display_name', type: 'TEXT', notnull: 0, pk: 0 },
      { name: 'author_handle', type: 'TEXT', notnull: 0, pk: 0 },
      { name: 'author_profile_url', type: 'TEXT', notnull: 0, pk: 0 },
      { name: 'body', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'silo_permalink', type: 'TEXT', notnull: 0, pk: 0 },
      { name: 'published_at', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'links_json', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'content_hash', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'updated_at', type: 'INTEGER', notnull: 1, pk: 0 },
    ]);
    assert.match(
      schemaObjects(file).find((object) => object.name === 'silo_posts')?.sql ?? '',
      /\)\s*STRICT\s*$/i,
    );
    const siloPostColumnNames = columns(file, 'silo_posts').map((column) => column.name);
    for (const forbidden of ['kind', 'author_id', 'author_avatar_url', 'avatar_version']) {
      assert.equal(
        siloPostColumnNames.includes(forbidden),
        false,
        `silo_posts has no ${forbidden} column`,
      );
    }
    assert.deepEqual(foreignKeys(file, 'silo_posts'), [
      { table: 'silo_accounts', from: 'silo_account_id', to: 'id', on_delete: 'CASCADE' },
    ]);
    for (const table of tableNames(file)) {
      assert.equal(
        foreignKeys(file, table).some((key) => key.table === 'silo_posts'),
        false,
        `${table} has no source-page-like relationship to silo_posts`,
      );
    }
    assert.equal(
      foreignKeys(file, 'source_pages').some((key) => key.table === 'silo_posts'),
      false,
      'source pages still belong to interactions only',
    );
    assert.deepEqual(indexesOf(file, 'silo_posts'), [
      { name: 'silo_posts_account', unique: false, columns: ['silo_account_id'] },
      { name: 'silo_posts_silo_item', unique: true, columns: ['silo_account_id', 'silo_item_id'] },
    ]);

    // interactions uses the final column names and its CHECK lists six types only.
    const interactionColumns = columns(file, 'interactions');
    const interactionColumnNames = interactionColumns.map((column) => column.name);
    assert.equal(interactionColumnNames.includes('type'), true);
    assert.equal(interactionColumnNames.includes('silo_permalink'), true);
    assert.equal(interactionColumnNames.includes('kind'), false);
    assert.equal(interactionColumnNames.includes('silo_url'), false);
    assert.deepEqual(
      interactionColumns.find((column) => column.name === 'gone_at'),
      { name: 'gone_at', type: 'INTEGER', notnull: 0, pk: 0 },
      'the gone lifecycle state is a nullable instant on the interaction',
    );
    assert.deepEqual(
      interactionColumns.filter((column) =>
        ['type', 'silo_permalink', 'author_id', 'avatar_version'].includes(column.name),
      ),
      [
        { name: 'type', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'author_id', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'avatar_version', type: 'INTEGER', notnull: 1, pk: 0 },
        { name: 'silo_permalink', type: 'TEXT', notnull: 0, pk: 0 },
      ],
    );
    assert.deepEqual(indexesOf(file, 'interactions'), [
      { name: 'interactions_account', unique: false, columns: ['silo_account_id'] },
      { name: 'interactions_author', unique: false, columns: ['author_id'] },
      { name: 'interactions_silo_item', unique: true, columns: ['silo_account_id', 'silo_item_id'] },
    ]);

    assert.deepEqual(columns(file, 'source_pages'), [
      { name: 'id', type: 'TEXT', notnull: 1, pk: 1 },
      { name: 'interaction_id', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'opaque_id', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'state', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'updated_at', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'tombstone_cause', type: 'TEXT', notnull: 0, pk: 0 },
    ]);
    assert.match(
      schemaObjects(file).find((object) => object.name === 'source_pages')?.sql ?? '',
      /tombstone_cause\s+IS\s+NOT\s+NULL/i,
      'the fresh schema carries the live/tombstone cause consistency constraint',
    );

    // syndication_mappings keeps its pair uniqueness on the silo copy column.
    const mappingColumns = columns(file, 'syndication_mappings').map((column) => column.name);
    assert.equal(mappingColumns.includes('silo_copy_url'), true);
    assert.equal(mappingColumns.includes('silo_url'), false);
    assert.deepEqual(indexesOf(file, 'syndication_mappings'), [
      { name: 'syndication_mappings_own_site', unique: false, columns: ['own_site_url'] },
      {
        name: 'syndication_mappings_pair',
        unique: true,
        columns: ['silo_copy_url', 'own_site_url'],
      },
    ]);

    // The other tables and indexes keep their shape, including the ledger.
    assert.deepEqual(columns(file, 'extension_registration_ledger').map((column) => column.name), [
      'extension_id',
      'identity_account',
      'registration_key',
      'created_at',
    ]);
    assert.deepEqual(columns(file, 'silo_accounts').map((column) => column.name), [
      'id',
      'extension_id',
      'identity_account',
      'identity_json',
      'credential',
      'cursor',
      'last_polled_at',
      'next_poll_at',
      'poll_interval_ms',
      'disabled_at',
      'created_at',
      'credential_error',
      'disabled_reason',
      'loss_windows_json',
      'refresh_retry_after_at',
    ]);

    // The interactions CHECK refuses both the retired literal and a silo post.
    const account = await repo.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'a-credential',
    });
    await repo.close();
    withRawDatabase(file, (db) => {
      const insertInteraction = db.prepare(
        `INSERT INTO interactions
           (id, silo_account_id, silo_item_id, type, author_identity, body,
            published_at, links_json, content_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const rejected of [RETIRED_CLASSIFICATION, 'silo-post', 'not-a-type']) {
        assert.throws(
          () =>
            insertInteraction.run(
              `bad-${rejected}`,
              account.id,
              `item-${rejected}`,
              rejected,
              '@bob@fake.example',
              'Body.',
              1,
              '[]',
              'hash',
              1,
              1,
            ),
          /CHECK constraint failed/,
          `interactions.type refuses ${rejected}`,
        );
      }
      insertInteraction.run(
        'good-interaction',
        account.id,
        'item-good',
        'like-of',
        '@bob@fake.example',
        'Body.',
        1,
        '[]',
        'hash',
        1,
        1,
      );
      assert.throws(
        () =>
          db
            .prepare("UPDATE interactions SET type = 'silo-post' WHERE id = 'good-interaction'")
            .run(),
        /CHECK constraint failed/,
      );
    });
  } finally {
    await repo.close();
  }
});

/**
 * The version 15 fresh schema frozen for the refusal test. It has the old
 * `interactions.kind` and `silo_url` columns and the mapping's `silo_url`.
 */
const V15_SCHEMA_SQL = `
CREATE TABLE silo_accounts (
   id                 TEXT PRIMARY KEY,
   extension_id       TEXT NOT NULL,
   identity_account   TEXT NOT NULL,
   identity_json      TEXT NOT NULL,
   credential         TEXT NOT NULL,
   cursor             TEXT,
   last_polled_at     INTEGER,
   next_poll_at       INTEGER,
   poll_interval_ms   INTEGER,
   disabled_at        INTEGER,
   created_at         INTEGER NOT NULL,
   credential_error   TEXT,
   disabled_reason    TEXT,
   loss_windows_json  TEXT,
   refresh_retry_after_at INTEGER
 ) STRICT;
CREATE UNIQUE INDEX silo_accounts_identity
   ON silo_accounts (extension_id, identity_account);
CREATE TABLE authors (
   id                TEXT PRIMARY KEY,
   extension_id      TEXT NOT NULL,
   author_native_id  TEXT NOT NULL,
   author_identity   TEXT NOT NULL,
   display_name      TEXT,
   handle            TEXT,
   profile_url       TEXT,
   avatar_url        TEXT,
   avatar_version    INTEGER NOT NULL DEFAULT 0,
   last_refresh_attempt_at INTEGER,
   last_refresh_success_at INTEGER,
   next_refresh_at   INTEGER,
   refresh_failures  INTEGER NOT NULL DEFAULT 0,
   last_refresh_error TEXT,
   unavailable_at    INTEGER,
   created_at        INTEGER NOT NULL,
   updated_at        INTEGER NOT NULL
 ) STRICT;
CREATE UNIQUE INDEX authors_extension_native_id
   ON authors (extension_id, author_native_id);
CREATE INDEX authors_next_refresh ON authors (next_refresh_at);
CREATE TABLE interactions (
   id                  TEXT PRIMARY KEY,
   silo_account_id     TEXT NOT NULL REFERENCES silo_accounts(id) ON DELETE CASCADE,
   silo_item_id        TEXT NOT NULL,
   kind                TEXT NOT NULL CHECK (kind IN (
                         'in-reply-to', 'like-of', 'repost-of',
                         'bookmark-of', 'mention-of', 'rsvp',
                         '${RETIRED_CLASSIFICATION}'
                       )),
   author_identity     TEXT NOT NULL,
   author_id           TEXT REFERENCES authors(id),
   author_display_name TEXT,
   author_handle       TEXT,
   author_profile_url  TEXT,
   author_avatar_url   TEXT,
   avatar_version      INTEGER NOT NULL DEFAULT 0,
   body                TEXT NOT NULL,
   silo_url            TEXT,
   published_at        INTEGER NOT NULL,
   links_json          TEXT NOT NULL,
   content_hash        TEXT NOT NULL,
   created_at          INTEGER NOT NULL,
   updated_at          INTEGER NOT NULL
 ) STRICT;
CREATE UNIQUE INDEX interactions_silo_item
   ON interactions (silo_account_id, silo_item_id);
CREATE INDEX interactions_account ON interactions (silo_account_id);
CREATE INDEX interactions_author ON interactions (author_id);
CREATE TABLE source_pages (
   id             TEXT PRIMARY KEY,
   interaction_id TEXT NOT NULL UNIQUE REFERENCES interactions(id) ON DELETE CASCADE,
   opaque_id      TEXT NOT NULL UNIQUE,
   state          TEXT NOT NULL CHECK (state IN ('live', 'tombstone')),
   created_at     INTEGER NOT NULL,
   updated_at     INTEGER NOT NULL
 ) STRICT;
CREATE TABLE targets (
   id              TEXT PRIMARY KEY,
   source_page_id  TEXT NOT NULL REFERENCES source_pages(id) ON DELETE CASCADE,
   target_url      TEXT NOT NULL,
   state           TEXT NOT NULL CHECK (state IN (
                     'unsent', 'sent', 'skipped', 'failed', 'error'
                   )),
   attempts        INTEGER NOT NULL,
   last_attempt_at INTEGER,
   endpoint        TEXT,
   status_code     INTEGER,
   status_url      TEXT,
   last_reason     TEXT,
   last_error      TEXT,
   next_attempt_at INTEGER,
   created_at      INTEGER NOT NULL,
   updated_at      INTEGER NOT NULL
 ) STRICT;
CREATE UNIQUE INDEX targets_pair ON targets (source_page_id, target_url);
CREATE INDEX targets_due ON targets (state, next_attempt_at);
CREATE TABLE syndication_mappings (
   id           TEXT PRIMARY KEY,
   silo_url     TEXT NOT NULL,
   own_site_url TEXT NOT NULL,
   manual       INTEGER NOT NULL CHECK (manual IN (0, 1)),
   discovered   INTEGER NOT NULL CHECK (discovered IN (0, 1)),
   created_at   INTEGER NOT NULL,
   updated_at   INTEGER NOT NULL
 ) STRICT;
CREATE UNIQUE INDEX syndication_mappings_pair
   ON syndication_mappings (silo_url, own_site_url);
CREATE INDEX syndication_mappings_own_site
   ON syndication_mappings (own_site_url);
CREATE TABLE crawled_pages (
   own_site_url     TEXT PRIMARY KEY,
   has_syndication  INTEGER NOT NULL CHECK (has_syndication IN (0, 1)),
   feed_version     TEXT,
   last_examined_at INTEGER NOT NULL
 ) STRICT;
CREATE TABLE discovery_state (
   id          INTEGER PRIMARY KEY CHECK (id = 1),
   last_run_at INTEGER NOT NULL
 ) STRICT;
CREATE TABLE avatar_jobs (
   id               TEXT PRIMARY KEY,
   author_id        TEXT NOT NULL UNIQUE REFERENCES authors(id) ON DELETE CASCADE,
   mode             TEXT NOT NULL CHECK (mode IN ('download', 'upload')),
   descriptor       TEXT,
   bytes_blob       BLOB,
   media_type       TEXT,
   content_hash     TEXT,
   snapshot_version INTEGER NOT NULL,
   attempts         INTEGER NOT NULL,
   last_error       TEXT,
   next_attempt_at  INTEGER NOT NULL,
   created_at       INTEGER NOT NULL,
   updated_at       INTEGER NOT NULL
 ) STRICT;
CREATE INDEX avatar_jobs_due ON avatar_jobs (next_attempt_at);
CREATE TABLE account_blocklist (
   extension_id    TEXT NOT NULL,
   channel_key     TEXT NOT NULL,
   author_identity TEXT NOT NULL,
   created_at      INTEGER NOT NULL,
   PRIMARY KEY (extension_id, channel_key, author_identity)
 ) STRICT;
CREATE TABLE extension_registration_ledger (
   extension_id     TEXT NOT NULL,
   identity_account TEXT NOT NULL,
   registration_key TEXT NOT NULL CHECK (registration_key <> '' AND registration_key <> 'default'),
   created_at       INTEGER NOT NULL,
   PRIMARY KEY (extension_id, identity_account, registration_key)
 ) STRICT;
`;

const V15_TABLES = [
  'account_blocklist',
  'authors',
  'avatar_jobs',
  'crawled_pages',
  'discovery_state',
  'extension_registration_ledger',
  'interactions',
  'silo_accounts',
  'source_pages',
  'syndication_mappings',
  'targets',
] as const;

function writePopulatedV15Database(dataDirectory: string): void {
  mkdirSync(dataDirectory, { recursive: true });
  const db = new DatabaseSync(join(dataDirectory, DEFAULT_DATABASE_FILE));
  try {
    db.exec(V15_SCHEMA_SQL);
    insertRow(db, 'silo_accounts', {
      id: 'acct-legacy',
      extension_id: 'fake',
      identity_account: '@alice@fake.example',
      identity_json: '{"accountId":"@alice@fake.example","displayName":"Alice"}',
      credential: 'encrypted-credential',
      cursor: 'legacy-cursor',
      created_at: 1_700_000_000_000,
    });
    insertRow(db, 'interactions', {
      id: 'int-legacy',
      silo_account_id: 'acct-legacy',
      silo_item_id: 'item-legacy',
      kind: 'in-reply-to',
      author_identity: '@alice@fake.example',
      body: 'A legacy comment.',
      silo_url: 'https://fake.example/@alice/1',
      published_at: 1_700_000_000_000,
      links_json: '[]',
      content_hash: 'legacy-hash',
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000,
    });
    insertRow(db, 'interactions', {
      id: 'int-legacy-silo-post',
      silo_account_id: 'acct-legacy',
      silo_item_id: 'item-legacy-silo-post',
      kind: RETIRED_CLASSIFICATION,
      author_identity: '@alice@fake.example',
      body: 'A legacy silo-post row.',
      silo_url: 'https://fake.example/@alice/2',
      published_at: 1_700_000_000_000,
      links_json: '[]',
      content_hash: 'legacy-silo-post-hash',
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000,
    });
    insertRow(db, 'syndication_mappings', {
      id: 'map-legacy',
      silo_url: 'https://fake.example/@alice/1',
      own_site_url: 'https://own.example/post/1',
      manual: 1,
      discovered: 0,
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000,
    });
    insertRow(db, 'extension_registration_ledger', {
      extension_id: 'fake',
      identity_account: 'fake:1',
      registration_key: 'zh',
      created_at: 1_700_000_000_000,
    });
    db.exec('PRAGMA user_version = 15');
  } finally {
    db.close();
  }
}

test('a version 15 database is refused unchanged with the delete-the-data-directory instruction', (t) => {
  const { dataDirectory } = tempDataDirectory(t);
  writePopulatedV15Database(dataDirectory);
  const file = join(dataDirectory, DEFAULT_DATABASE_FILE);
  const rowsBefore = rawTableRows(file, V15_TABLES);
  const objectsBefore = schemaObjects(file);
  assert.equal(schemaMarker(file), 15, 'the fixture really is a version 15 database');

  assert.throws(
    () => new SqliteRepository({ dataDirectory }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(dataDirectory) &&
      error.message.includes('found schema version 15') &&
      error.message.includes('this build uses 18') &&
      error.message.includes('Delete the data directory and connect silo accounts again.'),
  );

  assert.equal(schemaMarker(file), 15, 'the refused marker is untouched');
  assert.deepEqual(schemaObjects(file), objectsBefore, 'the refused schema is untouched');
  assert.deepEqual(rawTableRows(file, V15_TABLES), rowsBefore, 'every row is untouched');
  assert.equal(tableNames(file).includes('silo_posts'), false, 'no silo_posts table was added');
});

test('a database newer than version 18 is refused unchanged with the delete-the-data-directory instruction', async (t) => {
  const { dataDirectory } = tempDataDirectory(t);
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec'),
  });
  const account = await repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
    credential: 'encrypted-credential',
  });
  await repo.createSiloPost({
    siloAccountId: account.id,
    siloItemId: 'post-1',
    authorIdentity: '@alice@fake.example',
    body: 'A silo post.',
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    links: [],
    contentHash: 'hash-1',
  });
  await repo.addRegistrationLedgerEntry({
    extensionId: 'fake',
    identityAccount: 'fake:1',
    registrationKey: 'zh',
  });
  await repo.close();

  const file = join(dataDirectory, DEFAULT_DATABASE_FILE);
  const future = SCHEMA_VERSION + 1;
  setSchemaVersion(file, future);
  const tables = tableNames(file);
  const rowsBefore = rawTableRows(file, tables);
  const objectsBefore = schemaObjects(file);

  assert.throws(
    () => new SqliteRepository({ dataDirectory }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(dataDirectory) &&
      error.message.includes(`found schema version ${future}`) &&
      error.message.includes('this build uses 18') &&
      error.message.includes('Delete the data directory and connect silo accounts again.'),
  );

  assert.equal(schemaMarker(file), future, 'the future marker is untouched');
  assert.deepEqual(schemaObjects(file), objectsBefore, 'the future schema is untouched');
  assert.deepEqual(rawTableRows(file, tables), rowsBefore, 'the future rows are untouched');
});

test('reopening a current version 18 database is idempotent and keeps every record', async (t) => {
  const { dataDirectory } = tempDataDirectory(t);
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const first = new SqliteRepository({ dataDirectory, clock, newId: countingIds('rec') });
  let accountId: string;
  let siloPostId: string;
  let interactionId: string;
  try {
    const account = await first.createSiloAccount({
      extensionId: 'fake',
      identity: { accountId: '@alice@fake.example', displayName: 'Alice' },
      credential: 'encrypted-credential',
    });
    accountId = account.id;
    const siloPost = await first.createSiloPost({
      siloAccountId: account.id,
      siloItemId: 'post-1',
      authorIdentity: '@alice@fake.example',
      authorDisplayName: 'Alice',
      body: 'A silo post.',
      siloPermalink: 'https://fake.example/@alice/1',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [{ url: 'https://own.example/post/1', role: 'in-body' }],
      contentHash: 'hash-silo',
    });
    siloPostId = siloPost.id;
    const interaction = await first.createInteraction({
      siloAccountId: account.id,
      siloItemId: 'like-1',
      type: 'like-of',
      authorIdentity: '@bob@fake.example',
      body: 'A like.',
      siloPermalink: 'https://fake.example/@bob/1',
      publishedAt: new Date('2026-01-01T00:00:00.000Z'),
      links: [{ url: 'https://own.example/post/1', role: 'in-body' }],
      contentHash: 'hash-like',
    });
    interactionId = interaction.id;
    await first.syncDiscoveredSyndicationMappings('https://own.example/post/1', [
      'https://fake.example/@alice/1',
    ]);
    await first.addRegistrationLedgerEntry({
      extensionId: 'fake',
      identityAccount: 'fake:1',
      registrationKey: 'zh',
    });
  } finally {
    await first.close();
  }

  const file = join(dataDirectory, DEFAULT_DATABASE_FILE);
  const tables = tableNames(file);
  const rowsBefore = rawTableRows(file, tables);
  const objectsBefore = schemaObjects(file);
  assert.equal(schemaMarker(file), 18);

  const reopened = new SqliteRepository({ dataDirectory, clock, newId: countingIds('again') });
  try {
    assert.equal(reopened.schemaVersion, 18);
    assert.equal(schemaMarker(file), 18);
    assert.deepEqual(schemaObjects(file), objectsBefore, 'reopening changes no schema object');
    assert.deepEqual(rawTableRows(file, tables), rowsBefore, 'reopening changes no row');

    const siloPost = await reopened.getSiloPost(siloPostId);
    assert.equal(siloPost?.body, 'A silo post.');
    assert.equal(siloPost?.siloPermalink, 'https://fake.example/@alice/1');
    const interaction = await reopened.getInteraction(interactionId);
    assert.equal(interaction?.siloPermalink, 'https://fake.example/@bob/1');
    assert.equal(interaction?.type, 'like-of');
    assert.equal((await reopened.listInteractions(accountId)).length, 1);
    assert.equal((await reopened.listSiloPosts(accountId)).length, 1);
    const mappings = await reopened.listSyndicationMappings();
    assert.equal(mappings.length, 1);
    assert.equal(mappings[0]?.siloCopyUrl, 'https://fake.example/@alice/1');
    assert.equal(mappings[0]?.discovered, true);
    assert.equal((await reopened.listRegistrationLedgerEntries())[0]?.registrationKey, 'zh');

    // The reopened database is still writable.
    clock.advance(1_000);
    assert.ok(siloPost !== undefined);
    await reopened.updateSiloPost({ ...siloPost, body: 'Still writable.', contentHash: 'hash-2' });
    assert.equal((await reopened.getSiloPost(siloPostId))?.body, 'Still writable.');
  } finally {
    await reopened.close();
  }
});
