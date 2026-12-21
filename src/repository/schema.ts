import type { DatabaseSync } from 'node:sqlite';

import { inTransaction } from './sqlite-transaction.ts';

/**
 * The current single-user schema and the migration baseline.
 *
 * An empty database is created at the current version. Every later schema
 * change increments it and adds an explicit forward migration from the previous
 * version (ADR-0026, ADR-0029). Version 16 is the baseline of the forward
 * chain and version 18 is current: a database at 16 or 17 migrates in place
 * through the forward migrations, while an older or newer marker is refused
 * with instructions to delete the data directory.
 */
export const SCHEMA_BASELINE_VERSION = 16;
export const SCHEMA_VERSION = 18;

interface SchemaMigration {
  readonly from: number;
  readonly statements: readonly string[];
}

/**
 * Forward migrations from the previous released schema version. The baseline
 * schema is created directly at {@link SCHEMA_VERSION}; these statements only
 * bring an older populated database up to the same shape.
 */
const MIGRATIONS: readonly SchemaMigration[] = [
  {
    from: 16,
    statements: [
      // A gone interaction keeps its record; only the lifecycle state is added.
      // Historical targetless pages are deliberately left untouched.
      'ALTER TABLE interactions ADD COLUMN gone_at INTEGER',
    ],
  },
  {
    from: 17,
    statements: [
      // Rebuild rather than ALTER so the table-level live/tombstone cause
      // consistency constraint matches a fresh schema exactly. Foreign keys
      // are disabled around this transaction by initializeSchema.
      `CREATE TABLE source_pages_new (
         id             TEXT PRIMARY KEY,
         interaction_id TEXT NOT NULL UNIQUE REFERENCES interactions(id) ON DELETE CASCADE,
         opaque_id      TEXT NOT NULL UNIQUE,
         state          TEXT NOT NULL CHECK (state IN ('live', 'tombstone')),
         created_at     INTEGER NOT NULL,
         updated_at     INTEGER NOT NULL,
         tombstone_cause TEXT CHECK (tombstone_cause IN ('silo-deleted', 'operator')),
         CHECK (
           (state = 'live' AND tombstone_cause IS NULL) OR
           (state = 'tombstone' AND tombstone_cause IS NOT NULL)
         )
       ) STRICT`,
      `INSERT INTO source_pages_new
         (id, interaction_id, opaque_id, state, created_at, updated_at, tombstone_cause)
       SELECT id, interaction_id, opaque_id, state, created_at, updated_at,
              CASE state WHEN 'tombstone' THEN 'silo-deleted' ELSE NULL END
         FROM source_pages`,
      'DROP TABLE source_pages',
      'ALTER TABLE source_pages_new RENAME TO source_pages',
    ],
  },
];

const REGISTRATION_LEDGER_TABLE = `CREATE TABLE extension_registration_ledger (
     extension_id     TEXT NOT NULL,
     identity_account TEXT NOT NULL,
     registration_key TEXT NOT NULL CHECK (registration_key <> '' AND registration_key <> 'default'),
     created_at       INTEGER NOT NULL,
     PRIMARY KEY (extension_id, identity_account, registration_key)
   ) STRICT`;

/**
 * The fresh single-user schema.
 *
 * Tables are `STRICT`, so a value of the wrong type is refused at the boundary:
 * the storage's own version of the check the in-memory implementation does by
 * being typed. The `CHECK` lists are the closed vocabularies of
 * `src/core/interaction-types.ts` and `src/repository/interface.ts`.
 */
