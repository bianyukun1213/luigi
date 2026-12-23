import { randomUUID } from 'node:crypto';

import type { Clock } from '../../../src/core/clock.ts';
import { systemClock } from '../../../src/core/clock.ts';
import {
  authorProfileFromSnapshot,
  authorProfileSnapshot,
  sameAuthorProfileText,
  sameAuthorProfileValues,
  withoutAuthorProfile,
  withoutAuthorProfileValues,
} from '../../../src/core/author-profile.ts';
import type { AuthorProfileValues } from '../../../src/core/author-profile.ts';
import { normalizedAuthorRefreshState } from '../../../src/core/author-refresh.ts';
import type { AuthorRefreshState } from '../../../src/core/author-refresh.ts';
import { NoSuchRecordError, UniqueViolationError } from '../../../src/repository/errors.ts';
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
  ListAccountBlocklistOptions,
  ListAuthorsOptions,
  ListRegistrationLedgerOptions,
  NewAvatarJob,
  NewAuthor,
  NewInteraction,
  NewSiloAccount,
  NewSiloPost,
  NewSourcePage,
  NewSyndicationMapping,
  NewTarget,
  InteractionRecord,
  ListSyndicationMappingsOptions,
  Repository,
  RegistrationLedgerEntryRecord,
  RegistrationLedgerKey,
  SiloAccountRecord,
  SiloPostRecord,
  SourcePageRecord,
  SourcePageWithTargets,
  SyndicationMappingRecord,
  TargetRecord,
} from '../../../src/repository/interface.ts';
import {
  assertRecordableRegistrationKey,
  compareAccountBlocklistEntries,
  compareAuthors,
  compareRegistrationLedgerEntries,
  isActiveSyndicationMapping,
  sourcePageTombstoneCause,
} from '../../../src/repository/interface.ts';

export interface InMemoryRepositoryOptions {
  readonly newId?: () => string;
  readonly clock?: Clock;
}

const SEP = '\u0000';

function copy<T>(value: T): T {
  return structuredClone(value);
}

