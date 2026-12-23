import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementResultingChanges } from 'node:sqlite';

import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import { sameAuthorProfileValues } from '../core/author-profile.ts';
import type { AuthorProfileValues } from '../core/author-profile.ts';
import { normalizedAuthorRefreshState } from '../core/author-refresh.ts';
import type { AuthorRefreshState } from '../core/author-refresh.ts';
import { INTERACTION_TYPES } from '../core/interaction-types.ts';
import { parseLossWindow } from '../core/loss-windows.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import type { LinkRef, LossWindow, SiloIdentity } from '../extension/interface.ts';
import { NoSuchRecordError, UniqueViolationError } from './errors.ts';
import { DELIVERY_STATES, SOURCE_PAGE_STATES } from './interface.ts';
import type {
  AccountBlocklistEntryRecord,
  AddBlocklistEntryResult,
  AuthorProfileApplication,
  AuthorRecord,
  AvatarJobRecord,
  BlocklistEntryKey,
  CrawledPageRecord,
  DiscoveredSyndicationUpdate,
  DiscoveryStateRecord,
  InteractionRecord,
  ListAccountBlocklistOptions,
  ListAuthorsOptions,
  ListRegistrationLedgerOptions,
  ListSyndicationMappingsOptions,
  NewAuthor,
  NewAvatarJob,
  NewInteraction,
  NewSiloAccount,
  NewSiloPost,
  NewSourcePage,
  NewSyndicationMapping,
  NewTarget,
  Repository,
  RegistrationLedgerEntryRecord,
  RegistrationLedgerKey,
  SiloAccountRecord,
  SiloPostRecord,
  SourcePageRecord,
  SourcePageTombstoneCause,
  SourcePageWithTargets,
  SyndicationMappingRecord,
  TargetRecord,
} from './interface.ts';
import {
  AVATAR_JOB_MODES,
  assertRecordableRegistrationKey,
  compareAccountBlocklistEntries,
  compareAuthors,
  compareRegistrationLedgerEntries,
  sourcePageTombstoneCause,
} from './interface.ts';
import { SCHEMA_VERSION, initializeSchema } from './schema.ts';
import type { Row } from './sqlite-values.ts';
import {
  bindBoolean,
  bindBytes,
  bindInstant,
  bindInteger,
  bindJson,
  bindText,
  booleanAt,
  instantAt,
  integerAt,
  jsonAt,
  oneOfAt,
  optionalInstantAt,
  optionalBytesAt,
  optionalIntegerAt,
  optionalTextAt,
  textAt,
  toEpoch,
} from './sqlite-values.ts';
import { inTransaction } from './sqlite-transaction.ts';
import { WriteChannel } from './write-channel.ts';

/**
 * The shipped storage: SQLite in write-ahead-log mode, with every write
 * serialized through a single channel and a fresh schema created on startup
 * (ADR-0004, ADR-0021).
 *
 * The repository is opened against a data directory rather than a file, because
 * that is the unit an operator deploys and backs up; the database file and its
 * write-ahead log live inside it.
 *
 * Opening also initializes or validates the schema. A constructor that did
 * nothing until a caller remembered to call `open()` would leave "the schema is
 * ready" as something a call site could forget, and the whole point of the
 * ticket is that a restart is invisible.
 */

/**
 * The database file's name inside the data directory. Named rather than inlined
 * because tests that inspect schema markers or back up the data directory need
 * the file this repository opens.
 */
export const DEFAULT_DATABASE_FILE = 'luigi.db';

export interface SqliteRepositoryOptions {
  /** Where the database lives. Created if it does not exist. */
  readonly dataDirectory: string;
  readonly clock?: Clock;
  readonly newId?: () => string;
  readonly logger?: Logger;
}