const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE silo_accounts (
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
   ) STRICT`,
  `CREATE UNIQUE INDEX silo_accounts_identity
     ON silo_accounts (extension_id, identity_account)`,

  // One row per (extension, extension-supplied author native id). No foreign
  // key to silo_accounts: every account of the extension shares the author,
  // and the record outlives all of its source pages.
  `CREATE TABLE authors (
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
   ) STRICT`,
  `CREATE UNIQUE INDEX authors_extension_native_id
     ON authors (extension_id, author_native_id)`,
  `CREATE INDEX authors_next_refresh ON authors (next_refresh_at)`,

  // One row per (silo account, silo item id) the extension classified as one of
  // the user's silo posts. A silo post has no author record, avatar columns or
  // source-page relationship: it never becomes a Webmention.
  `CREATE TABLE silo_posts (
     id                  TEXT PRIMARY KEY,
     silo_account_id     TEXT NOT NULL REFERENCES silo_accounts(id) ON DELETE CASCADE,
     silo_item_id        TEXT NOT NULL,
     author_identity     TEXT NOT NULL,
     author_display_name TEXT,
     author_handle       TEXT,
     author_profile_url  TEXT,
     body                TEXT NOT NULL,
     silo_permalink      TEXT,
     published_at        INTEGER NOT NULL,
     links_json          TEXT NOT NULL,
     content_hash        TEXT NOT NULL,
     created_at          INTEGER NOT NULL,
     updated_at          INTEGER NOT NULL
   ) STRICT`,
  `CREATE UNIQUE INDEX silo_posts_silo_item
     ON silo_posts (silo_account_id, silo_item_id)`,
  `CREATE INDEX silo_posts_account ON silo_posts (silo_account_id)`,

  `CREATE TABLE interactions (
     id                  TEXT PRIMARY KEY,
     silo_account_id     TEXT NOT NULL REFERENCES silo_accounts(id) ON DELETE CASCADE,
     silo_item_id        TEXT NOT NULL,
     type                TEXT NOT NULL CHECK (type IN (
                           'in-reply-to', 'like-of', 'repost-of',
                           'bookmark-of', 'mention-of', 'rsvp'
                         )),
     author_identity     TEXT NOT NULL,
     author_id           TEXT REFERENCES authors(id),
     author_display_name TEXT,
     author_handle       TEXT,
     author_profile_url  TEXT,
     author_avatar_url   TEXT,
     avatar_version      INTEGER NOT NULL DEFAULT 0,
     body                TEXT NOT NULL,
     silo_permalink      TEXT,
     published_at        INTEGER NOT NULL,
     links_json          TEXT NOT NULL,
     content_hash        TEXT NOT NULL,
     created_at          INTEGER NOT NULL,
     updated_at          INTEGER NOT NULL,
     gone_at             INTEGER
   ) STRICT`,
  `CREATE UNIQUE INDEX interactions_silo_item
     ON interactions (silo_account_id, silo_item_id)`,
  `CREATE INDEX interactions_account ON interactions (silo_account_id)`,
  `CREATE INDEX interactions_author ON interactions (author_id)`,

  `CREATE TABLE source_pages (
     id             TEXT PRIMARY KEY,
     interaction_id TEXT NOT NULL UNIQUE REFERENCES interactions(id) ON DELETE CASCADE,
     opaque_id      TEXT NOT NULL UNIQUE,
     state          TEXT NOT NULL CHECK (state IN ('live', 'tombstone')),
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL,
     tombstone_cause TEXT CHECK (tombstone_cause IN ('silo-deleted', 'operator')),
     CHECK (
       (state = 'live' AND tombstone_cause IS NULL) OR
       (state = 'tombstone' AND tombstone_cause IS NOT NULL)
     )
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

  // One row per (silo copy, own-site post) pair. `manual` and `discovered` are
  // independent claims: keeping both lets a manual import and a found mapping
  // for the same pair be one row, and lets discovery retract only its own claim.
  `CREATE TABLE syndication_mappings (
     id           TEXT PRIMARY KEY,
     silo_copy_url TEXT NOT NULL,
     own_site_url TEXT NOT NULL,
     manual       INTEGER NOT NULL CHECK (manual IN (0, 1)),
     discovered   INTEGER NOT NULL CHECK (discovered IN (0, 1)),
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL
   ) STRICT`,
  `CREATE UNIQUE INDEX syndication_mappings_pair
     ON syndication_mappings (silo_copy_url, own_site_url)`,
  `CREATE INDEX syndication_mappings_own_site
     ON syndication_mappings (own_site_url)`,

  // One reading per own-site post. The boolean is the negative-result cache:
  // false means the page was fetched and had no syndication link.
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

  // One durable avatar job per author: either a descriptor still to download
  // or validated bytes waiting to upload. `snapshot_version` is the author's
  // avatar version the work was created for. There is no per-interaction job.
  `CREATE TABLE avatar_jobs (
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
   ) STRICT`,
  `CREATE INDEX avatar_jobs_due ON avatar_jobs (next_attempt_at)`,

  // One row per (extension, native channel key, canonical author identity).
  // No foreign key to silo_accounts: an entry is operator policy about a
  // channel scope, so reconnecting or replacing a connection must not erase it.
  `CREATE TABLE account_blocklist (
     extension_id    TEXT NOT NULL,
     channel_key     TEXT NOT NULL,
     author_identity TEXT NOT NULL,
     created_at      INTEGER NOT NULL,
     PRIMARY KEY (extension_id, channel_key, author_identity)
   ) STRICT`,

  // One row per (extension, stable silo identity, extension-owned registration
  // key) the core successfully applied and must later remove when the extension
  // stops desiring it. Keyed by the stable identity rather than an account row
  // or its credential/cursor, so it survives reconnection and token replacement.
  // The reserved fallback key 'default' is always reasserted, never recorded.
  REGISTRATION_LEDGER_TABLE,
];

