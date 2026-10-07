import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementResultingChanges } from 'node:sqlite';

import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import { INTERACTION_KINDS } from '../core/interaction-types.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import type { LinkRef, SiloIdentity } from '../extension/interface.ts';
import { NoSuchRecordError, UniqueViolationError } from './errors.ts';
import { DELIVERY_STATES, SOURCE_PAGE_STATES } from './interface.ts';
import type {
  InteractionRecord,
  NewInteraction,
  NewSiloAccount,
  NewSourcePage,
  NewTarget,
  NewUser,
  OwnSiteRecord,
  Repository,
  SiloAccountRecord,
  SourcePageRecord,
  TargetRecord,
  UserRecord,
} from './interface.ts';
import type { Migration } from './migrations.ts';
import { SCHEMA_MIGRATIONS, migrate } from './migrations.ts';
import type { Row } from './sqlite-values.ts';
import {
  bindInstant,
  bindInteger,
  bindJson,
  bindText,
  instantAt,
  integerAt,
  jsonAt,
  oneOfAt,
  optionalInstantAt,
  optionalIntegerAt,
  optionalTextAt,
  textAt,
  toEpoch,
} from './sqlite-values.ts';
import { inTransaction } from './sqlite-transaction.ts';
import { WriteChannel } from './write-channel.ts';

/**
 * The shipped storage: SQLite in write-ahead-log mode, with every write
 * serialized through a single channel and schema migrations applied on startup
 * (ADR-0004).
 *
 * The repository is opened against a data directory rather than a file, because
 * that is the unit an operator deploys and backs up; the database file and its
 * write-ahead log live inside it.
 *
 * Opening also migrates. A constructor that did nothing until a caller
 * remembered to call `open()` would leave "the schema is ready" as something a
 * call site could forget, and the whole point of the ticket is that a restart is
 * invisible.
 */

/**
 * The database file's name inside the data directory. Named rather than
 * inlined because a test that has to produce the schema an older build left
 * behind must write the file this repository will open.
 */
export const DEFAULT_DATABASE_FILE = 'luigi.db';

export interface SqliteRepositoryOptions {
  /** Where the database lives. Created if it does not exist. */
  readonly dataDirectory: string;
  readonly clock?: Clock;
  readonly newId?: () => string;
  readonly logger?: Logger;
  /**
   * The migrations to apply. Overridable so a test can open a database at an
   * older schema, and then reopen it at the current one.
   */
  readonly migrations?: readonly Migration[];
}

export class SqliteRepository implements Repository {
  /** The database file, inside the data directory. */
  readonly databaseFile: string;
  /** The schema version the database is at now, after migrating. */
  readonly schemaVersion: number;

  readonly #db: DatabaseSync;
  readonly #writes = new WriteChannel();
  readonly #clock: Clock;
  readonly #newId: () => string;
  readonly #logger: Logger;
  #shutdown: Promise<void> | undefined;

