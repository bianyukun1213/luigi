import type { DatabaseSync } from 'node:sqlite';

import { inTransaction } from './sqlite-transaction.ts';

/**
 * Schema migrations, applied on startup so upgrading is not a manual step.
 *
 * The applied version is SQLite's own `user_version`, which is part of the
 * database header and is written inside the same transaction as the migration's
 * own statements: a migration either lands completely or not at all.
 *
 * A migration is append-only. Editing one that has shipped leaves databases in
 * the wild that the marker says are up to date, and the edits land only on
 * databases created afterwards. The closed vocabularies are therefore spelled
 * out in full below: adding a value is a schema change, and a schema change is a
 * new migration.
 *
 * This is the pre-release fresh schema: the earlier multi-user migrations were
 * dropped rather than carried forward, so there is no upgrade path from a
 * multi-user database. Such a database is refused and its operator deletes the
 * data directory to start again (ADR-0009).
 */

export interface Migration {
  /** Dense from 1, ascending. The value written to `user_version`. */
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

/**
 * Timestamps are epoch milliseconds, so ordering and range comparison happen in
 * SQLite, with no ISO-8601 string arithmetic, and a `Date` round-trips exactly.
 *
 * Tables are `STRICT`, so a value of the wrong type is refused at the boundary:
 * the storage's own version of the check the in-memory implementation does by
 * being typed. The `CHECK` lists are the closed vocabularies of
 * `src/core/interaction-types.ts` and `src/repository/interface.ts`, and
 * `sqlite.test.ts` holds them to it.
 */
export const SCHEMA_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'single-user initial schema',
    statements: [
      `CREATE TABLE silo_accounts (
         id               TEXT PRIMARY KEY,
         extension_id     TEXT NOT NULL,
         identity_account TEXT NOT NULL,
         identity_json    TEXT NOT NULL,
         credential       TEXT NOT NULL,
         cursor           TEXT,
         last_polled_at   INTEGER,
         next_poll_at     INTEGER,
         poll_interval_ms INTEGER,
         disabled_at      INTEGER,
         created_at       INTEGER NOT NULL
       ) STRICT`,
      `CREATE UNIQUE INDEX silo_accounts_identity
         ON silo_accounts (extension_id, identity_account)`,

      `CREATE TABLE interactions (
         id              TEXT PRIMARY KEY,
         silo_account_id TEXT NOT NULL REFERENCES silo_accounts(id) ON DELETE CASCADE,
         silo_item_id    TEXT NOT NULL,
         kind            TEXT NOT NULL CHECK (kind IN (
                           'in-reply-to', 'like-of', 'repost-of',
                           'bookmark-of', 'mention-of', 'rsvp', 'own-post'
                         )),
         author_identity TEXT NOT NULL,
         body            TEXT NOT NULL,
         silo_url        TEXT,
         published_at    INTEGER NOT NULL,
         links_json      TEXT NOT NULL,
         content_hash    TEXT NOT NULL,
         created_at      INTEGER NOT NULL,
         updated_at      INTEGER NOT NULL
       ) STRICT`,
      `CREATE UNIQUE INDEX interactions_silo_item
         ON interactions (silo_account_id, silo_item_id)`,
      `CREATE INDEX interactions_account ON interactions (silo_account_id)`,

      `CREATE TABLE source_pages (
         id             TEXT PRIMARY KEY,
         interaction_id TEXT NOT NULL UNIQUE REFERENCES interactions(id) ON DELETE CASCADE,
         opaque_id      TEXT NOT NULL UNIQUE,
         state          TEXT NOT NULL CHECK (state IN ('live', 'tombstone')),
         created_at     INTEGER NOT NULL,
         updated_at     INTEGER NOT NULL
       ) STRICT`,

      `CREATE TABLE targets (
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
       ) STRICT`,
      `CREATE UNIQUE INDEX targets_pair ON targets (source_page_id, target_url)`,
      // The delivery loop asks this question on every tick, and the answer is a
      // shrinking minority of a table that only grows.
      `CREATE INDEX targets_due ON targets (state, next_attempt_at)`,
    ],
  },
  {
    version: 2,
    name: 'silo account credential error',
    statements: [`ALTER TABLE silo_accounts ADD COLUMN credential_error TEXT`],
  },
  {
    version: 3,
    name: 'silo account disabled reason',
    statements: [`ALTER TABLE silo_accounts ADD COLUMN disabled_reason TEXT`],
  },
  {
    version: 4,
    name: 'syndication mappings',
    statements: [
      // One row per (silo copy, own-site post) pair. `manual` and `discovered`
      // are independent claims: keeping both lets a manual import and a
      // found mapping for the same pair be one row, and lets discovery retract
      // only its own claim without destroying the record.
      `CREATE TABLE syndication_mappings (
         id           TEXT PRIMARY KEY,
         silo_url     TEXT NOT NULL,
         own_site_url TEXT NOT NULL,
         manual       INTEGER NOT NULL CHECK (manual IN (0, 1)),
         discovered   INTEGER NOT NULL CHECK (discovered IN (0, 1)),
         created_at   INTEGER NOT NULL,
         updated_at   INTEGER NOT NULL
       ) STRICT`,
      `CREATE UNIQUE INDEX syndication_mappings_pair
         ON syndication_mappings (silo_url, own_site_url)`,
      // Discovery retracts the mappings for one own-site post by URL.
      `CREATE INDEX syndication_mappings_own_site
         ON syndication_mappings (own_site_url)`,
    ],
  },
  {
    version: 5,
    name: 'discovery crawl state',
    statements: [
      // One reading per own-site post. The boolean is the negative-result cache:
      // false means the page was fetched and had no syndication link. Keeping
      // only the reading, not a copy of the page, keeps this table cheap as the
      // site's archive grows.
      `CREATE TABLE crawled_pages (
         own_site_url     TEXT PRIMARY KEY,
         has_syndication  INTEGER NOT NULL CHECK (has_syndication IN (0, 1)),
         feed_version     TEXT,
         last_examined_at INTEGER NOT NULL
       ) STRICT`,
      // One row for the whole single-user instance: when discovery last ran.
      `CREATE TABLE discovery_state (
         id          INTEGER PRIMARY KEY CHECK (id = 1),
         last_run_at INTEGER NOT NULL
       ) STRICT`,
    ],
  },
  {
    version: 6,
    name: 'silo account loss windows',
    statements: [`ALTER TABLE silo_accounts ADD COLUMN loss_windows_json TEXT`],
  },
  {
    version: 7,
    name: 'interaction author profile snapshot',
    statements: [
      `ALTER TABLE interactions ADD COLUMN author_display_name TEXT`,
      `ALTER TABLE interactions ADD COLUMN author_handle TEXT`,
      `ALTER TABLE interactions ADD COLUMN author_profile_url TEXT`,
    ],
  },
  {
    version: 8,
    name: 'avatar snapshot fields and durable avatar jobs',
    statements: [
      `ALTER TABLE interactions ADD COLUMN author_avatar_url TEXT`,
      `ALTER TABLE interactions ADD COLUMN avatar_version INTEGER NOT NULL DEFAULT 0`,
      `CREATE TABLE avatar_jobs (
         id               TEXT PRIMARY KEY,
         interaction_id   TEXT NOT NULL UNIQUE REFERENCES interactions(id) ON DELETE CASCADE,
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
       ) STRICT`,
      `CREATE INDEX avatar_jobs_due ON avatar_jobs (next_attempt_at)`,
    ],
  },
  {
    version: 9,
    name: 'account blocklist',
    statements: [
      // One row per (extension, native channel key, canonical author identity).
      // No foreign key to silo_accounts: an entry is operator policy about a
      // channel scope, so reconnecting or replacing the bot connection must not
      // erase it. The absent rows are the default allow-all policy.
      `CREATE TABLE account_blocklist (
         extension_id    TEXT NOT NULL,
         channel_key     TEXT NOT NULL,
         author_identity TEXT NOT NULL,
         created_at      INTEGER NOT NULL,
         PRIMARY KEY (extension_id, channel_key, author_identity)
       ) STRICT`,
    ],
  },
];