export interface SchemaInitialization {
  /** True when this call created the schema on an empty database. */
  readonly created: boolean;
}

/**
 * Create the schema on an empty database, migrate a supported older database
 * forward in place inside a transaction, and accept a current one without
 * modification. A database older than the migration baseline or newer than
 * this build is refused unchanged with instructions to delete the data
 * directory. The caller owns closing the database on failure.
 */
export function initializeSchema(
  db: DatabaseSync,
  dataDirectory: string,
): SchemaInitialization {
  const from = readSchemaVersion(db);
  if (from === SCHEMA_VERSION) {
    return { created: false };
  }

  if (from === 0 && !hasUserTables(db)) {
    inTransaction(db, () => {
      for (const statement of SCHEMA_STATEMENTS) {
        db.exec(statement);
      }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
    return { created: true };
  }

  const chain: SchemaMigration[] = [];
  for (let version = from; version !== SCHEMA_VERSION; ) {
    const migration = MIGRATIONS.find((entry) => entry.from === version);
    if (migration === undefined) {
      throw new Error(
        `the database in ${dataDirectory} is not a fresh schema of this build ` +
          `(found schema version ${from}; this build uses ${SCHEMA_VERSION}). ` +
          'Delete the data directory and connect silo accounts again.',
      );
    }
    chain.push(migration);
    version += 1;
  }

  // A rebuilding migration needs foreign keys off so dropping the old table
  // neither cascades into its children nor rewrites their references. The
  // pragma is a no-op inside a transaction, so it is toggled around the whole
  // migration chain and the foreign-key check runs before commit.
  const foreignKeysOn =
    Number(db.prepare('PRAGMA foreign_keys').get()?.['foreign_keys'] ?? 1) === 1;
  if (foreignKeysOn) db.exec('PRAGMA foreign_keys = OFF');
  try {
    inTransaction(db, () => {
      for (const migration of chain) {
        for (const statement of migration.statements) {
          db.exec(statement);
        }
        db.exec(`PRAGMA user_version = ${migration.from + 1}`);
      }
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length > 0) {
        throw new Error(
          `migration of ${dataDirectory} left ${violations.length} foreign key violation(s)`,
        );
      }
    });
  } finally {
    if (foreignKeysOn) db.exec('PRAGMA foreign_keys = ON');
  }
  return { created: false };
}

function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get();
  const value = row?.['user_version'];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`the database reports a nonsense schema version: ${String(value)}`);
  }
  return value;
}

function hasUserTables(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .get();
  return typeof row?.['count'] === 'number' && row['count'] > 0;
}