function compareAvatarJobs(left: AvatarJobRecord, right: AvatarJobRecord): number {
  const byNext = left.nextAttemptAt.getTime() - right.nextAttemptAt.getTime();
  if (byNext !== 0) return byNext;
  const byCreated = left.createdAt.getTime() - right.createdAt.getTime();
  if (byCreated !== 0) return byCreated;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * The repository the pipeline's tests run against, with no database present.
 *
 * It enforces the same uniqueness constraints the SQLite schema does, so a test
 * that passes here is not passing because the fake was more forgiving.
 */
export class InMemoryRepository implements Repository {
  readonly #newId: () => string;
  readonly #clock: Clock;

  readonly #accounts = new Map<string, SiloAccountRecord>();
  readonly #authors = new Map<string, AuthorRecord>();
  readonly #interactions = new Map<string, InteractionRecord>();
  readonly #interactionBySiloItem = new Map<string, string>();
  readonly #siloPosts = new Map<string, SiloPostRecord>();
  readonly #siloPostBySiloItem = new Map<string, string>();
  readonly #avatarJobs = new Map<string, AvatarJobRecord>();
  readonly #avatarJobByAuthor = new Map<string, string>();
  readonly #sourcePages = new Map<string, SourcePageRecord>();
  readonly #sourcePageByInteraction = new Map<string, string>();
  readonly #sourcePageByOpaqueId = new Map<string, string>();
  readonly #targets = new Map<string, TargetRecord>();
  readonly #targetByUrl = new Map<string, string>();
  readonly #syndicationMappings = new Map<string, SyndicationMappingRecord>();
  readonly #syndicationMappingByPair = new Map<string, string>();
  readonly #crawledPages = new Map<string, CrawledPageRecord>();
  readonly #blocklistEntries = new Map<string, AccountBlocklistEntryRecord>();
  readonly #registrationLedger = new Map<string, RegistrationLedgerEntryRecord>();
  #discoveryState: DiscoveryStateRecord = {};

  constructor(options: InMemoryRepositoryOptions = {}) {
    this.#newId = options.newId ?? (() => randomUUID());
    this.#clock = options.clock ?? systemClock;
  }

  // -- silo accounts ---------------------------------------------------------

  async createSiloAccount(account: NewSiloAccount): Promise<SiloAccountRecord> {
    for (const existing of this.#accounts.values()) {
      if (
        existing.extensionId === account.extensionId &&
        existing.identity.accountId === account.identity.accountId
      ) {
        throw new UniqueViolationError(
          'silo account',
          `${account.extensionId} ${account.identity.accountId}`,
        );
      }
    }
    const record: SiloAccountRecord = { ...copy(account), id: this.#newId(), createdAt: this.#clock.now() };
    this.#accounts.set(record.id, record);
    return copy(record);
  }

  async getSiloAccount(id: string): Promise<SiloAccountRecord | undefined> {
    return this.#maybe(this.#accounts.get(id));
  }

  async listSiloAccounts(): Promise<SiloAccountRecord[]> {
    return [...this.#accounts.values()].map((account) => copy(account));
  }

  async updateSiloAccount(account: SiloAccountRecord): Promise<void> {
    this.#require(this.#accounts, account.id, 'silo account');
    this.#accounts.set(account.id, copy(account));
  }

  async markSiloAccountCredentialError(
    id: string,
    credential: string,
    error: string,
  ): Promise<boolean> {
    const current = this.#accounts.get(id);
    if (current === undefined || current.credential !== credential) return false;
    this.#accounts.set(id, copy({ ...current, credentialError: error }));
    return true;
  }

  // -- authors ---------------------------------------------------------------

  async createAuthor(author: NewAuthor): Promise<AuthorRecord> {
    for (const existing of this.#authors.values()) {
      if (
        existing.extensionId === author.extensionId &&
        existing.authorNativeId === author.authorNativeId
      ) {
        throw new UniqueViolationError(
          'author',
          `${author.extensionId} ${author.authorNativeId}`,
        );
      }
    }
    const now = this.#clock.now();
    const record: AuthorRecord = {
      ...copy(author),
      avatarVersion: author.avatarVersion ?? 0,
      refresh: normalizedAuthorRefreshState(author.refresh),
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
    };
    this.#authors.set(record.id, record);
    return copy(record);
  }

  async getAuthor(id: string): Promise<AuthorRecord | undefined> {
    return this.#maybe(this.#authors.get(id));
  }

  async findAuthorByNativeId(
    extensionId: string,
    authorNativeId: string,
  ): Promise<AuthorRecord | undefined> {
    for (const author of this.#authors.values()) {
      if (author.extensionId === extensionId && author.authorNativeId === authorNativeId) {
        return copy(author);
      }
    }
    return undefined;
  }

  async listAuthors(options: ListAuthorsOptions = {}): Promise<AuthorRecord[]> {
    return [...this.#authors.values()]
      .filter(
        (author) => options.extensionId === undefined || author.extensionId === options.extensionId,
      )
      .sort(compareAuthors)
      .map((author) => copy(author));
  }

  async listInteractionsByAuthor(authorId: string): Promise<InteractionRecord[]> {
    return [...this.#interactions.values()]
      .filter((interaction) => interaction.authorId === authorId)
      .map((interaction) => copy(interaction));
  }

  async authorHasLiveSourcePage(authorId: string): Promise<boolean> {
    for (const interaction of this.#interactions.values()) {
      if (interaction.authorId !== authorId) continue;
      if (this.#isLiveInteraction(interaction.id)) return true;
    }
    return false;
  }

  async advanceAuthorAvatarVersion(
    authorId: string,
    expectedVersion: number,
  ): Promise<AuthorRecord | undefined> {
    const author = this.#authors.get(authorId);
    if (author === undefined || author.avatarVersion !== expectedVersion) return undefined;
    const now = this.#clock.now();
    const nextVersion = expectedVersion + 1;
    const updated: AuthorRecord = { ...author, avatarVersion: nextVersion, updatedAt: now };
    this.#authors.set(authorId, updated);
    for (const interaction of this.#interactions.values()) {
      if (interaction.authorId !== authorId || !this.#isLiveInteraction(interaction.id)) continue;
      this.#interactions.set(interaction.id, {
        ...interaction,
        avatarVersion: nextVersion,
        updatedAt: now,
      });
    }
    return copy(updated);
  }

  async completeAuthorAvatar(authorId: string, version: number, url: string): Promise<boolean> {
    const author = this.#authors.get(authorId);
    if (author === undefined || author.avatarVersion !== version) return false;
    const now = this.#clock.now();
    this.#authors.set(authorId, { ...author, avatarUrl: url, updatedAt: now });
    for (const interaction of this.#interactions.values()) {
      if (interaction.authorId !== authorId || !this.#isLiveInteraction(interaction.id)) continue;
      this.#interactions.set(interaction.id, {
        ...interaction,
        authorAvatarUrl: url,
        avatarVersion: version,
        updatedAt: now,
      });
    }
    return true;
  }

  async applyAuthorProfile(
    authorId: string,
    profile: AuthorProfileValues,
  ): Promise<AuthorProfileApplication> {
    const existing = this.#authors.get(authorId);
    if (existing === undefined) {
      throw new NoSuchRecordError('author', authorId);
    }
    // Normalize to the exact shape both repositories read back: an explicitly
    // undefined key is the same as an absent one.
    const snapshot = authorProfileSnapshot(profile);
    const values = authorProfileFromSnapshot(snapshot);
    const now = this.#clock.now();
    const authorChanged = !sameAuthorProfileValues(existing, values);
    let author = existing;
    if (authorChanged) {
      author = { ...withoutAuthorProfileValues(existing), ...values, updatedAt: now };
      this.#authors.set(author.id, author);
    }
    let interactionsUpdated = 0;
    for (const [id, interaction] of this.#interactions) {
      if (interaction.authorId !== authorId) continue;
      if (sameAuthorProfileText(interaction, snapshot)) continue;
      const pageId = this.#sourcePageByInteraction.get(id);
      const page = pageId === undefined ? undefined : this.#sourcePages.get(pageId);
      if (page === undefined || page.state !== 'live') continue;
      const updated: InteractionRecord = {
        ...withoutAuthorProfile(interaction),
        ...snapshot,
        updatedAt: now,
      };
      this.#interactions.set(id, updated);
      interactionsUpdated += 1;
    }
    return {
      author: copy(author),
      changed: authorChanged || interactionsUpdated > 0,
      interactionsUpdated,
    };
  }

  async setAuthorRefreshState(
    authorId: string,
    refresh: AuthorRefreshState,
  ): Promise<AuthorRecord> {
    this.#require(this.#authors, authorId, 'author');
    const existing = this.#authors.get(authorId) as AuthorRecord;
    const updated: AuthorRecord = {
      ...existing,
      refresh: normalizedAuthorRefreshState(refresh),
    };
    this.#authors.set(authorId, updated);
    return copy(updated);
  }

  async clearAuthorUnavailable(authorId: string, nextDueAt: Date): Promise<AuthorRecord> {
    this.#require(this.#authors, authorId, 'author');
    const existing = this.#authors.get(authorId) as AuthorRecord;
    if (existing.refresh.unavailableAt === undefined) {
      return copy(existing);
    }
    const { unavailableAt, lastError, ...rest } = existing.refresh;
    void unavailableAt;
    void lastError;
    const updated: AuthorRecord = {
      ...existing,
      refresh: {
        ...rest,
        nextDueAt,
        consecutiveFailures: 0,
      },
    };
    this.#authors.set(authorId, updated);
    return copy(updated);
  }

  // -- interactions ----------------------------------------------------------

  async createInteraction(interaction: NewInteraction): Promise<InteractionRecord> {
    if (interaction.authorId !== undefined && !this.#authors.has(interaction.authorId)) {
      throw new NoSuchRecordError('author', interaction.authorId);
    }
    const key = interaction.siloAccountId + SEP + interaction.siloItemId;
    if (this.#interactionBySiloItem.has(key)) {
      throw new UniqueViolationError(
        'interaction for silo item',
        `${interaction.siloAccountId} ${interaction.siloItemId}`,
      );
    }
    const now = this.#clock.now();
    const record: InteractionRecord = {
      ...copy(interaction),
      avatarVersion: interaction.avatarVersion ?? 0,
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
    };
    this.#interactions.set(record.id, record);
    this.#interactionBySiloItem.set(key, record.id);
    return copy(record);
  }

  async getInteraction(id: string): Promise<InteractionRecord | undefined> {
    return this.#maybe(this.#interactions.get(id));
  }

  async findInteractionBySiloItem(
    siloAccountId: string,
    siloItemId: string,
  ): Promise<InteractionRecord | undefined> {
    const id = this.#interactionBySiloItem.get(siloAccountId + SEP + siloItemId);
    return id === undefined ? undefined : this.#maybe(this.#interactions.get(id));
  }

  async listInteractions(siloAccountId: string): Promise<InteractionRecord[]> {
    return [...this.#interactions.values()]
      .filter((interaction) => interaction.siloAccountId === siloAccountId)
      .map((interaction) => copy(interaction));
  }

  async updateInteraction(interaction: InteractionRecord): Promise<void> {
    this.#require(this.#interactions, interaction.id, 'interaction');
    if (interaction.authorId !== undefined && !this.#authors.has(interaction.authorId)) {
      throw new NoSuchRecordError('author', interaction.authorId);
    }
    const record: InteractionRecord = { ...copy(interaction), updatedAt: this.#clock.now() };
    this.#interactions.set(record.id, record);
  }

  // -- silo posts ------------------------------------------------------------

  async createSiloPost(siloPost: NewSiloPost): Promise<SiloPostRecord> {
    const key = siloPost.siloAccountId + SEP + siloPost.siloItemId;
    if (this.#siloPostBySiloItem.has(key)) {
      throw new UniqueViolationError(
        'silo post for silo item',
        `${siloPost.siloAccountId} ${siloPost.siloItemId}`,
      );
    }
    const now = this.#clock.now();
    const record: SiloPostRecord = {
      ...copy(siloPost),
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
    };
    this.#siloPosts.set(record.id, record);
    this.#siloPostBySiloItem.set(key, record.id);
    return copy(record);
  }

  async getSiloPost(id: string): Promise<SiloPostRecord | undefined> {
    return this.#maybe(this.#siloPosts.get(id));
  }

  async findSiloPostBySiloItem(
    siloAccountId: string,
    siloItemId: string,
  ): Promise<SiloPostRecord | undefined> {
    const id = this.#siloPostBySiloItem.get(siloAccountId + SEP + siloItemId);
    return id === undefined ? undefined : this.#maybe(this.#siloPosts.get(id));
  }

  async listSiloPosts(siloAccountId: string): Promise<SiloPostRecord[]> {
    return [...this.#siloPosts.values()]
      .filter((siloPost) => siloPost.siloAccountId === siloAccountId)
      .map((siloPost) => copy(siloPost));
  }

  async updateSiloPost(siloPost: SiloPostRecord): Promise<void> {
    this.#require(this.#siloPosts, siloPost.id, 'silo post');
    const existing = this.#siloPosts.get(siloPost.id) as SiloPostRecord;
    const oldKey = existing.siloAccountId + SEP + existing.siloItemId;
    const newKey = siloPost.siloAccountId + SEP + siloPost.siloItemId;
    const holder = this.#siloPostBySiloItem.get(newKey);
    if (holder !== undefined && holder !== siloPost.id) {
      throw new UniqueViolationError(
        'silo post for silo item',
        `${siloPost.siloAccountId} ${siloPost.siloItemId}`,
      );
    }
    if (oldKey !== newKey && this.#siloPostBySiloItem.get(oldKey) === siloPost.id) {
      this.#siloPostBySiloItem.delete(oldKey);
    }
    this.#siloPostBySiloItem.set(newKey, siloPost.id);
    this.#siloPosts.set(siloPost.id, { ...copy(siloPost), updatedAt: this.#clock.now() });
  }

  // -- avatar jobs -----------------------------------------------------------

  async replaceAvatarJob(job: NewAvatarJob): Promise<AvatarJobRecord> {
    if (!this.#authors.has(job.authorId)) {
      throw new NoSuchRecordError('author', job.authorId);
    }
    const previousId = this.#avatarJobByAuthor.get(job.authorId);
    if (previousId !== undefined) {
      this.#avatarJobs.delete(previousId);
      this.#avatarJobByAuthor.delete(job.authorId);
    }
    const now = this.#clock.now();
    const record: AvatarJobRecord = {
      id: this.#newId(),
      authorId: job.authorId,
      mode: job.mode,
      ...(job.descriptor === undefined ? {} : { descriptor: job.descriptor }),
      ...(job.bytes === undefined ? {} : { bytes: copy(job.bytes) }),
      ...(job.mediaType === undefined ? {} : { mediaType: job.mediaType }),
      ...(job.contentHash === undefined ? {} : { contentHash: job.contentHash }),
      snapshotVersion: job.snapshotVersion,
      attempts: job.attempts ?? 0,
      ...(job.lastError === undefined ? {} : { lastError: job.lastError }),
      nextAttemptAt: new Date(job.nextAttemptAt),
      createdAt: now,
      updatedAt: now,
    };
    this.#avatarJobs.set(record.id, record);
    this.#avatarJobByAuthor.set(record.authorId, record.id);
    return copy(record);
  }

  async getAvatarJob(authorId: string): Promise<AvatarJobRecord | undefined> {
    const id = this.#avatarJobByAuthor.get(authorId);
    return id === undefined ? undefined : this.#maybe(this.#avatarJobs.get(id));
  }

  async listDueAvatarJobs(now: Date): Promise<AvatarJobRecord[]> {
    const at = now.getTime();
    return [...this.#avatarJobs.values()]
      .filter((job) => job.nextAttemptAt.getTime() <= at)
      .sort(compareAvatarJobs)
      .map((job) => copy(job));
  }

  async listAllAvatarJobs(): Promise<AvatarJobRecord[]> {
    return [...this.#avatarJobs.values()]
      .sort(compareAvatarJobs)
      .map((job) => copy(job));
  }

  async nextAvatarJobAt(): Promise<Date | undefined> {
    let earliest: number | undefined;
    for (const job of this.#avatarJobs.values()) {
      const at = job.nextAttemptAt.getTime();
      if (earliest === undefined || at < earliest) earliest = at;
    }
    return earliest === undefined ? undefined : new Date(earliest);
  }

  async updateAvatarJob(job: AvatarJobRecord): Promise<void> {
    if (!this.#avatarJobs.has(job.id)) {
      throw new NoSuchRecordError('avatar job', job.id);
    }
    const existing = this.#avatarJobs.get(job.id) as AvatarJobRecord;
    const otherId = this.#avatarJobByAuthor.get(job.authorId);
    if (otherId !== undefined && otherId !== job.id) {
      throw new UniqueViolationError('avatar job for author', job.authorId);
    }
    if (existing.authorId !== job.authorId) {
      this.#avatarJobByAuthor.delete(existing.authorId);
    }
    const record: AvatarJobRecord = {
      ...copy(job),
      updatedAt: this.#clock.now(),
    };
    this.#avatarJobs.set(record.id, record);
    this.#avatarJobByAuthor.set(record.authorId, record.id);
  }

  async deleteAvatarJob(id: string): Promise<void> {
    const existing = this.#avatarJobs.get(id);
    if (existing === undefined) return;
    this.#avatarJobs.delete(id);
    if (this.#avatarJobByAuthor.get(existing.authorId) === id) {
      this.#avatarJobByAuthor.delete(existing.authorId);
    }
  }

  // -- source pages ----------------------------------------------------------

  async createSourcePage(page: NewSourcePage): Promise<SourcePageRecord> {
    const tombstoneCause = sourcePageTombstoneCause(page);
    if (this.#sourcePageByInteraction.has(page.interactionId)) {
      throw new UniqueViolationError('source page for interaction', page.interactionId);
    }
    if (this.#sourcePageByOpaqueId.has(page.opaqueId)) {
      throw new UniqueViolationError('source page at', page.opaqueId);
    }
    const now = this.#clock.now();
    const { tombstoneCause: _cause, ...withoutCause } = page;
    const record: SourcePageRecord = {
      ...copy(withoutCause),
      ...(tombstoneCause === undefined ? {} : { tombstoneCause }),
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
    };
    this.#sourcePages.set(record.id, record);
    this.#sourcePageByInteraction.set(record.interactionId, record.id);
    this.#sourcePageByOpaqueId.set(record.opaqueId, record.id);
    return copy(record);
  }

  async createSourcePageWithTargets(
    page: NewSourcePage,
    targetUrls: readonly string[],
  ): Promise<SourcePageWithTargets> {
    if (targetUrls.length === 0) {
      throw new Error('a source page requires at least one target');
    }
    const tombstoneCause = sourcePageTombstoneCause(page);
    if (!this.#interactions.has(page.interactionId)) {
      throw new NoSuchRecordError('interaction', page.interactionId);
    }
    if (this.#sourcePageByInteraction.has(page.interactionId)) {
      throw new UniqueViolationError('source page for interaction', page.interactionId);
    }
    if (this.#sourcePageByOpaqueId.has(page.opaqueId)) {
      throw new UniqueViolationError('source page at', page.opaqueId);
    }
    const seen = new Set<string>();
    for (const targetUrl of targetUrls) {
      if (seen.has(targetUrl)) {
        throw new UniqueViolationError('target', targetUrl);
      }
      seen.add(targetUrl);
    }

    // Every check has passed, so the writes below cannot fail partway.
    const now = this.#clock.now();
    const { tombstoneCause: _cause, ...withoutCause } = page;
    const record: SourcePageRecord = {
      ...copy(withoutCause),
      ...(tombstoneCause === undefined ? {} : { tombstoneCause }),
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
    };
    const targets = targetUrls.map((targetUrl): TargetRecord => ({
      id: this.#newId(),
      sourcePageId: record.id,
      targetUrl,
      state: 'unsent',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    }));

    this.#sourcePages.set(record.id, record);
    this.#sourcePageByInteraction.set(record.interactionId, record.id);
    this.#sourcePageByOpaqueId.set(record.opaqueId, record.id);
    for (const target of targets) {
      this.#targets.set(target.id, target);
      this.#targetByUrl.set(target.sourcePageId + SEP + target.targetUrl, target.id);
    }
    return { page: copy(record), targets: targets.map((target) => copy(target)) };
  }

  async getSourcePage(id: string): Promise<SourcePageRecord | undefined> {
    return this.#maybe(this.#sourcePages.get(id));
  }

  async findSourcePageByInteraction(interactionId: string): Promise<SourcePageRecord | undefined> {
    const id = this.#sourcePageByInteraction.get(interactionId);
    return id === undefined ? undefined : this.#maybe(this.#sourcePages.get(id));
  }

  async findSourcePageByOpaqueId(opaqueId: string): Promise<SourcePageRecord | undefined> {
    const id = this.#sourcePageByOpaqueId.get(opaqueId);
    return id === undefined ? undefined : this.#maybe(this.#sourcePages.get(id));
  }

  async updateSourcePage(page: SourcePageRecord): Promise<void> {
    const tombstoneCause = sourcePageTombstoneCause(page);
    this.#require(this.#sourcePages, page.id, 'source page');
    const { tombstoneCause: _cause, ...withoutCause } = page;
    this.#sourcePages.set(page.id, {
      ...copy(withoutCause),
      ...(tombstoneCause === undefined ? {} : { tombstoneCause }),
      updatedAt: this.#clock.now(),
    });
  }

  // -- targets ---------------------------------------------------------------

  async createTarget(target: NewTarget): Promise<TargetRecord> {
    const key = target.sourcePageId + SEP + target.targetUrl;
    if (this.#targetByUrl.has(key)) {
      throw new UniqueViolationError('target', target.targetUrl);
    }
    const now = this.#clock.now();
    const record: TargetRecord = {
      ...copy(target),
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
    };
    this.#targets.set(record.id, record);
    this.#targetByUrl.set(key, record.id);
    return copy(record);
  }

  async getTarget(id: string): Promise<TargetRecord | undefined> {
    return this.#maybe(this.#targets.get(id));
  }

  async findTarget(sourcePageId: string, targetUrl: string): Promise<TargetRecord | undefined> {
    const id = this.#targetByUrl.get(sourcePageId + SEP + targetUrl);
    return id === undefined ? undefined : this.#maybe(this.#targets.get(id));
  }

  async listTargets(sourcePageId: string): Promise<TargetRecord[]> {
    return [...this.#targets.values()]
      .filter((target) => target.sourcePageId === sourcePageId)
      .map((target) => copy(target));
  }

  async updateTarget(target: TargetRecord): Promise<void> {
    this.#require(this.#targets, target.id, 'target');
    this.#targets.set(target.id, { ...copy(target), updatedAt: this.#clock.now() });
  }

  async listTargetsAwaitingDelivery(now: Date): Promise<TargetRecord[]> {
    const at = now.getTime();
    return [...this.#targets.values()]
      .filter(
        (target) =>
          target.state === 'unsent' ||
          (target.state === 'error' &&
            (target.nextAttemptAt === undefined || target.nextAttemptAt.getTime() <= at)),
      )
      .map((target) => copy(target));
  }

  async listPendingDeliveryTargets(): Promise<TargetRecord[]> {
    return [...this.#targets.values()]
      .filter((target) => target.state === 'unsent' || target.state === 'error')
      .map((target) => copy(target));
  }

  // -- syndication mappings --------------------------------------------------

  async upsertSyndicationMapping(
    mapping: NewSyndicationMapping,
  ): Promise<SyndicationMappingRecord> {
    const manual = mapping.manual === true;
    const discovered = mapping.discovered === true;
    if (!manual && !discovered) {
      throw new Error(
        `a syndication mapping must be claimed manually or by discovery: ${mapping.siloCopyUrl} -> ${mapping.ownSiteUrl}`,
      );
    }
    const key = mapping.siloCopyUrl + SEP + mapping.ownSiteUrl;
    const existingId = this.#syndicationMappingByPair.get(key);
    if (existingId !== undefined) {
      const existing = this.#syndicationMappings.get(existingId);
      if (existing === undefined) {
        throw new Error(`syndication mapping index is inconsistent for ${mapping.siloCopyUrl}`);
      }
      const next: SyndicationMappingRecord = {
        ...existing,
        manual: existing.manual || manual,
        discovered: existing.discovered || discovered,
        updatedAt: this.#clock.now(),
      };
      this.#syndicationMappings.set(next.id, next);
      return copy(next);
    }
    const now = this.#clock.now();
    const record: SyndicationMappingRecord = {
      id: this.#newId(),
      siloCopyUrl: mapping.siloCopyUrl,
      ownSiteUrl: mapping.ownSiteUrl,
      manual,
      discovered,
      createdAt: now,
      updatedAt: now,
    };
    this.#syndicationMappings.set(record.id, record);
    this.#syndicationMappingByPair.set(key, record.id);
    return copy(record);
  }

  async listSyndicationMappings(
    options: ListSyndicationMappingsOptions = {},
  ): Promise<SyndicationMappingRecord[]> {
    return [...this.#syndicationMappings.values()]
      .filter((mapping) => options.activeOnly !== true || isActiveSyndicationMapping(mapping))
      .map((mapping) => copy(mapping));
  }

  async syncDiscoveredSyndicationMappings(
    ownSiteUrl: string,
    siloCopyUrls: readonly string[],
  ): Promise<void> {
    this.#syncDiscoveredMappings(ownSiteUrl, siloCopyUrls);
  }

  async syncDiscoveredSyndicationMappingsBatch(
    updates: readonly DiscoveredSyndicationUpdate[],
  ): Promise<void> {
    for (const update of updates) {
      this.#syncDiscoveredMappings(update.ownSiteUrl, update.siloCopyUrls);
    }
  }

  #syncDiscoveredMappings(ownSiteUrl: string, siloCopyUrls: readonly string[]): void {
    const wanted = [...new Set(siloCopyUrls)];
    const wantedSet = new Set(wanted);
    const now = this.#clock.now();
    const forPost = [...this.#syndicationMappings.values()].filter(
      (mapping) => mapping.ownSiteUrl === ownSiteUrl,
    );
    const present = new Set(forPost.map((mapping) => mapping.siloCopyUrl));

    // Compute every change before committing any, so a failure leaves no
    // partial discovery read in the in-memory store either.
    const updates: SyndicationMappingRecord[] = [];
    for (const mapping of forPost) {
      const discovered = wantedSet.has(mapping.siloCopyUrl);
      if (mapping.discovered !== discovered) {
        updates.push({ ...mapping, discovered, updatedAt: now });
      }
    }
    const additions: SyndicationMappingRecord[] = wanted
      .filter((siloCopyUrl) => !present.has(siloCopyUrl))
      .map((siloCopyUrl) => ({
        id: this.#newId(),
        siloCopyUrl,
        ownSiteUrl,
        manual: false,
        discovered: true,
        createdAt: now,
        updatedAt: now,
      }));

    for (const record of updates) {
      this.#syndicationMappings.set(record.id, record);
    }
    for (const record of additions) {
      this.#syndicationMappings.set(record.id, record);
      this.#syndicationMappingByPair.set(record.siloCopyUrl + SEP + record.ownSiteUrl, record.id);
    }
  }

  // -- discovery crawl state -------------------------------------------------

  async listCrawledPages(): Promise<CrawledPageRecord[]> {
    return [...this.#crawledPages.values()]
      .map((page) => copy(page))
      .sort((left, right) =>
        left.ownSiteUrl < right.ownSiteUrl ? -1 : left.ownSiteUrl > right.ownSiteUrl ? 1 : 0,
      );
  }

  async getCrawledPage(ownSiteUrl: string): Promise<CrawledPageRecord | undefined> {
    return this.#maybe(this.#crawledPages.get(ownSiteUrl));
  }

  async recordCrawledPages(pages: readonly CrawledPageRecord[]): Promise<void> {
    for (const page of pages) {
      this.#crawledPages.set(page.ownSiteUrl, copy(page));
    }
  }

  async getDiscoveryState(): Promise<DiscoveryStateRecord> {
    return copy(this.#discoveryState);
  }

  async recordDiscoveryRun(ranAt: Date): Promise<void> {
    this.#discoveryState = { lastRunAt: new Date(ranAt) };
  }

  // -- account blocklist -----------------------------------------------------

  async listBlocklistEntries(
    options: ListAccountBlocklistOptions = {},
  ): Promise<AccountBlocklistEntryRecord[]> {
    return [...this.#blocklistEntries.values()]
      .filter(
        (entry) =>
          (options.extensionId === undefined ||
            entry.scope.extensionId === options.extensionId) &&
          (options.channelKey === undefined || entry.scope.channelKey === options.channelKey),
      )
      .sort(compareAccountBlocklistEntries)
      .map((entry) => copy(entry));
  }

  async addBlocklistEntry(key: BlocklistEntryKey): Promise<AddBlocklistEntryResult> {
    const mapKey = this.#blocklistKey(key);
    const existing = this.#blocklistEntries.get(mapKey);
    if (existing !== undefined) {
      return { entry: copy(existing), created: false };
    }
    const record: AccountBlocklistEntryRecord = {
      scope: { ...key.scope },
      authorIdentity: key.authorIdentity,
      createdAt: this.#clock.now(),
    };
    this.#blocklistEntries.set(mapKey, record);
    return { entry: copy(record), created: true };
  }

  async removeBlocklistEntry(key: BlocklistEntryKey): Promise<boolean> {
    return this.#blocklistEntries.delete(this.#blocklistKey(key));
  }

  async removeAllBlocklistEntriesForExtensionAuthor(
    extensionId: string,
    authorIdentity: string,
  ): Promise<AccountBlocklistEntryRecord[]> {
    const removed = [...this.#blocklistEntries.values()]
      .filter(
        (entry) =>
          entry.scope.extensionId === extensionId &&
          entry.authorIdentity === authorIdentity,
      )
      .sort(compareAccountBlocklistEntries)
      .map((entry) => copy(entry));
    for (const entry of removed) {
      this.#blocklistEntries.delete(this.#blocklistKey(entry));
    }
    return removed;
  }

  async isBlocklisted(key: BlocklistEntryKey): Promise<boolean> {
    return this.#blocklistEntries.has(this.#blocklistKey(key));
  }

  async isBlocklistedIncludingExtensionWide(key: BlocklistEntryKey): Promise<boolean> {
    if (this.#blocklistEntries.has(this.#blocklistKey(key))) return true;
    return this.#blocklistEntries.has(
      this.#blocklistKey({
        scope: { extensionId: key.scope.extensionId, channelKey: '*' },
        authorIdentity: key.authorIdentity,
      }),
    );
  }

  #blocklistKey(key: BlocklistEntryKey): string {
    return [key.scope.extensionId, key.scope.channelKey, key.authorIdentity].join(SEP);
  }

  // -- extension registration ledger -----------------------------------------

  async listRegistrationLedgerEntries(
    options: ListRegistrationLedgerOptions = {},
  ): Promise<RegistrationLedgerEntryRecord[]> {
    return [...this.#registrationLedger.values()]
      .filter(
        (entry) =>
          (options.extensionId === undefined || entry.extensionId === options.extensionId) &&
          (options.identityAccount === undefined ||
            entry.identityAccount === options.identityAccount),
      )
      .sort(compareRegistrationLedgerEntries)
      .map((entry) => copy(entry));
  }

  async getRegistrationLedgerEntry(
    key: RegistrationLedgerKey,
  ): Promise<RegistrationLedgerEntryRecord | undefined> {
    return this.#maybe(this.#registrationLedger.get(this.#registrationLedgerKey(key)));
  }

  async addRegistrationLedgerEntry(
    key: RegistrationLedgerKey,
  ): Promise<RegistrationLedgerEntryRecord> {
    assertRecordableRegistrationKey(key.registrationKey);
    const mapKey = this.#registrationLedgerKey(key);
    const existing = this.#registrationLedger.get(mapKey);
    if (existing !== undefined) {
      return copy(existing);
    }
    const record: RegistrationLedgerEntryRecord = {
      extensionId: key.extensionId,
      identityAccount: key.identityAccount,
      registrationKey: key.registrationKey,
      createdAt: this.#clock.now(),
    };
    this.#registrationLedger.set(mapKey, record);
    return copy(record);
  }

  async removeRegistrationLedgerEntry(key: RegistrationLedgerKey): Promise<boolean> {
    return this.#registrationLedger.delete(this.#registrationLedgerKey(key));
  }

  #registrationLedgerKey(key: RegistrationLedgerKey): string {
    return [key.extensionId, key.identityAccount, key.registrationKey].join(SEP);
  }

  // -- internals -------------------------------------------------------------

  #isLiveInteraction(interactionId: string): boolean {
    const pageId = this.#sourcePageByInteraction.get(interactionId);
    return pageId !== undefined && this.#sourcePages.get(pageId)?.state === 'live';
  }

  #maybe<T>(record: T | undefined): T | undefined {
    return record === undefined ? undefined : copy(record);
  }

  #require<T>(store: Map<string, T>, id: string, what: string): void {
    if (!store.has(id)) {
      throw new NoSuchRecordError(what, id);
    }
  }

}