/** The newest schema version this build knows how to produce. */
export const LATEST_SCHEMA_VERSION: number = newestVersion(SCHEMA_MIGRATIONS);

/** What a database currently holds. `0` on a database nothing has touched. */
function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get();
  const value = row?.['user_version'];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`the database reports a nonsense schema version: ${String(value)}`);
  }
  return value;
}

function newestVersion(migrations: readonly Migration[]): number {
  return migrations.reduce((highest, migration) => Math.max(highest, migration.version), 0);
}

export interface MigrateResult {
  readonly from: number;
  readonly to: number;
  readonly applied: readonly Migration[];
}

/**
 * Bring `db` up to the newest of `migrations`, or leave it alone if it is
 * already there.
 *
 * A database newer than this build is refused: an older binary reading a newer
 * schema is how data gets quietly mangled. The operator's fix is to run the
 * newer build.
 */
export function migrate(
  db: DatabaseSync,
  migrations: readonly Migration[] = SCHEMA_MIGRATIONS,
  onApplied?: (migration: Migration) => void,
): MigrateResult {
  assertWellFormed(migrations);

  const from = readSchemaVersion(db);
  const newest = newestVersion(migrations);
  if (from > newest) {
    throw new Error(
      `the database schema is at version ${from}, and this build knows ${newest}; ` +
        'upgrade luigi so it can read this database',
    );
  }

  const pending = migrations
    .filter((migration) => migration.version > from)
    .sort((left, right) => left.version - right.version);

  for (const migration of pending) {
    try {
      inTransaction(db, () => {
        for (const statement of migration.statements) {
          db.exec(statement);
        }
        // Not bindable: SQLite takes a literal here. The version is validated as
        // an integer by assertWellFormed, so nothing untrusted reaches the SQL.
        db.exec(`PRAGMA user_version = ${migration.version}`);
      });
    } catch (error) {
      throw new Error(
        `migration ${migration.version} (${migration.name}) failed: ${String(error)}`,
        { cause: error },
      );
    }
    onApplied?.(migration);
  }

  return { from, to: readSchemaVersion(db), applied: pending };
}

/** Versions dense from 1 and free of duplicates, so "applied" means something. */
function assertWellFormed(migrations: readonly Migration[]): void {
  const versions = migrations.map((migration) => migration.version).sort((a, b) => a - b);
  versions.forEach((version, index) => {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new Error(`a migration declares an unusable version: ${String(version)}`);
    }
    if (version !== index + 1) {
      throw new Error(
        `migration versions must be dense from 1 and unique; found ${versions.join(', ')}`,
      );
    }
  });
}
