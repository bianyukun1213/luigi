import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

import { SCHEMA_VERSION } from './schema.ts';
import { DEFAULT_DATABASE_FILE, SqliteRepository } from './sqlite.ts';

/**
 * Real upgrades from the version 14 baseline. The v14 schema and its rows are
 * built here with frozen DDL and literal values, independent of the current
 * fresh-schema statements, so only an actual forward migration can make the
 * repository read them back. Every pre-existing table's raw rows and objects
 * are compared before and after opening the new build.
 */

const T0 = 1_700_000_000_000;
const T1 = 1_700_000_100_000;
const T2 = 1_700_000_200_000;

const V14_TABLES = [
  'account_blocklist',
  'authors',
  'avatar_jobs',
  'crawled_pages',
  'discovery_state',
  'interactions',
  'silo_accounts',
  'source_pages',
  'syndication_mappings',
  'targets',
] as const;

/**
 * The version 14 fresh schema frozen for this upgrade test. It intentionally
 * does not contain `extension_registration_ledger`; the migration creates it.
 */
const V14_SCHEMA_SQL = `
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
                         'bookmark-of', 'mention-of', 'rsvp', 'own-post'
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
`;

function tempDataDirectory(t: TestContext): { parent: string; dataDirectory: string } {
  const parent = mkdtempSync(join(tmpdir(), 'luigi-schema-migration-'));
  const dataDirectory = join(parent, 'data');
  t.after(() =>
    rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  );
  return { parent, dataDirectory };
}