export class SqliteRepository implements Repository {
  /** The database file, inside the data directory. */
  readonly databaseFile: string;
  /** The schema version the database is at now. */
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
      const initialized = initializeSchema(this.#db, options.dataDirectory);
      this.schemaVersion = SCHEMA_VERSION;
      if (initialized.created) {
        this.#logger.info('initialized database schema', {
          version: SCHEMA_VERSION,
          name: 'fresh single-user schema',
        });
      }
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

  // -- silo accounts ---------------------------------------------------------

  async createSiloAccount(account: NewSiloAccount): Promise<SiloAccountRecord> {
    return this.#write(() => {
      const id = this.#newId();
      try {
        this.#db
          .prepare(
             `INSERT INTO silo_accounts
               (id, extension_id, identity_account, identity_json, credential,
                cursor, last_polled_at, next_poll_at, poll_interval_ms, disabled_at,
                disabled_reason, credential_error, loss_windows_json,
                refresh_retry_after_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            account.extensionId,
            account.identity.accountId,
            bindJson(account.identity),
            account.credential,
            bindText(account.cursor),
            bindInstant(account.lastPolledAt),
            bindInstant(account.nextPollAt),
            bindInteger(account.pollIntervalMs),
            bindInstant(account.disabledAt),
            bindText(account.disabledReason),
            bindText(account.credentialError),
            bindOptionalJson(account.lossWindows),
            bindInstant(account.refreshRetryAfterAt),
            toEpoch(this.#clock.now()),
          );
      } catch (error) {
        if (
          !isUniqueViolationOn(
            error,
            'silo_accounts.extension_id, silo_accounts.identity_account',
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

  async listSiloAccounts(): Promise<SiloAccountRecord[]> {
    return this.#all('SELECT * FROM silo_accounts ORDER BY rowid').map(toSiloAccount);
  }

  async updateSiloAccount(account: SiloAccountRecord): Promise<void> {
    await this.#write(() => {
      const result = this.#db
        .prepare(
          `UPDATE silo_accounts SET
             extension_id = ?, identity_account = ?, identity_json = ?,
             credential = ?, cursor = ?, last_polled_at = ?, next_poll_at = ?,
             poll_interval_ms = ?, disabled_at = ?, disabled_reason = ?,
             credential_error = ?, loss_windows_json = ?, refresh_retry_after_at = ?
           WHERE id = ?`,
        )
        .run(
          account.extensionId,
          account.identity.accountId,
          bindJson(account.identity),
          account.credential,
          bindText(account.cursor),
          bindInstant(account.lastPolledAt),
          bindInstant(account.nextPollAt),
          bindInteger(account.pollIntervalMs),
          bindInstant(account.disabledAt),
          bindText(account.disabledReason),
          bindText(account.credentialError),
          bindOptionalJson(account.lossWindows),
          bindInstant(account.refreshRetryAfterAt),
          account.id,
        );
      requireChanged(result, 'silo account', account.id);
    });
  }

  async markSiloAccountCredentialError(
    id: string,
    credential: string,
    error: string,
  ): Promise<boolean> {
    return this.#write(() => {
      const result = this.#db
        .prepare(
          `UPDATE silo_accounts SET credential_error = ?
            WHERE id = ? AND credential = ?`,
        )
        .run(error, id, credential);
      return typeof result.changes === 'number'
        ? result.changes > 0
        : Number(result.changes) > 0;
    });
  }

  // -- authors ---------------------------------------------------------------

  async createAuthor(author: NewAuthor): Promise<AuthorRecord> {
    return this.#write(() => {
      const id = this.#newId();
      const now = toEpoch(this.#clock.now());
      const refresh = normalizedAuthorRefreshState(author.refresh);
      try {
        this.#db
          .prepare(
            `INSERT INTO authors
               (id, extension_id, author_native_id, author_identity,
                display_name, handle, profile_url, avatar_url, avatar_version,
                last_refresh_attempt_at, last_refresh_success_at, next_refresh_at,
                refresh_failures, last_refresh_error, unavailable_at,
                created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            author.extensionId,
            author.authorNativeId,
            author.authorIdentity,
            bindText(author.displayName),
            bindText(author.handle),
            bindText(author.profileUrl),
            bindText(author.avatarUrl),
            author.avatarVersion ?? 0,
            bindInstant(refresh.lastAttemptAt),
            bindInstant(refresh.lastSuccessAt),
            bindInstant(refresh.nextDueAt),
            refresh.consecutiveFailures,
            bindText(refresh.lastError),
            bindInstant(refresh.unavailableAt),
            now,
            now,
          );
      } catch (error) {
        if (!isUniqueViolationOn(error, 'authors.extension_id, authors.author_native_id')) {
          throw error;
        }
        throw new UniqueViolationError(
          'author',
          `${author.extensionId} ${author.authorNativeId}`,
        );
      }
      return this.#must(this.#readAuthor(id), 'author', id);
    });
  }

  async getAuthor(id: string): Promise<AuthorRecord | undefined> {
    return this.#readAuthor(id);
  }

  async findAuthorByNativeId(
    extensionId: string,
    authorNativeId: string,
  ): Promise<AuthorRecord | undefined> {
    const row = this.#one(
      'SELECT * FROM authors WHERE extension_id = ? AND author_native_id = ?',
      extensionId,
      authorNativeId,
    );
    return row === undefined ? undefined : toAuthor(row);
  }

  async listAuthors(options: ListAuthorsOptions = {}): Promise<AuthorRecord[]> {
    const rows =
      options.extensionId === undefined
        ? this.#all('SELECT * FROM authors')
        : this.#all('SELECT * FROM authors WHERE extension_id = ?', options.extensionId);
    return rows.map(toAuthor).sort(compareAuthors);
  }

  async listInteractionsByAuthor(authorId: string): Promise<InteractionRecord[]> {
    return this.#all(
      'SELECT * FROM interactions WHERE author_id = ? ORDER BY rowid',
      authorId,
    ).map(toInteraction);
  }

  async authorHasLiveSourcePage(authorId: string): Promise<boolean> {
    const row = this.#one(
      `SELECT 1 AS present
         FROM interactions i
         JOIN source_pages p ON p.interaction_id = i.id
        WHERE i.author_id = ? AND p.state = 'live'
        LIMIT 1`,
      authorId,
    );
    return row !== undefined;
  }

  async advanceAuthorAvatarVersion(
    authorId: string,
    expectedVersion: number,
  ): Promise<AuthorRecord | undefined> {
    return this.#write(() => {
      const existing = this.#readAuthor(authorId);
      if (existing === undefined || existing.avatarVersion !== expectedVersion) {
        return undefined;
      }
      const now = toEpoch(this.#clock.now());
      const nextVersion = expectedVersion + 1;
      const result = this.#db
        .prepare(
          `UPDATE authors SET avatar_version = ?, updated_at = ?
            WHERE id = ? AND avatar_version = ?`,
        )
        .run(nextVersion, now, authorId, expectedVersion);
      if (changesOf(result) === 0) return undefined;
      this.#db
        .prepare(
          `UPDATE interactions SET avatar_version = ?, updated_at = ?
            WHERE author_id = ?
              AND EXISTS (
                SELECT 1 FROM source_pages
                 WHERE source_pages.interaction_id = interactions.id
                   AND source_pages.state = 'live'
              )`,
        )
        .run(nextVersion, now, authorId);
      return this.#readAuthor(authorId);
    });
  }

  async completeAuthorAvatar(
    authorId: string,
    version: number,
    url: string,
  ): Promise<boolean> {
    return this.#write(() => {
      const existing = this.#readAuthor(authorId);
      if (existing === undefined || existing.avatarVersion !== version) return false;
      const now = toEpoch(this.#clock.now());
      this.#db
        .prepare('UPDATE authors SET avatar_url = ?, updated_at = ? WHERE id = ?')
        .run(url, now, authorId);
      this.#db
        .prepare(
          `UPDATE interactions SET author_avatar_url = ?, avatar_version = ?, updated_at = ?
            WHERE author_id = ?
              AND EXISTS (
                SELECT 1 FROM source_pages
                 WHERE source_pages.interaction_id = interactions.id
                   AND source_pages.state = 'live'
              )`,
        )
        .run(url, version, now, authorId);
      return true;
    });
  }

  async applyAuthorProfile(
    authorId: string,
    profile: AuthorProfileValues,
  ): Promise<AuthorProfileApplication> {
    return this.#write(() => {
      const existing = this.#must(this.#readAuthor(authorId), 'author', authorId);
      const now = toEpoch(this.#clock.now());
      const authorChanged = !sameAuthorProfileValues(existing, profile);
      if (authorChanged) {
        this.#db
          .prepare(
            `UPDATE authors SET
               display_name = ?, handle = ?, profile_url = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            bindText(profile.displayName),
            bindText(profile.handle),
            bindText(profile.profileUrl),
            now,
            authorId,
          );
      }
      // Fan-out reaches exactly the live source pages of this author; a
      // tombstone and another author's page are outside the join.
      const live = this.#all(
        `SELECT i.* FROM interactions i
           JOIN source_pages p ON p.interaction_id = i.id
          WHERE i.author_id = ? AND p.state = 'live'
          ORDER BY i.rowid`,
        authorId,
      ).map(toInteraction);
      const updateSnapshot = this.#db.prepare(
        `UPDATE interactions SET
           author_display_name = ?, author_handle = ?, author_profile_url = ?, updated_at = ?
         WHERE id = ?`,
      );
      let interactionsUpdated = 0;
      for (const interaction of live) {
        if (
          interaction.authorDisplayName === profile.displayName &&
          interaction.authorHandle === profile.handle &&
          interaction.authorProfileUrl === profile.profileUrl
        ) {
          continue;
        }
        updateSnapshot.run(
          bindText(profile.displayName),
          bindText(profile.handle),
          bindText(profile.profileUrl),
          now,
          interaction.id,
        );
        interactionsUpdated += 1;
      }
      const author = authorChanged
        ? this.#must(this.#readAuthor(authorId), 'author', authorId)
        : existing;
      return {
        author,
        changed: authorChanged || interactionsUpdated > 0,
        interactionsUpdated,
      };
    });
  }

  async setAuthorRefreshState(
    authorId: string,
    refresh: AuthorRefreshState,
  ): Promise<AuthorRecord> {
    return this.#write(() => {
      this.#must(this.#readAuthor(authorId), 'author', authorId);
      const state = normalizedAuthorRefreshState(refresh);
      this.#db
        .prepare(
          `UPDATE authors SET
             last_refresh_attempt_at = ?, last_refresh_success_at = ?, next_refresh_at = ?,
             refresh_failures = ?, last_refresh_error = ?, unavailable_at = ?
           WHERE id = ?`,
        )
        .run(
          bindInstant(state.lastAttemptAt),
          bindInstant(state.lastSuccessAt),
          bindInstant(state.nextDueAt),
          state.consecutiveFailures,
          bindText(state.lastError),
          bindInstant(state.unavailableAt),
          authorId,
        );
      return this.#must(this.#readAuthor(authorId), 'author', authorId);
    });
  }

  async clearAuthorUnavailable(authorId: string, nextDueAt: Date): Promise<AuthorRecord> {
    return this.#write(() => {
      const existing = this.#must(this.#readAuthor(authorId), 'author', authorId);
      if (existing.refresh.unavailableAt === undefined) {
        return existing;
      }
      this.#db
        .prepare(
          `UPDATE authors SET
             next_refresh_at = ?, refresh_failures = 0,
             last_refresh_error = NULL, unavailable_at = NULL
           WHERE id = ?`,
        )
        .run(toEpoch(nextDueAt), authorId);
      return this.#must(this.#readAuthor(authorId), 'author', authorId);
    });
  }

  // -- interactions ----------------------------------------------------------

  async createInteraction(interaction: NewInteraction): Promise<InteractionRecord> {
    return this.#write(() => {
      const id = this.#newId();
      const now = toEpoch(this.#clock.now());
      if (interaction.authorId !== undefined && this.#readAuthor(interaction.authorId) === undefined) {
        throw new NoSuchRecordError('author', interaction.authorId);
      }
      try {
        this.#db
          .prepare(
            `INSERT INTO interactions
               (id, silo_account_id, silo_item_id, type, author_identity, author_id,
                author_display_name, author_handle, author_profile_url,
                author_avatar_url, avatar_version, body,
                silo_permalink, published_at, links_json, content_hash, created_at, updated_at,
                gone_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            interaction.siloAccountId,
            interaction.siloItemId,
            interaction.type,
            interaction.authorIdentity,
            bindText(interaction.authorId),
            bindText(interaction.authorDisplayName),
            bindText(interaction.authorHandle),
            bindText(interaction.authorProfileUrl),
            bindText(interaction.authorAvatarUrl),
            interaction.avatarVersion ?? 0,
            interaction.body,
            bindText(interaction.siloPermalink),
            toEpoch(interaction.publishedAt),
            bindJson(interaction.links),
            interaction.contentHash,
            now,
            now,
            interaction.goneAt === undefined ? null : toEpoch(interaction.goneAt),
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
      if (interaction.authorId !== undefined && this.#readAuthor(interaction.authorId) === undefined) {
        throw new NoSuchRecordError('author', interaction.authorId);
      }
      const result = this.#db
          .prepare(
            `UPDATE interactions SET
             silo_account_id = ?, silo_item_id = ?, type = ?, author_identity = ?, author_id = ?,
             author_display_name = ?, author_handle = ?, author_profile_url = ?,
             author_avatar_url = ?, avatar_version = ?, body = ?, silo_permalink = ?,
             published_at = ?, links_json = ?, content_hash = ?,
             updated_at = ?, gone_at = ?
           WHERE id = ?`,
        )
        .run(
          interaction.siloAccountId,
          interaction.siloItemId,
          interaction.type,
          interaction.authorIdentity,
          bindText(interaction.authorId),
          bindText(interaction.authorDisplayName),
          bindText(interaction.authorHandle),
          bindText(interaction.authorProfileUrl),
          bindText(interaction.authorAvatarUrl),
          interaction.avatarVersion,
          interaction.body,
          bindText(interaction.siloPermalink),
          toEpoch(interaction.publishedAt),
          bindJson(interaction.links),
          interaction.contentHash,
          // The record's own `updatedAt` is the repository's to mint, matching
          // the in-memory implementation.
          toEpoch(this.#clock.now()),
          interaction.goneAt === undefined ? null : toEpoch(interaction.goneAt),
          interaction.id,
        );
      requireChanged(result, 'interaction', interaction.id);
    });
  }

  // -- silo posts ------------------------------------------------------------

  async createSiloPost(siloPost: NewSiloPost): Promise<SiloPostRecord> {
    return this.#write(() => {
      const id = this.#newId();
      const now = toEpoch(this.#clock.now());
      try {
        this.#db
          .prepare(
            `INSERT INTO silo_posts
               (id, silo_account_id, silo_item_id, author_identity,
                author_display_name, author_handle, author_profile_url, body,
                silo_permalink, published_at, links_json, content_hash,
                created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            siloPost.siloAccountId,
            siloPost.siloItemId,
            siloPost.authorIdentity,
            bindText(siloPost.authorDisplayName),
            bindText(siloPost.authorHandle),
            bindText(siloPost.authorProfileUrl),
            siloPost.body,
            bindText(siloPost.siloPermalink),
            toEpoch(siloPost.publishedAt),
            bindJson(siloPost.links),
            siloPost.contentHash,
            now,
            now,
          );
      } catch (error) {
        if (!isUniqueViolationOn(error, 'silo_posts.silo_account_id, silo_posts.silo_item_id')) {
          throw error;
        }
        throw new UniqueViolationError(
          'silo post for silo item',
          `${siloPost.siloAccountId} ${siloPost.siloItemId}`,
        );
      }
      return this.#must(this.#readSiloPost(id), 'silo post', id);
    });
  }

  async getSiloPost(id: string): Promise<SiloPostRecord | undefined> {
    return this.#readSiloPost(id);
  }

  async findSiloPostBySiloItem(
    siloAccountId: string,
    siloItemId: string,
  ): Promise<SiloPostRecord | undefined> {
    const row = this.#one(
      'SELECT * FROM silo_posts WHERE silo_account_id = ? AND silo_item_id = ?',
      siloAccountId,
      siloItemId,
    );
    return row === undefined ? undefined : toSiloPost(row);
  }

  async listSiloPosts(siloAccountId: string): Promise<SiloPostRecord[]> {
    return this.#all(
      'SELECT * FROM silo_posts WHERE silo_account_id = ? ORDER BY rowid',
      siloAccountId,
    ).map(toSiloPost);
  }

  async updateSiloPost(siloPost: SiloPostRecord): Promise<void> {
    await this.#write(() => {
      try {
        const result = this.#db
          .prepare(
            `UPDATE silo_posts SET
               silo_account_id = ?, silo_item_id = ?, author_identity = ?,
               author_display_name = ?, author_handle = ?, author_profile_url = ?,
               body = ?, silo_permalink = ?, published_at = ?, links_json = ?,
               content_hash = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            siloPost.siloAccountId,
            siloPost.siloItemId,
            siloPost.authorIdentity,
            bindText(siloPost.authorDisplayName),
            bindText(siloPost.authorHandle),
            bindText(siloPost.authorProfileUrl),
            siloPost.body,
            bindText(siloPost.siloPermalink),
            toEpoch(siloPost.publishedAt),
            bindJson(siloPost.links),
            siloPost.contentHash,
            toEpoch(this.#clock.now()),
            siloPost.id,
          );
        requireChanged(result, 'silo post', siloPost.id);
      } catch (error) {
        if (!isUniqueViolationOn(error, 'silo_posts.silo_account_id, silo_posts.silo_item_id')) {
          throw error;
        }
        throw new UniqueViolationError(
          'silo post for silo item',
          `${siloPost.siloAccountId} ${siloPost.siloItemId}`,
        );
      }
    });
  }

  // -- avatar jobs -----------------------------------------------------------

  async replaceAvatarJob(job: NewAvatarJob): Promise<AvatarJobRecord> {
    return this.#write(() => {
      if (this.#readAuthor(job.authorId) === undefined) {
        throw new NoSuchRecordError('author', job.authorId);
      }
      const id = this.#newId();
      const now = toEpoch(this.#clock.now());
      this.#db
        .prepare('DELETE FROM avatar_jobs WHERE author_id = ?')
        .run(job.authorId);
      this.#db
        .prepare(
          `INSERT INTO avatar_jobs
             (id, author_id, mode, descriptor, bytes_blob, media_type, content_hash,
              snapshot_version, attempts, last_error, next_attempt_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          job.authorId,
          job.mode,
          bindText(job.descriptor),
          bindBytes(job.bytes),
          bindText(job.mediaType),
          bindText(job.contentHash),
          job.snapshotVersion,
          job.attempts ?? 0,
          bindText(job.lastError),
          toEpoch(job.nextAttemptAt),
          now,
          now,
        );
      return this.#must(this.#readAvatarJobById(id), 'avatar job', id);
    });
  }

  async getAvatarJob(authorId: string): Promise<AvatarJobRecord | undefined> {
    const row = this.#one(
      'SELECT * FROM avatar_jobs WHERE author_id = ?',
      authorId,
    );
    return row === undefined ? undefined : toAvatarJob(row);
  }

  async listDueAvatarJobs(now: Date): Promise<AvatarJobRecord[]> {
    return this.#all(
      `SELECT * FROM avatar_jobs
        WHERE next_attempt_at <= ?
        ORDER BY next_attempt_at ASC, created_at ASC, id ASC`,
      toEpoch(now),
    ).map(toAvatarJob);
  }

  async listAllAvatarJobs(): Promise<AvatarJobRecord[]> {
    return this.#all(
      `SELECT * FROM avatar_jobs
        ORDER BY next_attempt_at ASC, created_at ASC, id ASC`,
    ).map(toAvatarJob);
  }

  async nextAvatarJobAt(): Promise<Date | undefined> {
    const row = this.#one('SELECT MIN(next_attempt_at) AS next FROM avatar_jobs');
    const value = row?.['next'];
    return typeof value === 'number' ? new Date(value) : undefined;
  }

  async updateAvatarJob(job: AvatarJobRecord): Promise<void> {
    await this.#write(() => {
      const result = this.#db
        .prepare(
          `UPDATE avatar_jobs SET
             author_id = ?, mode = ?, descriptor = ?, bytes_blob = ?, media_type = ?,
             content_hash = ?, snapshot_version = ?, attempts = ?, last_error = ?,
             next_attempt_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          job.authorId,
          job.mode,
          bindText(job.descriptor),
          bindBytes(job.bytes),
          bindText(job.mediaType),
          bindText(job.contentHash),
          job.snapshotVersion,
          job.attempts,
          bindText(job.lastError),
          toEpoch(job.nextAttemptAt),
          toEpoch(this.#clock.now()),
          job.id,
        );
      requireChanged(result, 'avatar job', job.id);
    });
  }

  async deleteAvatarJob(id: string): Promise<void> {
    await this.#write(() => {
      this.#db.prepare('DELETE FROM avatar_jobs WHERE id = ?').run(id);
    });
  }

  // -- source pages ----------------------------------------------------------

  async createSourcePage(page: NewSourcePage): Promise<SourcePageRecord> {
    const tombstoneCause = sourcePageTombstoneCause(page);
    return this.#write(() => {
      const id = this.#newId();
      const now = toEpoch(this.#clock.now());
      try {
        this.#db
          .prepare(
            `INSERT INTO source_pages
               (id, interaction_id, opaque_id, state, created_at, updated_at, tombstone_cause)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            page.interactionId,
            page.opaqueId,
            page.state,
            now,
            now,
            bindText(tombstoneCause),
          );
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

  async createSourcePageWithTargets(
    page: NewSourcePage,
    targetUrls: readonly string[],
  ): Promise<SourcePageWithTargets> {
    if (targetUrls.length === 0) {
      throw new Error('a source page requires at least one target');
    }
    const tombstoneCause = sourcePageTombstoneCause(page);
    return this.#write(() => {
      if (this.#readInteraction(page.interactionId) === undefined) {
        throw new NoSuchRecordError('interaction', page.interactionId);
      }
      const pageId = this.#newId();
      const now = toEpoch(this.#clock.now());
      try {
        this.#db
          .prepare(
            `INSERT INTO source_pages
               (id, interaction_id, opaque_id, state, created_at, updated_at, tombstone_cause)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            pageId,
            page.interactionId,
            page.opaqueId,
            page.state,
            now,
            now,
            bindText(tombstoneCause),
          );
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

      // A later target failing throws out of this transaction, rolling back
      // the page and every target row written before it.
      const insertTarget = this.#db.prepare(
        `INSERT INTO targets
           (id, source_page_id, target_url, state, attempts, last_attempt_at,
            endpoint, status_code, status_url, last_reason, last_error, next_attempt_at,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const targets: TargetRecord[] = [];
      for (const targetUrl of targetUrls) {
        const targetId = this.#newId();
        try {
          insertTarget.run(
            targetId,
            pageId,
            targetUrl,
            'unsent',
            0,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            now,
            now,
          );
        } catch (error) {
          if (!isUniqueViolationOn(error, 'targets.source_page_id, targets.target_url')) {
            throw error;
          }
          throw new UniqueViolationError('target', targetUrl);
        }
        targets.push(this.#must(this.#readTarget(targetId), 'target', targetId));
      }
      return {
        page: this.#must(this.#readSourcePage(pageId), 'source page', pageId),
        targets,
      };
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
    const tombstoneCause = sourcePageTombstoneCause(page);
    await this.#write(() => {
      const result = this.#db
        .prepare(
          `UPDATE source_pages SET
             interaction_id = ?, opaque_id = ?, state = ?, tombstone_cause = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          page.interactionId,
          page.opaqueId,
          page.state,
          bindText(tombstoneCause),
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
               (id, source_page_id, target_url, state, attempts, last_attempt_at,
                endpoint, status_code, status_url, last_reason, last_error, next_attempt_at,
                created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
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
             source_page_id = ?, target_url = ?, state = ?, attempts = ?,
             last_attempt_at = ?, endpoint = ?, status_code = ?, status_url = ?, last_reason = ?,
             last_error = ?, next_attempt_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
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

  async listPendingDeliveryTargets(): Promise<TargetRecord[]> {
    return this.#all(
      `SELECT * FROM targets
        WHERE state IN ('unsent', 'error')
        ORDER BY rowid`,
    ).map(toTarget);
  }

  // -- syndication mappings --------------------------------------------------

  async upsertSyndicationMapping(
    mapping: NewSyndicationMapping,
  ): Promise<SyndicationMappingRecord> {
    return this.#write(() => {
      const manual = mapping.manual === true;
      const discovered = mapping.discovered === true;
      if (!manual && !discovered) {
        throw new Error(
          `a syndication mapping must be claimed manually or by discovery: ${mapping.siloCopyUrl} -> ${mapping.ownSiteUrl}`,
        );
      }
      const existing = this.#one(
        'SELECT * FROM syndication_mappings WHERE silo_copy_url = ? AND own_site_url = ?',
        mapping.siloCopyUrl,
        mapping.ownSiteUrl,
      );
      if (existing !== undefined) {
        const record = toSyndicationMapping(existing);
        const next: SyndicationMappingRecord = {
          ...record,
          manual: record.manual || manual,
          discovered: record.discovered || discovered,
          updatedAt: this.#clock.now(),
        };
        this.#db
          .prepare(
            `UPDATE syndication_mappings
                SET manual = ?, discovered = ?, updated_at = ?
              WHERE id = ?`,
          )
          .run(
            bindBoolean(next.manual),
            bindBoolean(next.discovered),
            toEpoch(next.updatedAt),
            next.id,
          );
        return next;
      }
      const id = this.#newId();
      const now = this.#clock.now();
      this.#db
        .prepare(
          `INSERT INTO syndication_mappings
             (id, silo_copy_url, own_site_url, manual, discovered, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          mapping.siloCopyUrl,
          mapping.ownSiteUrl,
          bindBoolean(manual),
          bindBoolean(discovered),
          toEpoch(now),
          toEpoch(now),
        );
      return this.#must(this.#readSyndicationMapping(id), 'syndication mapping', id);
    });
  }

  async listSyndicationMappings(
    options: ListSyndicationMappingsOptions = {},
  ): Promise<SyndicationMappingRecord[]> {
    const where = options.activeOnly === true ? ' WHERE manual = 1 OR discovered = 1' : '';
    return this.#all(`SELECT * FROM syndication_mappings${where} ORDER BY rowid`).map(
      toSyndicationMapping,
    );
  }

  async syncDiscoveredSyndicationMappings(
    ownSiteUrl: string,
    siloCopyUrls: readonly string[],
  ): Promise<void> {
    await this.syncDiscoveredSyndicationMappingsBatch([{ ownSiteUrl, siloCopyUrls }]);
  }

  async syncDiscoveredSyndicationMappingsBatch(
    updates: readonly DiscoveredSyndicationUpdate[],
  ): Promise<void> {
    if (updates.length === 0) return;
    await this.#write(() => {
      const now = toEpoch(this.#clock.now());
      for (const update of updates) {
        this.#syncDiscoveredMappings(update.ownSiteUrl, update.siloCopyUrls, now);
      }
    });
  }

  #syncDiscoveredMappings(
    ownSiteUrl: string,
    siloCopyUrls: readonly string[],
    now: number,
  ): void {
    const wanted = [...new Set(siloCopyUrls)];
    const wantedSet = new Set(wanted);
    const existing = this.#all(
      'SELECT * FROM syndication_mappings WHERE own_site_url = ? ORDER BY rowid',
      ownSiteUrl,
    ).map(toSyndicationMapping);
    const present = new Set(existing.map((mapping) => mapping.siloCopyUrl));

    for (const mapping of existing) {
      const discovered = wantedSet.has(mapping.siloCopyUrl);
      if (mapping.discovered !== discovered) {
        this.#db
          .prepare(
            'UPDATE syndication_mappings SET discovered = ?, updated_at = ? WHERE id = ?',
          )
          .run(bindBoolean(discovered), now, mapping.id);
      }
    }
    for (const siloCopyUrl of wanted) {
      if (present.has(siloCopyUrl)) continue;
      this.#db
        .prepare(
          `INSERT INTO syndication_mappings
             (id, silo_copy_url, own_site_url, manual, discovered, created_at, updated_at)
           VALUES (?, ?, ?, 0, 1, ?, ?)`,
        )
        .run(this.#newId(), siloCopyUrl, ownSiteUrl, now, now);
    }
  }

  // -- discovery crawl state -------------------------------------------------

  async listCrawledPages(): Promise<CrawledPageRecord[]> {
    return this.#all('SELECT * FROM crawled_pages ORDER BY own_site_url').map(toCrawledPage);
  }

  async getCrawledPage(ownSiteUrl: string): Promise<CrawledPageRecord | undefined> {
    const row = this.#one('SELECT * FROM crawled_pages WHERE own_site_url = ?', ownSiteUrl);
    return row === undefined ? undefined : toCrawledPage(row);
  }

  async recordCrawledPages(pages: readonly CrawledPageRecord[]): Promise<void> {
    if (pages.length === 0) return;
    await this.#write(() => {
      const statement = this.#db.prepare(
        `INSERT INTO crawled_pages
           (own_site_url, has_syndication, feed_version, last_examined_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(own_site_url) DO UPDATE SET
           has_syndication = excluded.has_syndication,
           feed_version = excluded.feed_version,
           last_examined_at = excluded.last_examined_at`,
      );
      for (const page of pages) {
        statement.run(
          page.ownSiteUrl,
          bindBoolean(page.hasSyndication),
          bindText(page.feedVersion),
          toEpoch(page.lastExaminedAt),
        );
      }
    });
  }

  async getDiscoveryState(): Promise<DiscoveryStateRecord> {
    const row = this.#one('SELECT * FROM discovery_state WHERE id = 1');
    return row === undefined
      ? {}
      : { lastRunAt: optionalInstantAt(row, 'last_run_at') };
  }

  async recordDiscoveryRun(ranAt: Date): Promise<void> {
    await this.#write(() => {
      this.#db
        .prepare(
          `INSERT INTO discovery_state (id, last_run_at)
           VALUES (1, ?)
           ON CONFLICT(id) DO UPDATE SET last_run_at = excluded.last_run_at`,
        )
        .run(toEpoch(ranAt));
    });
  }

  // -- account blocklist -----------------------------------------------------

  async listBlocklistEntries(
    options: ListAccountBlocklistOptions = {},
  ): Promise<AccountBlocklistEntryRecord[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options.extensionId !== undefined) {
      clauses.push('extension_id = ?');
      params.push(options.extensionId);
    }
    if (options.channelKey !== undefined) {
      clauses.push('channel_key = ?');
      params.push(options.channelKey);
    }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
    return this.#all(`SELECT * FROM account_blocklist${where}`, ...params)
      .map(toAccountBlocklistEntry)
      .sort(compareAccountBlocklistEntries);
  }

  async addBlocklistEntry(key: BlocklistEntryKey): Promise<AddBlocklistEntryResult> {
    const { extensionId, channelKey } = key.scope;
    return this.#write(() => {
      const result = this.#db
        .prepare(
          `INSERT OR IGNORE INTO account_blocklist
             (extension_id, channel_key, author_identity, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(extensionId, channelKey, key.authorIdentity, toEpoch(this.#clock.now()));
      const row = this.#one(
        `SELECT * FROM account_blocklist
          WHERE extension_id = ? AND channel_key = ? AND author_identity = ?`,
        extensionId,
        channelKey,
        key.authorIdentity,
      );
      const entry = this.#must(
        row === undefined ? undefined : toAccountBlocklistEntry(row),
        'account blocklist entry',
        `${extensionId}:${channelKey} ${key.authorIdentity}`,
      );
      const created =
        typeof result.changes === 'number' ? result.changes > 0 : Number(result.changes) > 0;
      return { entry, created };
    });
  }

  async removeBlocklistEntry(key: BlocklistEntryKey): Promise<boolean> {
    const { extensionId, channelKey } = key.scope;
    return this.#write(() => {
      const result = this.#db
        .prepare(
          `DELETE FROM account_blocklist
            WHERE extension_id = ? AND channel_key = ? AND author_identity = ?`,
        )
        .run(extensionId, channelKey, key.authorIdentity);
      return typeof result.changes === 'number'
        ? result.changes > 0
        : Number(result.changes) > 0;
    });
  }

  async removeAllBlocklistEntriesForExtensionAuthor(
    extensionId: string,
    authorIdentity: string,
  ): Promise<AccountBlocklistEntryRecord[]> {
    return this.#write(() => {
      const removed = this.#all(
        `SELECT * FROM account_blocklist
          WHERE extension_id = ? AND author_identity = ?`,
        extensionId,
        authorIdentity,
      )
        .map(toAccountBlocklistEntry)
        .sort(compareAccountBlocklistEntries);
      if (removed.length > 0) {
        this.#db
          .prepare(
            `DELETE FROM account_blocklist
              WHERE extension_id = ? AND author_identity = ?`,
          )
          .run(extensionId, authorIdentity);
      }
      return removed;
    });
  }

  async isBlocklisted(key: BlocklistEntryKey): Promise<boolean> {
    const row = this.#one(
      `SELECT 1 AS present FROM account_blocklist
        WHERE extension_id = ? AND channel_key = ? AND author_identity = ?`,
      key.scope.extensionId,
      key.scope.channelKey,
      key.authorIdentity,
    );
    return row !== undefined;
  }

  async isBlocklistedIncludingExtensionWide(key: BlocklistEntryKey): Promise<boolean> {
    const row = this.#one(
      `SELECT 1 AS present FROM account_blocklist
        WHERE extension_id = ?
          AND (channel_key = ? OR channel_key = '*')
          AND author_identity = ?
        LIMIT 1`,
      key.scope.extensionId,
      key.scope.channelKey,
      key.authorIdentity,
    );
    return row !== undefined;
  }

  // -- extension registration ledger -----------------------------------------

  async listRegistrationLedgerEntries(
    options: ListRegistrationLedgerOptions = {},
  ): Promise<RegistrationLedgerEntryRecord[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options.extensionId !== undefined) {
      clauses.push('extension_id = ?');
      params.push(options.extensionId);
    }
    if (options.identityAccount !== undefined) {
      clauses.push('identity_account = ?');
      params.push(options.identityAccount);
    }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
    return this.#all(`SELECT * FROM extension_registration_ledger${where}`, ...params)
      .map(toRegistrationLedgerEntry)
      .sort(compareRegistrationLedgerEntries);
  }

  async getRegistrationLedgerEntry(
    key: RegistrationLedgerKey,
  ): Promise<RegistrationLedgerEntryRecord | undefined> {
    const row = this.#one(
      `SELECT * FROM extension_registration_ledger
        WHERE extension_id = ? AND identity_account = ? AND registration_key = ?`,
      key.extensionId,
      key.identityAccount,
      key.registrationKey,
    );
    return row === undefined ? undefined : toRegistrationLedgerEntry(row);
  }

  async addRegistrationLedgerEntry(
    key: RegistrationLedgerKey,
  ): Promise<RegistrationLedgerEntryRecord> {
    assertRecordableRegistrationKey(key.registrationKey);
    return this.#write(() => {
      this.#db
        .prepare(
          `INSERT OR IGNORE INTO extension_registration_ledger
             (extension_id, identity_account, registration_key, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(
          key.extensionId,
          key.identityAccount,
          key.registrationKey,
          toEpoch(this.#clock.now()),
        );
      const row = this.#one(
        `SELECT * FROM extension_registration_ledger
          WHERE extension_id = ? AND identity_account = ? AND registration_key = ?`,
        key.extensionId,
        key.identityAccount,
        key.registrationKey,
      );
      return this.#must(
        row === undefined ? undefined : toRegistrationLedgerEntry(row),
        'registration ledger entry',
        `${key.extensionId} ${key.identityAccount} ${key.registrationKey}`,
      );
    });
  }

  async removeRegistrationLedgerEntry(key: RegistrationLedgerKey): Promise<boolean> {
    return this.#write(() => {
      const result = this.#db
        .prepare(
          `DELETE FROM extension_registration_ledger
            WHERE extension_id = ? AND identity_account = ? AND registration_key = ?`,
        )
        .run(key.extensionId, key.identityAccount, key.registrationKey);
      return typeof result.changes === 'number'
        ? result.changes > 0
        : Number(result.changes) > 0;
    });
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

  #readSiloAccount(id: string): SiloAccountRecord | undefined {
    const row = this.#one('SELECT * FROM silo_accounts WHERE id = ?', id);
    return row === undefined ? undefined : toSiloAccount(row);
  }

  #readAuthor(id: string): AuthorRecord | undefined {
    const row = this.#one('SELECT * FROM authors WHERE id = ?', id);
    return row === undefined ? undefined : toAuthor(row);
  }

  #readInteraction(id: string): InteractionRecord | undefined {
    const row = this.#one('SELECT * FROM interactions WHERE id = ?', id);
    return row === undefined ? undefined : toInteraction(row);
  }

  #readSiloPost(id: string): SiloPostRecord | undefined {
    const row = this.#one('SELECT * FROM silo_posts WHERE id = ?', id);
    return row === undefined ? undefined : toSiloPost(row);
  }

  #readSourcePage(id: string): SourcePageRecord | undefined {
    const row = this.#one('SELECT * FROM source_pages WHERE id = ?', id);
    return row === undefined ? undefined : toSourcePage(row);
  }

  #readTarget(id: string): TargetRecord | undefined {
    const row = this.#one('SELECT * FROM targets WHERE id = ?', id);
    return row === undefined ? undefined : toTarget(row);
  }

  #readSyndicationMapping(id: string): SyndicationMappingRecord | undefined {
    const row = this.#one('SELECT * FROM syndication_mappings WHERE id = ?', id);
    return row === undefined ? undefined : toSyndicationMapping(row);
  }

  #readAvatarJobById(id: string): AvatarJobRecord | undefined {
    const row = this.#one('SELECT * FROM avatar_jobs WHERE id = ?', id);
    return row === undefined ? undefined : toAvatarJob(row);
  }

  /** A just-written record, which is absent only if the write did not land. */
  #must<T>(record: T | undefined, what: string, id: string): T {
    if (record === undefined) {
      throw new NoSuchRecordError(what, id);
    }
    return record;
  }

}

// -- rows to records ---------------------------------------------------------

/**
 * `identity_account` is derived from the identity object: it exists so the
 * uniqueness of one account per extension and silo identity is enforced by the
 * database.
 */
function toSiloAccount(row: Row): SiloAccountRecord {
  const lossWindows = lossWindowsAt(row, 'loss_windows_json');
  const refreshRetryAfterAt = optionalInstantAt(row, 'refresh_retry_after_at');
  return {
    id: textAt(row, 'id'),
    extensionId: textAt(row, 'extension_id'),
    identity: jsonAt<SiloIdentity>(row, 'identity_json'),
    credential: textAt(row, 'credential'),
    cursor: optionalTextAt(row, 'cursor'),
    lastPolledAt: optionalInstantAt(row, 'last_polled_at'),
    nextPollAt: optionalInstantAt(row, 'next_poll_at'),
    pollIntervalMs: optionalIntegerAt(row, 'poll_interval_ms'),
    disabledAt: optionalInstantAt(row, 'disabled_at'),
    disabledReason: optionalTextAt(row, 'disabled_reason'),
    credentialError: optionalTextAt(row, 'credential_error'),
    ...(refreshRetryAfterAt === undefined ? {} : { refreshRetryAfterAt }),
    ...(lossWindows === undefined ? {} : { lossWindows }),
    createdAt: instantAt(row, 'created_at'),
  };
}

function bindOptionalJson(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

/** Decode the extension-reported loss windows, refusing a malformed persisted value. */
function lossWindowsAt(row: Row, column: string): readonly LossWindow[] | undefined {
  const raw = optionalTextAt(row, column);
  if (raw === undefined) return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`column ${column} holds a loss-window list that is not an array`);
  }
  return parsed.map((entry: unknown): LossWindow => {
    try {
      return parseLossWindow(entry);
    } catch (error) {
      throw new Error(`column ${column} holds a malformed loss window`, { cause: error });
    }
  });
}

function toInteraction(row: Row): InteractionRecord {
  const authorDisplayName = optionalTextAt(row, 'author_display_name');
  const authorHandle = optionalTextAt(row, 'author_handle');
  const authorProfileUrl = optionalTextAt(row, 'author_profile_url');
  const authorAvatarUrl = optionalTextAt(row, 'author_avatar_url');
  const authorId = optionalTextAt(row, 'author_id');
  const goneAt = optionalInstantAt(row, 'gone_at');
  return {
    id: textAt(row, 'id'),
    siloAccountId: textAt(row, 'silo_account_id'),
    siloItemId: textAt(row, 'silo_item_id'),
    type: oneOfAt(row, 'type', INTERACTION_TYPES),
    authorIdentity: textAt(row, 'author_identity'),
    ...(authorId === undefined ? {} : { authorId }),
    ...(authorDisplayName === undefined ? {} : { authorDisplayName }),
    ...(authorHandle === undefined ? {} : { authorHandle }),
    ...(authorProfileUrl === undefined ? {} : { authorProfileUrl }),
    ...(authorAvatarUrl === undefined ? {} : { authorAvatarUrl }),
    ...(goneAt === undefined ? {} : { goneAt }),
    avatarVersion: integerAt(row, 'avatar_version'),
    body: textAt(row, 'body'),
    siloPermalink: optionalTextAt(row, 'silo_permalink'),
    publishedAt: instantAt(row, 'published_at'),
    links: jsonAt<LinkRef[]>(row, 'links_json'),
    contentHash: textAt(row, 'content_hash'),
    createdAt: instantAt(row, 'created_at'),
    updatedAt: instantAt(row, 'updated_at'),
  };
}

function toSiloPost(row: Row): SiloPostRecord {
  const authorDisplayName = optionalTextAt(row, 'author_display_name');
  const authorHandle = optionalTextAt(row, 'author_handle');
  const authorProfileUrl = optionalTextAt(row, 'author_profile_url');
  const siloPermalink = optionalTextAt(row, 'silo_permalink');
  return {
    id: textAt(row, 'id'),
    siloAccountId: textAt(row, 'silo_account_id'),
    siloItemId: textAt(row, 'silo_item_id'),
    authorIdentity: textAt(row, 'author_identity'),
    ...(authorDisplayName === undefined ? {} : { authorDisplayName }),
    ...(authorHandle === undefined ? {} : { authorHandle }),
    ...(authorProfileUrl === undefined ? {} : { authorProfileUrl }),
    body: textAt(row, 'body'),
    ...(siloPermalink === undefined ? {} : { siloPermalink }),
    publishedAt: instantAt(row, 'published_at'),
    links: jsonAt<LinkRef[]>(row, 'links_json'),
    contentHash: textAt(row, 'content_hash'),
    createdAt: instantAt(row, 'created_at'),
    updatedAt: instantAt(row, 'updated_at'),
  };
}

function toAuthor(row: Row): AuthorRecord {
  const displayName = optionalTextAt(row, 'display_name');
  const handle = optionalTextAt(row, 'handle');
  const profileUrl = optionalTextAt(row, 'profile_url');
  const avatarUrl = optionalTextAt(row, 'avatar_url');
  const lastAttemptAt = optionalInstantAt(row, 'last_refresh_attempt_at');
  const lastSuccessAt = optionalInstantAt(row, 'last_refresh_success_at');
  const nextDueAt = optionalInstantAt(row, 'next_refresh_at');
  const lastError = optionalTextAt(row, 'last_refresh_error');
  const unavailableAt = optionalInstantAt(row, 'unavailable_at');
  return {
    id: textAt(row, 'id'),
    extensionId: textAt(row, 'extension_id'),
    authorNativeId: textAt(row, 'author_native_id'),
    authorIdentity: textAt(row, 'author_identity'),
    ...(displayName === undefined ? {} : { displayName }),
    ...(handle === undefined ? {} : { handle }),
    ...(profileUrl === undefined ? {} : { profileUrl }),
    ...(avatarUrl === undefined ? {} : { avatarUrl }),
    avatarVersion: integerAt(row, 'avatar_version'),
    refresh: {
      ...(lastAttemptAt === undefined ? {} : { lastAttemptAt }),
      ...(lastSuccessAt === undefined ? {} : { lastSuccessAt }),
      ...(nextDueAt === undefined ? {} : { nextDueAt }),
      consecutiveFailures: integerAt(row, 'refresh_failures'),
      ...(lastError === undefined ? {} : { lastError }),
      ...(unavailableAt === undefined ? {} : { unavailableAt }),
    },
    createdAt: instantAt(row, 'created_at'),
    updatedAt: instantAt(row, 'updated_at'),
  };
}

function toAvatarJob(row: Row): AvatarJobRecord {
  const descriptor = optionalTextAt(row, 'descriptor');
  const bytes = optionalBytesAt(row, 'bytes_blob');
  const mediaType = optionalTextAt(row, 'media_type');
  const contentHash = optionalTextAt(row, 'content_hash');
  const lastError = optionalTextAt(row, 'last_error');
  return {
    id: textAt(row, 'id'),
    authorId: textAt(row, 'author_id'),
    mode: oneOfAt(row, 'mode', AVATAR_JOB_MODES),
    ...(descriptor === undefined ? {} : { descriptor }),
    ...(bytes === undefined ? {} : { bytes }),
    ...(mediaType === undefined ? {} : { mediaType: mediaType as AvatarJobRecord['mediaType'] }),
    ...(contentHash === undefined ? {} : { contentHash }),
    snapshotVersion: integerAt(row, 'snapshot_version'),
    attempts: integerAt(row, 'attempts'),
    ...(lastError === undefined ? {} : { lastError }),
    nextAttemptAt: instantAt(row, 'next_attempt_at'),
    createdAt: instantAt(row, 'created_at'),
    updatedAt: instantAt(row, 'updated_at'),
  };
}

function toSourcePage(row: Row): SourcePageRecord {
  const state = oneOfAt(row, 'state', SOURCE_PAGE_STATES);
  const storedCause = optionalTextAt(row, 'tombstone_cause');
  const tombstoneCause = sourcePageTombstoneCause({
    state,
    ...(storedCause === undefined
      ? {}
      : { tombstoneCause: storedCause as SourcePageTombstoneCause }),
  });
  return {
    id: textAt(row, 'id'),
    interactionId: textAt(row, 'interaction_id'),
    opaqueId: textAt(row, 'opaque_id'),
    state,
    ...(tombstoneCause === undefined ? {} : { tombstoneCause }),
    createdAt: instantAt(row, 'created_at'),
    updatedAt: instantAt(row, 'updated_at'),
  };
}

function toTarget(row: Row): TargetRecord {
  return {
    id: textAt(row, 'id'),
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

function toSyndicationMapping(row: Row): SyndicationMappingRecord {
  return {
    id: textAt(row, 'id'),
    siloCopyUrl: textAt(row, 'silo_copy_url'),
    ownSiteUrl: textAt(row, 'own_site_url'),
    manual: booleanAt(row, 'manual'),
    discovered: booleanAt(row, 'discovered'),
    createdAt: instantAt(row, 'created_at'),
    updatedAt: instantAt(row, 'updated_at'),
  };
}

function toCrawledPage(row: Row): CrawledPageRecord {
  const feedVersion = optionalTextAt(row, 'feed_version');
  return {
    ownSiteUrl: textAt(row, 'own_site_url'),
    hasSyndication: booleanAt(row, 'has_syndication'),
    ...(feedVersion === undefined ? {} : { feedVersion }),
    lastExaminedAt: instantAt(row, 'last_examined_at'),
  };
}

function toAccountBlocklistEntry(row: Row): AccountBlocklistEntryRecord {
  return {
    scope: {
      extensionId: textAt(row, 'extension_id'),
      channelKey: textAt(row, 'channel_key'),
    },
    authorIdentity: textAt(row, 'author_identity'),
    createdAt: instantAt(row, 'created_at'),
  };
}

function toRegistrationLedgerEntry(row: Row): RegistrationLedgerEntryRecord {
  return {
    extensionId: textAt(row, 'extension_id'),
    identityAccount: textAt(row, 'identity_account'),
    registrationKey: textAt(row, 'registration_key'),
    createdAt: instantAt(row, 'created_at'),
  };
}

// -- errors ------------------------------------------------------------------

/** True when SQLite refused the statement because `columns` is already taken. */
function isUniqueViolationOn(error: unknown, columns: string): boolean {
  return error instanceof Error && error.message.startsWith(`UNIQUE constraint failed: ${columns}`);
}

/** An update that matched no row named a record that is not there. */
function requireChanged(result: StatementResultingChanges, what: string, id: string): void {
  if (changesOf(result) === 0) {
    throw new NoSuchRecordError(what, id);
  }
}

function changesOf(result: StatementResultingChanges): number {
  return typeof result.changes === 'number' ? result.changes : Number(result.changes);
}