  constructor(options: SqliteRepositoryOptions) {
    mkdirSync(options.dataDirectory, { recursive: true });
    this.databaseFile = join(options.dataDirectory, DEFAULT_DATABASE_FILE);
    this.#clock = options.clock ?? systemClock;
    this.#newId = options.newId ?? (() => randomUUID());
    this.#logger = options.logger ?? silentLogger;

    this.#db = new DatabaseSync(this.databaseFile);
    try {
      this.#configure();
      this.schemaVersion = migrate(
        this.#db,
        options.migrations ?? SCHEMA_MIGRATIONS,
        (migration) => {
          this.#logger.info('applied schema migration', {
            version: migration.version,
            name: migration.name,
          });
        },
      ).to;
    } catch (error) {
      // A half-opened database helps nobody, and on Windows the open handle
      // would stop the directory being removed.
      this.#db.close();
      throw error;
    }
  }

  /**
   * Release the database. Queued writes finish first, and writes submitted
   * after this resolve to a rejection. Closing twice is the same as closing
   * once, so a shutdown path and a test cleanup can both do it.
   */
  close(): Promise<void> {
    this.#shutdown ??= this.#release();
    return this.#shutdown;
  }

  async #release(): Promise<void> {
    this.#writes.close();
    await this.#writes.drain();
    this.#db.close();
  }

  // -- users and own sites ---------------------------------------------------

  async createUser(user: NewUser): Promise<UserRecord> {
    return this.#write(() => {
      const id = this.#newId();
      this.#db
        .prepare('INSERT INTO users (id, me_url, created_at) VALUES (?, ?, ?)')
        .run(id, user.meUrl, toEpoch(this.#clock.now()));
      return this.#must(this.#readUser(id), 'user', id);
    });
  }

  async getUser(id: string): Promise<UserRecord | undefined> {
    return this.#readUser(id);
  }

  async addOwnSite(userId: string, domain: string, verifiedAt: Date): Promise<OwnSiteRecord> {
    return this.#write(() => {
      this.#requireUser(userId);
      try {
        this.#db
          .prepare('INSERT INTO own_sites (user_id, domain, verified_at) VALUES (?, ?, ?)')
          .run(userId, domain, toEpoch(verifiedAt));
      } catch (error) {
        if (!isUniqueViolationOn(error, 'own_sites.user_id, own_sites.domain')) {
          throw error;
        }
        throw new UniqueViolationError('own site', `${domain} for ${userId}`);
      }
      return this.#must(this.#readOwnSite(userId, domain), 'own site', `${domain} for ${userId}`);
    });
  }

  async listOwnSites(userId: string): Promise<OwnSiteRecord[]> {
    return this.#all('SELECT * FROM own_sites WHERE user_id = ? ORDER BY rowid', userId).map(
      toOwnSite,
    );
  }

  async removeOwnSite(userId: string, domain: string): Promise<void> {
    await this.#write(() => {
      this.#db.prepare('DELETE FROM own_sites WHERE user_id = ? AND domain = ?').run(userId, domain);
    });
  }

  // -- silo accounts ---------------------------------------------------------

  async createSiloAccount(account: NewSiloAccount): Promise<SiloAccountRecord> {
    return this.#write(() => {
      this.#requireUser(account.userId);
      const id = this.#newId();
      try {
        this.#db
          .prepare(
            `INSERT INTO silo_accounts
               (id, user_id, extension_id, identity_account, identity_json, credential,
                cursor, last_polled_at, next_poll_at, poll_interval_ms, disabled_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            account.userId,
            account.extensionId,
            account.identity.accountId,
            bindJson(account.identity),
            account.credential,
            bindText(account.cursor),
            bindInstant(account.lastPolledAt),
            bindInstant(account.nextPollAt),
            bindInteger(account.pollIntervalMs),
            bindInstant(account.disabledAt),
            toEpoch(this.#clock.now()),
          );
      } catch (error) {
        if (
          !isUniqueViolationOn(
            error,
            'silo_accounts.user_id, silo_accounts.extension_id, silo_accounts.identity_account',
          )
        ) {
          throw error;
        }
        throw new UniqueViolationError(
          'silo account',
          `${account.extensionId} ${account.identity.accountId}`,
        );
      }
      return this.#must(this.#readSiloAccount(id), 'silo account', id);
    });
  }

  async getSiloAccount(id: string): Promise<SiloAccountRecord | undefined> {
    return this.#readSiloAccount(id);
  }

  async listSiloAccounts(userId?: string): Promise<SiloAccountRecord[]> {
    const rows =
      userId === undefined
        ? this.#all('SELECT * FROM silo_accounts ORDER BY rowid')
        : this.#all('SELECT * FROM silo_accounts WHERE user_id = ? ORDER BY rowid', userId);
    return rows.map(toSiloAccount);
  }

  async updateSiloAccount(account: SiloAccountRecord): Promise<void> {
    await this.#write(() => {
      const result = this.#db
        .prepare(
          `UPDATE silo_accounts SET
             user_id = ?, extension_id = ?, identity_account = ?, identity_json = ?,
             credential = ?, cursor = ?, last_polled_at = ?, next_poll_at = ?,
             poll_interval_ms = ?, disabled_at = ?
           WHERE id = ?`,
        )
        .run(
          account.userId,
          account.extensionId,
          account.identity.accountId,
          bindJson(account.identity),
          account.credential,
          bindText(account.cursor),
          bindInstant(account.lastPolledAt),
          bindInstant(account.nextPollAt),
          bindInteger(account.pollIntervalMs),
          bindInstant(account.disabledAt),
          account.id,
        );
      requireChanged(result, 'silo account', account.id);
    });
  }

  // -- interactions ----------------------------------------------------------

  async createInteraction(interaction: NewInteraction): Promise<InteractionRecord> {
    return this.#write(() => {
      const id = this.#newId();
      const now = toEpoch(this.#clock.now());
      try {
        this.#db
          .prepare(
            `INSERT INTO interactions
               (id, user_id, silo_account_id, silo_item_id, kind, author_identity, body,
                silo_url, published_at, links_json, content_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            interaction.userId,
            interaction.siloAccountId,
            interaction.siloItemId,
            interaction.kind,
            interaction.authorIdentity,
            interaction.body,
            bindText(interaction.siloUrl),
            toEpoch(interaction.publishedAt),
            bindJson(interaction.links),
            interaction.contentHash,
            now,
            now,
          );
      } catch (error) {
        if (!isUniqueViolationOn(error, 'interactions.silo_account_id, interactions.silo_item_id')) {
          throw error;
        }
        throw new UniqueViolationError(
          'interaction for silo item',
          `${interaction.siloAccountId} ${interaction.siloItemId}`,
        );
      }
      return this.#must(this.#readInteraction(id), 'interaction', id);
    });
  }

  async getInteraction(id: string): Promise<InteractionRecord | undefined> {
    return this.#readInteraction(id);
  }

  async findInteractionBySiloItem(
    siloAccountId: string,
    siloItemId: string,
  ): Promise<InteractionRecord | undefined> {
    const row = this.#one(
      'SELECT * FROM interactions WHERE silo_account_id = ? AND silo_item_id = ?',
      siloAccountId,
      siloItemId,
    );
    return row === undefined ? undefined : toInteraction(row);
  }

  async listInteractions(siloAccountId: string): Promise<InteractionRecord[]> {
    return this.#all(
      'SELECT * FROM interactions WHERE silo_account_id = ? ORDER BY rowid',
      siloAccountId,
    ).map(toInteraction);
  }

  async updateInteraction(interaction: InteractionRecord): Promise<void> {
    await this.#write(() => {
      const result = this.#db
        .prepare(
          `UPDATE interactions SET
             user_id = ?, silo_account_id = ?, silo_item_id = ?, kind = ?, author_identity = ?,
             body = ?, silo_url = ?, published_at = ?, links_json = ?, content_hash = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          interaction.userId,
          interaction.siloAccountId,
          interaction.siloItemId,
          interaction.kind,
          interaction.authorIdentity,
          interaction.body,
          bindText(interaction.siloUrl),
          toEpoch(interaction.publishedAt),
          bindJson(interaction.links),
          interaction.contentHash,
          // The record's own `updatedAt` is the repository's to mint, matching
          // the in-memory implementation.
          toEpoch(this.#clock.now()),
          interaction.id,
        );
      requireChanged(result, 'interaction', interaction.id);
    });
  }

  // -- source pages ----------------------------------------------------------

  async createSourcePage(page: NewSourcePage): Promise<SourcePageRecord> {
    return this.#write(() => {
      const id = this.#newId();
      const now = toEpoch(this.#clock.now());
      try {
        this.#db
          .prepare(
            `INSERT INTO source_pages
               (id, user_id, interaction_id, opaque_id, state, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, page.userId, page.interactionId, page.opaqueId, page.state, now, now);
      } catch (error) {
        // Two constraints guard this table, and they mean different things: one
        // page per interaction, and one page per opaque identifier.
        if (isUniqueViolationOn(error, 'source_pages.opaque_id')) {
          throw new UniqueViolationError('source page at', page.opaqueId);
        }
        if (!isUniqueViolationOn(error, 'source_pages.interaction_id')) {
          throw error;
        }
        throw new UniqueViolationError('source page for interaction', page.interactionId);
      }
      return this.#must(this.#readSourcePage(id), 'source page', id);
    });
  }

  async getSourcePage(id: string): Promise<SourcePageRecord | undefined> {
    return this.#readSourcePage(id);
  }

  async findSourcePageByInteraction(interactionId: string): Promise<SourcePageRecord | undefined> {
    const row = this.#one('SELECT * FROM source_pages WHERE interaction_id = ?', interactionId);
    return row === undefined ? undefined : toSourcePage(row);
  }

  async findSourcePageByOpaqueId(opaqueId: string): Promise<SourcePageRecord | undefined> {
    const row = this.#one('SELECT * FROM source_pages WHERE opaque_id = ?', opaqueId);
    return row === undefined ? undefined : toSourcePage(row);
  }

  async updateSourcePage(page: SourcePageRecord): Promise<void> {
    await this.#write(() => {
      const result = this.#db
        .prepare(
          `UPDATE source_pages SET
             user_id = ?, interaction_id = ?, opaque_id = ?, state = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          page.userId,
          page.interactionId,
          page.opaqueId,
          page.state,
          toEpoch(this.#clock.now()),
          page.id,
        );
      requireChanged(result, 'source page', page.id);
    });
  }

  // -- targets ---------------------------------------------------------------

  async createTarget(target: NewTarget): Promise<TargetRecord> {
    return this.#write(() => {
      const id = this.#newId();
      const now = toEpoch(this.#clock.now());
      try {
        this.#db
          .prepare(
            `INSERT INTO targets
               (id, user_id, source_page_id, target_url, state, attempts, last_attempt_at,
                endpoint, status_code, status_url, last_reason, last_error, next_attempt_at,
                created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            target.userId,
            target.sourcePageId,
            target.targetUrl,
            target.state,
            target.attempts,
            bindInstant(target.lastAttemptAt),
            bindText(target.endpoint),
            bindInteger(target.statusCode),
            bindText(target.statusUrl),
            bindText(target.lastReason),
            bindText(target.lastError),
            bindInstant(target.nextAttemptAt),
            now,
            now,
          );
      } catch (error) {
        if (!isUniqueViolationOn(error, 'targets.source_page_id, targets.target_url')) {
          throw error;
        }
        throw new UniqueViolationError('target', target.targetUrl);
      }
      return this.#must(this.#readTarget(id), 'target', id);
    });
  }

  async getTarget(id: string): Promise<TargetRecord | undefined> {
    return this.#readTarget(id);
  }

  async findTarget(sourcePageId: string, targetUrl: string): Promise<TargetRecord | undefined> {
    const row = this.#one(
      'SELECT * FROM targets WHERE source_page_id = ? AND target_url = ?',
      sourcePageId,
      targetUrl,
    );
    return row === undefined ? undefined : toTarget(row);
  }

  async listTargets(sourcePageId: string): Promise<TargetRecord[]> {
    return this.#all('SELECT * FROM targets WHERE source_page_id = ? ORDER BY rowid', sourcePageId)
      .map(toTarget);
  }

  async updateTarget(target: TargetRecord): Promise<void> {
    await this.#write(() => {
      const result = this.#db
        .prepare(
          `UPDATE targets SET
             user_id = ?, source_page_id = ?, target_url = ?, state = ?, attempts = ?,
             last_attempt_at = ?, endpoint = ?, status_code = ?, status_url = ?, last_reason = ?,
             last_error = ?, next_attempt_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          target.userId,
          target.sourcePageId,
          target.targetUrl,
          target.state,
          target.attempts,
          bindInstant(target.lastAttemptAt),
          bindText(target.endpoint),
          bindInteger(target.statusCode),
          bindText(target.statusUrl),
          bindText(target.lastReason),
          bindText(target.lastError),
          bindInstant(target.nextAttemptAt),
          toEpoch(this.#clock.now()),
          target.id,
        );
      requireChanged(result, 'target', target.id);
    });
  }

  async listTargetsAwaitingDelivery(now: Date): Promise<TargetRecord[]> {
    return this.#all(
      `SELECT * FROM targets
        WHERE state = 'unsent'
           OR (state = 'error' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
        ORDER BY rowid`,
      toEpoch(now),
    ).map(toTarget);
  }

  // -- internals -------------------------------------------------------------

  #configure(): void {
    // Write-ahead logging: a reader never blocks the writer, and a committed
    // row is already in the log, so a killed process does not lose it.
    this.#db.exec('PRAGMA journal_mode = WAL');
    // Durability is what this storage is for and the write rate is a few rows
    // per poll, so the fsync per commit is affordable.
    this.#db.exec('PRAGMA synchronous = FULL');
    this.#db.exec('PRAGMA foreign_keys = ON');
    // A second process — an operator's shell, a backup tool — is waited out.
    this.#db.exec('PRAGMA busy_timeout = 5000');
  }

  /** One atomic write, on the single lane, in a transaction of its own. */
  #write<T>(run: () => T): Promise<T> {
    return this.#writes.run(() => inTransaction(this.#db, run));
  }

  #one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...params);
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params);
  }

  #readUser(id: string): UserRecord | undefined {
    const row = this.#one('SELECT * FROM users WHERE id = ?', id);
    return row === undefined ? undefined : toUser(row);
  }

  #readOwnSite(userId: string, domain: string): OwnSiteRecord | undefined {
    const row = this.#one(
      'SELECT * FROM own_sites WHERE user_id = ? AND domain = ?',
      userId,
      domain,
    );
    return row === undefined ? undefined : toOwnSite(row);
  }

  #readSiloAccount(id: string): SiloAccountRecord | undefined {
    const row = this.#one('SELECT * FROM silo_accounts WHERE id = ?', id);
    return row === undefined ? undefined : toSiloAccount(row);
  }

  #readInteraction(id: string): InteractionRecord | undefined {
    const row = this.#one('SELECT * FROM interactions WHERE id = ?', id);
    return row === undefined ? undefined : toInteraction(row);
  }

  #readSourcePage(id: string): SourcePageRecord | undefined {
    const row = this.#one('SELECT * FROM source_pages WHERE id = ?', id);
    return row === undefined ? undefined : toSourcePage(row);
  }

  #readTarget(id: string): TargetRecord | undefined {
    const row = this.#one('SELECT * FROM targets WHERE id = ?', id);
    return row === undefined ? undefined : toTarget(row);
  }

  /** A just-written record, which is absent only if the write did not land. */
  #must<T>(record: T | undefined, what: string, id: string): T {
    if (record === undefined) {
      throw new NoSuchRecordError(what, id);
    }
    return record;
  }

  /**
   * The foreign key would catch this too. Checking first is what lets the
   * failure say which user was missing, matching the in-memory implementation.
   */
  #requireUser(userId: string): void {
    if (this.#readUser(userId) === undefined) {
      throw new NoSuchRecordError('user', userId);
    }
  }
}

// -- rows to records ---------------------------------------------------------

function toUser(row: Row): UserRecord {
  return {
    id: textAt(row, 'id'),
    meUrl: textAt(row, 'me_url'),
    createdAt: instantAt(row, 'created_at'),
  };
}

function toOwnSite(row: Row): OwnSiteRecord {
  return {
    userId: textAt(row, 'user_id'),
    domain: textAt(row, 'domain'),
    verifiedAt: instantAt(row, 'verified_at'),
  };
}

/**
 * `identity_account` is derived from the identity object: it exists so the
 * uniqueness of one account per user and silo identity is enforced by the
 * database.
 */
function toSiloAccount(row: Row): SiloAccountRecord {
  return {
    id: textAt(row, 'id'),
    userId: textAt(row, 'user_id'),
    extensionId: textAt(row, 'extension_id'),
    identity: jsonAt<SiloIdentity>(row, 'identity_json'),
    credential: textAt(row, 'credential'),
    cursor: optionalTextAt(row, 'cursor'),
    lastPolledAt: optionalInstantAt(row, 'last_polled_at'),
    nextPollAt: optionalInstantAt(row, 'next_poll_at'),
    pollIntervalMs: optionalIntegerAt(row, 'poll_interval_ms'),
    disabledAt: optionalInstantAt(row, 'disabled_at'),
    createdAt: instantAt(row, 'created_at'),
  };
}

function toInteraction(row: Row): InteractionRecord {
  return {
    id: textAt(row, 'id'),
    userId: textAt(row, 'user_id'),
    siloAccountId: textAt(row, 'silo_account_id'),
    siloItemId: textAt(row, 'silo_item_id'),
    kind: oneOfAt(row, 'kind', INTERACTION_KINDS),
    authorIdentity: textAt(row, 'author_identity'),
    body: textAt(row, 'body'),
    siloUrl: optionalTextAt(row, 'silo_url'),
    publishedAt: instantAt(row, 'published_at'),
    links: jsonAt<LinkRef[]>(row, 'links_json'),
    contentHash: textAt(row, 'content_hash'),
    createdAt: instantAt(row, 'created_at'),
    updatedAt: instantAt(row, 'updated_at'),
  };
}

function toSourcePage(row: Row): SourcePageRecord {
  return {
    id: textAt(row, 'id'),
    userId: textAt(row, 'user_id'),
    interactionId: textAt(row, 'interaction_id'),
    opaqueId: textAt(row, 'opaque_id'),
    state: oneOfAt(row, 'state', SOURCE_PAGE_STATES),
    createdAt: instantAt(row, 'created_at'),
    updatedAt: instantAt(row, 'updated_at'),
  };
}

function toTarget(row: Row): TargetRecord {
  return {
    id: textAt(row, 'id'),
    userId: textAt(row, 'user_id'),
    sourcePageId: textAt(row, 'source_page_id'),
    targetUrl: textAt(row, 'target_url'),
    state: oneOfAt(row, 'state', DELIVERY_STATES),
    attempts: integerAt(row, 'attempts'),
    lastAttemptAt: optionalInstantAt(row, 'last_attempt_at'),
    endpoint: optionalTextAt(row, 'endpoint'),
    statusCode: optionalIntegerAt(row, 'status_code'),
    statusUrl: optionalTextAt(row, 'status_url'),
    lastReason: optionalTextAt(row, 'last_reason'),
    lastError: optionalTextAt(row, 'last_error'),
    nextAttemptAt: optionalInstantAt(row, 'next_attempt_at'),
    createdAt: instantAt(row, 'created_at'),
    updatedAt: instantAt(row, 'updated_at'),
  };
}

// -- errors ------------------------------------------------------------------

/** True when SQLite refused the statement because `columns` is already taken. */
function isUniqueViolationOn(error: unknown, columns: string): boolean {
  return error instanceof Error && error.message.startsWith(`UNIQUE constraint failed: ${columns}`);
}

/** An update that matched no row named a record that is not there. */
function requireChanged(result: StatementResultingChanges, what: string, id: string): void {
  const changes = typeof result.changes === 'number' ? result.changes : Number(result.changes);
  if (changes === 0) {
    throw new NoSuchRecordError(what, id);
  }
}