function insertRow(
  db: DatabaseSync,
  table: string,
  row: Readonly<Record<string, SQLInputValue>>,
): void {
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns
      .map(() => '?')
      .join(', ')})`,
  ).run(...columns.map((column) => row[column] as SQLInputValue));
}

function writePopulatedV14Database(dataDirectory: string): void {
  mkdirSync(dataDirectory, { recursive: true });
  const db = new DatabaseSync(join(dataDirectory, DEFAULT_DATABASE_FILE));
  try {
    db.exec(V14_SCHEMA_SQL);
    insertRow(db, 'silo_accounts', {
      id: 'acct-botapp',
      extension_id: 'botapp',
      identity_account: 'botapp:900',
      identity_json: '{"accountId":"botapp:900","displayName":"Luigi Bot"}',
      credential: 'encrypted-botapp-credential',
      cursor: '{"lastUpdateId":42}',
      last_polled_at: T1,
      next_poll_at: T2,
      poll_interval_ms: 3000,
      disabled_at: null,
      created_at: T0,
      credential_error: null,
      disabled_reason: null,
      loss_windows_json: null,
      refresh_retry_after_at: T2,
    });
    insertRow(db, 'silo_accounts', {
      id: 'acct-microblog',
      extension_id: 'microblog',
      identity_account: 'microblog:alice',
      identity_json: '{"accountId":"microblog:alice","displayName":"Alice"}',
      credential: 'encrypted-microblog-credential',
      cursor: null,
      last_polled_at: null,
      next_poll_at: null,
      poll_interval_ms: null,
      disabled_at: T2,
      created_at: T0,
      credential_error: 'credential cannot be decrypted',
      disabled_reason: 'auth failed',
      loss_windows_json: null,
      refresh_retry_after_at: null,
    });

    insertRow(db, 'authors', {
      id: 'author-1',
      extension_id: 'botapp',
      author_native_id: '501',
      author_identity: 'botapp:501',
      display_name: 'Bob',
      handle: '@bob',
      profile_url: 'https://t.me/bob',
      avatar_url: 'https://cdn.example/bob.png',
      avatar_version: 3,
      last_refresh_attempt_at: T1,
      last_refresh_success_at: T1,
      next_refresh_at: T2,
      refresh_failures: 1,
      last_refresh_error: 'timeout',
      unavailable_at: null,
      created_at: T0,
      updated_at: T1,
    });
    insertRow(db, 'authors', {
      id: 'author-2',
      extension_id: 'botapp',
      author_native_id: '502',
      author_identity: 'botapp:502',
      display_name: null,
      handle: null,
      profile_url: null,
      avatar_url: null,
      avatar_version: 0,
      last_refresh_attempt_at: null,
      last_refresh_success_at: null,
      next_refresh_at: null,
      refresh_failures: 0,
      last_refresh_error: null,
      unavailable_at: null,
      created_at: T0,
      updated_at: T0,
    });

    insertRow(db, 'interactions', {
      id: 'int-1',
      silo_account_id: 'acct-botapp',
      silo_item_id: 'item-1',
      kind: 'in-reply-to',
      author_identity: 'botapp:501',
      author_id: 'author-1',
      author_display_name: 'Bob',
      author_handle: '@bob',
      author_profile_url: 'https://t.me/bob',
      author_avatar_url: 'https://cdn.example/bob.png',
      avatar_version: 3,
      body: 'A preserved comment.',
      silo_url: 'https://t.me/channel/10#comment-1',
      published_at: T0,
      links_json: '[{"url":"https://own.example/posts/1","role":"reply-to"}]',
      content_hash: 'hash-1',
      created_at: T0,
      updated_at: T1,
    });

    insertRow(db, 'source_pages', {
      id: 'page-1',
      interaction_id: 'int-1',
      opaque_id: 'opaque-1',
      state: 'live',
      created_at: T0,
      updated_at: T1,
    });

    insertRow(db, 'targets', {
      id: 'target-1',
      source_page_id: 'page-1',
      target_url: 'https://own.example/posts/1',
      state: 'error',
      attempts: 2,
      last_attempt_at: T1,
      endpoint: 'https://receiver.example/webmention',
      status_code: 500,
      status_url: 'https://receiver.example/status/1',
      last_reason: 'http-error',
      last_error: 'upstream failed',
      next_attempt_at: T2,
      created_at: T0,
      updated_at: T1,
    });
    insertRow(db, 'targets', {
      id: 'target-2',
      source_page_id: 'page-1',
      target_url: 'https://own.example/posts/2',
      state: 'sent',
      attempts: 1,
      last_attempt_at: T1,
      endpoint: 'https://receiver.example/webmention',
      status_code: 202,
      status_url: 'https://receiver.example/status/2',
      last_reason: 'accepted',
      last_error: null,
      next_attempt_at: null,
      created_at: T0,
      updated_at: T1,
    });

    insertRow(db, 'syndication_mappings', {
      id: 'map-1',
      silo_url: 'https://silo.example/@alice/1',
      own_site_url: 'https://own.example/posts/1',
      manual: 1,
      discovered: 1,
      created_at: T0,
      updated_at: T1,
    });
    insertRow(db, 'syndication_mappings', {
      id: 'map-2',
      silo_url: 'https://silo.example/@alice/2',
      own_site_url: 'https://own.example/posts/2',
      manual: 0,
      discovered: 1,
      created_at: T0,
      updated_at: T1,
    });

    insertRow(db, 'crawled_pages', {
      own_site_url: 'https://own.example/posts/1',
      has_syndication: 1,
      feed_version: 'etag-1',
      last_examined_at: T1,
    });
    insertRow(db, 'crawled_pages', {
      own_site_url: 'https://own.example/posts/2',
      has_syndication: 0,
      feed_version: null,
      last_examined_at: T1,
    });

    insertRow(db, 'discovery_state', { id: 1, last_run_at: T1 });

    insertRow(db, 'avatar_jobs', {
      id: 'job-1',
      author_id: 'author-1',
      mode: 'download',
      descriptor: '{"url":"https://cdn.example/bob.png"}',
      bytes_blob: null,
      media_type: null,
      content_hash: null,
      snapshot_version: 3,
      attempts: 1,
      last_error: 'timeout',
      next_attempt_at: T2,
      created_at: T1,
      updated_at: T1,
    });
    insertRow(db, 'avatar_jobs', {
      id: 'job-2',
      author_id: 'author-2',
      mode: 'upload',
      descriptor: null,
      bytes_blob: Uint8Array.from([0xde, 0xad, 0xbe, 0xef]),
      media_type: 'image/png',
      content_hash: 'hash-bytes',
      snapshot_version: 1,
      attempts: 0,
      last_error: null,
      next_attempt_at: T1,
      created_at: T1,
      updated_at: T1,
    });

    insertRow(db, 'account_blocklist', {
      extension_id: 'botapp',
      channel_key: '*',
      author_identity: 'botapp:501',
      created_at: T0,
    });
    insertRow(db, 'account_blocklist', {
      extension_id: 'botapp',
      channel_key: 'channel:-1001111',
      author_identity: 'botapp:502',
      created_at: T1,
    });
    insertRow(db, 'account_blocklist', {
      extension_id: 'microblog',
      channel_key: '*',
      author_identity: 'microblog:7',
      created_at: T0,
    });

    db.exec('PRAGMA user_version = 14');
  } finally {
    db.close();
  }
}

function rawRows(file: string, tables: readonly string[]): Record<string, unknown[]> {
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

function schemaSql(file: string): { type: string; name: string; sql: string }[] {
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

function withRawDatabase<T>(file: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

test('a populated version 14 database upgrades in place to the next schema, preserving every row, and reopens idempotently', async (t) => {
  assert.equal(SCHEMA_VERSION, 15, 'this ticket advances the baseline by one version');
  const { dataDirectory } = tempDataDirectory(t);
  writePopulatedV14Database(dataDirectory);
  const file = join(dataDirectory, DEFAULT_DATABASE_FILE);

  const rowsBefore = rawRows(file, V14_TABLES);
  const objectsBefore = schemaSql(file);
  assert.equal(schemaMarker(file), 14, 'the fixture really is a version 14 database');
  assert.equal(
    objectsBefore.some((object) => object.name === 'extension_registration_ledger'),
    false,
    'the version 14 schema has no ledger table yet',
  );

  const repo = new SqliteRepository({ dataDirectory });
  const ledgerKey = {
    extensionId: 'botapp',
    identityAccount: 'botapp:900',
    registrationKey: 'zh',
  };
  let ledgerBefore: Awaited<
    ReturnType<SqliteRepository['listRegistrationLedgerEntries']>
  > = [];
  try {
    assert.equal(repo.schemaVersion, SCHEMA_VERSION);
    assert.equal(schemaMarker(file), SCHEMA_VERSION);
    assert.deepEqual(
      rawRows(file, V14_TABLES),
      rowsBefore,
      'every pre-existing row is unchanged in every table and column',
    );
    const objectsAfter = schemaSql(file);
    assert.deepEqual(
      objectsAfter.filter((object) => object.name !== 'extension_registration_ledger'),
      objectsBefore,
      'every pre-existing table and index keeps its definition',
    );
    assert.ok(
      objectsAfter.some(
        (object) =>
          object.type === 'table' && object.name === 'extension_registration_ledger',
      ),
      'the forward migration creates the ledger table',
    );

    const accounts = await repo.listSiloAccounts();
    assert.equal(accounts.length, 2);
    const botapp = accounts.find((account) => account.id === 'acct-botapp');
    assert.deepEqual(botapp?.identity, {
      accountId: 'botapp:900',
      displayName: 'Luigi Bot',
    });
    assert.equal(botapp?.credential, 'encrypted-botapp-credential');
    assert.equal(botapp?.cursor, '{"lastUpdateId":42}');
    assert.equal(botapp?.pollIntervalMs, 3000);
    assert.equal(botapp?.lastPolledAt?.getTime(), T1);
    assert.equal(botapp?.nextPollAt?.getTime(), T2);
    assert.equal(botapp?.refreshRetryAfterAt?.getTime(), T2);
    assert.equal(botapp?.createdAt.getTime(), T0);
    const microblog = accounts.find((account) => account.id === 'acct-microblog');
    assert.equal(microblog?.credential, 'encrypted-microblog-credential');
    assert.equal(microblog?.disabledAt?.getTime(), T2);
    assert.equal(microblog?.credentialError, 'credential cannot be decrypted');
    assert.equal(microblog?.disabledReason, 'auth failed');

    const author = await repo.getAuthor('author-1');
    assert.equal(author?.displayName, 'Bob');
    assert.equal(author?.avatarVersion, 3);
    assert.equal(author?.refresh.consecutiveFailures, 1);
    assert.equal(author?.refresh.lastError, 'timeout');

    const interaction = await repo.getInteraction('int-1');
    assert.equal(interaction?.body, 'A preserved comment.');
    assert.equal(interaction?.authorId, 'author-1');
    assert.deepEqual(interaction?.links, [
      { url: 'https://own.example/posts/1', role: 'reply-to' },
    ]);
    assert.equal(interaction?.siloItemId, 'item-1');

    const page = await repo.getSourcePage('page-1');
    assert.equal(page?.opaqueId, 'opaque-1');
    assert.equal(page?.interactionId, 'int-1');
    assert.equal(page?.state, 'live');

    const targets = await repo.listTargets('page-1');
    assert.deepEqual(
      targets.map((target) => [target.id, target.state, target.attempts, target.lastReason]),
      [
        ['target-1', 'error', 2, 'http-error'],
        ['target-2', 'sent', 1, 'accepted'],
      ],
    );

    const mappings = await repo.listSyndicationMappings();
    assert.deepEqual(
      mappings.map((mapping) => [mapping.id, mapping.manual, mapping.discovered]),
      [
        ['map-1', true, true],
        ['map-2', false, true],
      ],
    );

    const crawled = await repo.listCrawledPages();
    assert.deepEqual(
      crawled.map((entry) => [entry.ownSiteUrl, entry.hasSyndication, entry.feedVersion]),
      [
        ['https://own.example/posts/1', true, 'etag-1'],
        ['https://own.example/posts/2', false, undefined],
      ],
    );
    assert.equal((await repo.getDiscoveryState()).lastRunAt?.getTime(), T1);

    assert.equal((await repo.getAvatarJob('author-1'))?.descriptor, '{"url":"https://cdn.example/bob.png"}');
    assert.equal((await repo.getAvatarJob('author-1'))?.lastError, 'timeout');
    const upload = await repo.getAvatarJob('author-2');
    assert.equal(upload?.mode, 'upload');
    assert.deepEqual(upload?.bytes, Uint8Array.from([0xde, 0xad, 0xbe, 0xef]));
    assert.equal(upload?.mediaType, 'image/png');
    assert.equal(upload?.contentHash, 'hash-bytes');

    const blocklist = await repo.listBlocklistEntries();
    assert.deepEqual(
      blocklist.map(
        (entry) =>
          `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`,
      ),
      ['botapp:* botapp:501', 'botapp:channel:-1001111 botapp:502', 'microblog:* microblog:7'],
    );

    // The table created by the migration is the current ledger repository.
    const added = await repo.addRegistrationLedgerEntry(ledgerKey);
    assert.deepEqual(await repo.getRegistrationLedgerEntry(ledgerKey), added);
    assert.deepEqual(await repo.listRegistrationLedgerEntries(), [added]);
    ledgerBefore = await repo.listRegistrationLedgerEntries();
  } finally {
    await repo.close();
  }

  // A second open is a no-op for the schema and preserves every row, old and new.
  const reopened = new SqliteRepository({ dataDirectory });
  try {
    assert.equal(reopened.schemaVersion, SCHEMA_VERSION);
    assert.equal(schemaMarker(file), SCHEMA_VERSION);
    assert.deepEqual(rawRows(file, V14_TABLES), rowsBefore);
    assert.deepEqual(await reopened.listRegistrationLedgerEntries(), ledgerBefore);
    assert.equal((await reopened.getSiloAccount('acct-botapp'))?.credential, 'encrypted-botapp-credential');
  } finally {
    await reopened.close();
  }
});

test('a database newer than this build is refused without changing its marker or rows', async (t) => {
  const { dataDirectory } = tempDataDirectory(t);
  const repo = new SqliteRepository({ dataDirectory });
  const account = await repo.createSiloAccount({
    extensionId: 'botapp',
    identity: { accountId: 'botapp:900', displayName: 'Luigi Bot' },
    credential: 'encrypted-credential',
  });
  await repo.addRegistrationLedgerEntry({
    extensionId: 'botapp',
    identityAccount: 'botapp:900',
    registrationKey: 'zh',
  });
  await repo.close();

  const file = join(dataDirectory, DEFAULT_DATABASE_FILE);
  const future = SCHEMA_VERSION + 1;
  setSchemaVersion(file, future);
  const rowsBefore = rawRows(file, [...V14_TABLES, 'extension_registration_ledger']);
  const objectsBefore = schemaSql(file);

  assert.throws(
    () => new SqliteRepository({ dataDirectory }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(dataDirectory) &&
      error.message.includes('Delete the data directory'),
  );
  assert.equal(schemaMarker(file), future, 'the future marker is untouched');
  assert.deepEqual(
    rawRows(file, [...V14_TABLES, 'extension_registration_ledger']),
    rowsBefore,
    'the future database rows are untouched',
  );
  assert.deepEqual(schemaSql(file), objectsBefore, 'the future database schema is untouched');
  assert.equal((await rawRows(file, ['silo_accounts']))['silo_accounts']?.length, 1);
  const refusedAccount = rowsBefore['silo_accounts']?.[0] as Record<string, unknown> | undefined;
  assert.equal(refusedAccount?.['id'], account.id);
  assert.equal(refusedAccount?.['credential'], 'encrypted-credential');

});

test('a failed forward migration rolls back the version bump and leaves the version 14 database unchanged', async (t) => {
  const { dataDirectory } = tempDataDirectory(t);
  writePopulatedV14Database(dataDirectory);
  const file = join(dataDirectory, DEFAULT_DATABASE_FILE);
  // Obstruct the migration with a table of the same name, so the forward
  // migration cannot complete and its transaction must roll back.
  withRawDatabase(file, (db) => {
    db.exec('CREATE TABLE extension_registration_ledger (obstruction TEXT) STRICT');
  });
  const rowsBefore = rawRows(file, V14_TABLES);
  const objectsBefore = schemaSql(file);
  assert.equal(schemaMarker(file), 14);

  assert.throws(
    () => new SqliteRepository({ dataDirectory }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes('migrating the database') &&
      error.message.includes(dataDirectory),
  );
  assert.equal(schemaMarker(file), 14, 'the failed migration did not bump user_version');
  assert.deepEqual(rawRows(file, V14_TABLES), rowsBefore);
  assert.deepEqual(schemaSql(file), objectsBefore, 'no partial migration object remains');

});
