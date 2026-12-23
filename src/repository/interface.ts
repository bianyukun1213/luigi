import type { LinkRef, LossWindow, SiloIdentity } from '../extension/interface.ts';
import type { AvatarMediaType } from '../core/avatar.ts';
import type { AuthorProfileValues } from '../core/author-profile.ts';
import type { AuthorRefreshState } from '../core/author-refresh.ts';
import type { InteractionType } from '../core/interaction-types.ts';

/**
 * All persistence goes through this interface (ADR-0004).
 *
 * The interface is asynchronous from the start even though an in-memory or
 * SQLite implementation could satisfy a synchronous signature, because moving to
 * a client/server database later would otherwise change every call site.
 *
 * Uniqueness constraints are part of the contract, not an implementation
 * detail: the pipeline relies on `(extension, identity account)` being unique
 * globally, on `(silo account, silo item id)` and
 * `(source page, target url)` being unique, on one source page per interaction,
 * on a source page's opaque identifier being unique, and on one author per
 * `(extension, author native id)`. Silently accepting a second row is how a
 * duplicate mention starts.
 */

export interface SiloAccountRecord {
  readonly id: string;
  readonly extensionId: string;
  /** Derived once, when the credential was connected. */
  readonly identity: SiloIdentity;
  /** AES-256-GCM ciphertext under `LUIGI_ENCRYPTION_KEY`; never the plaintext. */
  readonly credential: string;
  /** The extension's native cursor, persisted verbatim and handed back unread. */
  readonly cursor?: string;
  readonly lastPolledAt?: Date;
  /**
   * When the next poll is due. Persisted rather than recomputed, so a restart
   * resumes the cadence that was already decided instead of starting a fresh
   * interval (ticket 04).
   *
   * Absent means "due now", which is what makes a newly connected account poll
   * promptly without the scheduler special-casing it.
   */
  readonly nextPollAt?: Date;
  /**
   * The cadence the policy last settled on, inside the extension's declared
   * bounds. Distinct from `nextPollAt`: this is the interval, that is the
   * interval plus jitter, applied to the moment the last poll finished.
   */
  readonly pollIntervalMs?: number;
  readonly disabledAt?: Date;
  /**
   * Why the account is disabled: the error the extension classified as
   * disabling, or that the CLI disconnected it. Present with `disabledAt`;
   * cleared when a fresh credential reconnects the account.
   */
  readonly disabledReason?: string;
  /**
   * The reason the stored credential could not be decrypted under the current
   * key. Present means the credential must be entered again: the account
   * stops being polled until a connect writes a fresh credential and clears it.
   */
  readonly credentialError?: string;
  /**
   * Earliest time this account may make another author refresh request, from a
   * `SiloError.retryAfterMs` hint the silo sent for this account. Absent or in
   * the past means no active provider-requested cooldown. Persisted so a restart
   * keeps honouring the provider's limit.
   */
  readonly refreshRetryAfterAt?: Date;
  /**
   * Periods of unrecoverable interaction loss reported by the extension and
   * merged by the poll pipeline. Kept on the account so the admin view can show
   * the gap after a restart as well as during the run that discovered it.
   */
  readonly lossWindows?: readonly LossWindow[];
  readonly createdAt: Date;
}

export interface InteractionRecord {
  readonly id: string;
  readonly siloAccountId: string;
  /** The extension's stable id for the silo item. Unique with the account. */
  readonly siloItemId: string;
  /** One of the six interaction types. Never null: an item classified as
   * nothing gets no record at all (ADR-0008), and a silo post has its own
   * record in `silo_posts`. */
  readonly type: InteractionType;
  readonly authorIdentity: string;
  /**
   * The shared author record this interaction belongs to, when the extension
   * supplied a stable author native id. Absent for extensions without one.
   * The interaction keeps its own rendered profile snapshot either way.
   */
  readonly authorId?: string;
  /** Presentation data captured with the interaction; undefined when absent or empty. */
  readonly authorDisplayName?: string;
  readonly authorHandle?: string;
  readonly authorProfileUrl?: string;
  /** Final public URL of the uploaded avatar; absent until an upload succeeds. */
  readonly authorAvatarUrl?: string;
  /**
   * Monotonic snapshot counter for avatar intent. A pending job records the
   * version it was created for; a completion for an older version is ignored.
   */
  readonly avatarVersion: number;
  readonly body: string;
  readonly siloPermalink?: string;
  readonly publishedAt: Date;
  /** The links as the silo currently reports them. Drives rendering and targets. */
  readonly links: readonly LinkRef[];
  /** Over the fields that matter for re-sending. Drives resend. */
  readonly contentHash: string;
  /**
   * When the silo reported this interaction's subject deleted before any
   * source page existed. A gone interaction keeps its record for operator
   * inspection but is skipped by later promotion attempts and never receives
   * a source page, target row or delivery.
   */
  readonly goneAt?: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * One of the user's posts on a silo, fetched because interactions on it can
 * become Webmentions. A silo post never has a source page, a shared author
 * record, an avatar job or a target.
 */
export interface SiloPostRecord {
  readonly id: string;
  readonly siloAccountId: string;
  readonly siloItemId: string;
  readonly authorIdentity: string;
  readonly authorDisplayName?: string;
  readonly authorHandle?: string;
  readonly authorProfileUrl?: string;
  readonly body: string;
  readonly siloPermalink?: string;
  readonly publishedAt: Date;
  readonly links: readonly LinkRef[];
  readonly contentHash: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * One durable author record: the latest observed profile of one silo author,
 * keyed within an extension by the extension's opaque author native id. Every
 * silo account of the extension shares the record, and it survives the
 * tombstoning of all of its source pages.
 *
 * The three text fields hold the latest observed values only; an absent value
 * means the page falls through display name, handle and author identity. The
 * avatar URL and version are the author's current uploaded avatar, copied into
 * every live interaction snapshot. `refresh` is the author refresh bookkeeping:
 * the last attempt and last success, the next due time, the consecutive
 * temporary-failure count with its last error, and the permanent-unavailable
 * mark. Refresh bookkeeping writes never move `updatedAt`, which stays the
 * last profile/avatar write time.
 */
export interface AuthorRecord {
  readonly id: string;
  readonly extensionId: string;
  /** Extension-supplied stable native id, unique within the extension. */
  readonly authorNativeId: string;
  /** The canonical comparable author identity derived from the native id. */
  readonly authorIdentity: string;
  readonly displayName?: string;
  readonly handle?: string;
  readonly profileUrl?: string;
  /** Final public URL of the uploaded avatar; kept when later observations omit a candidate. */
  readonly avatarUrl?: string;
  /**
   * Monotonic author avatar version. A pending avatar job records the version
   * it was created for; a completion for an older version is discarded.
   */
  readonly avatarVersion: number;
  /** Persisted author refresh state; `consecutiveFailures` is always present. */
  readonly refresh: AuthorRefreshState;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** The fields a caller supplies when recording a new author. */
export type NewAuthor = Omit<
  AuthorRecord,
  'id' | 'createdAt' | 'updatedAt' | 'avatarVersion' | 'refresh'
> & {
  readonly avatarVersion?: number;
  /** Starting refresh bookkeeping; omitted means a zero failure count and no schedule. */
  readonly refresh?: Partial<AuthorRefreshState>;
};

export interface ListAuthorsOptions {
  /** Return only authors recorded for this extension id. */
  readonly extensionId?: string;
}

/**
 * What one application of an observed author profile did. `author` is the
 * author record afterwards. `changed` is false when the author already held
 * these values and every live snapshot matched: nothing was written and no
 * timestamp advanced. `interactionsUpdated` counts the live interaction
 * snapshots rewritten.
 */
export interface AuthorProfileApplication {
  readonly author: AuthorRecord;
  readonly changed: boolean;
  readonly interactionsUpdated: number;
}

/**
 * The one author listing order both repositories share: extension id, then
 * author native id, all ascending by code unit.
 */
export function compareAuthors(
  left: Pick<AuthorRecord, 'extensionId' | 'authorNativeId'>,
  right: Pick<AuthorRecord, 'extensionId' | 'authorNativeId'>,
): number {
  return (
    compareText(left.extensionId, right.extensionId) ||
    compareText(left.authorNativeId, right.authorNativeId)
  );
}

/**
 * The two states of a source page. Spelled as a list as well as a type so a
 * value coming back out of storage can be checked against the vocabulary
 * instead of cast to it.
 */
export const SOURCE_PAGE_STATES = ['live', 'tombstone'] as const;

export type SourcePageState = (typeof SOURCE_PAGE_STATES)[number];

/**
 * The two origins of a tombstone. An automatic tombstone records that the
 * silo subject was observed deleted; an operator tombstone records the
 * deliberate one-page administrative action. Live pages carry no cause.
 */
export const SOURCE_PAGE_TOMBSTONE_CAUSES = ['silo-deleted', 'operator'] as const;

export type SourcePageTombstoneCause = (typeof SOURCE_PAGE_TOMBSTONE_CAUSES)[number];

/**
 * Validate the live/tombstone cause pairing and return the cause to store
 * (undefined for a live page). Both repositories call this before writing so
 * their rules match the schema's consistency constraint.
 */
export function sourcePageTombstoneCause(page: {
  readonly state: SourcePageState;
  readonly tombstoneCause?: SourcePageTombstoneCause;
}): SourcePageTombstoneCause | undefined {
  if (page.state === 'live') {
    if (page.tombstoneCause !== undefined) {
      throw new Error('a live source page has no tombstone cause');
    }
    return undefined;
  }
  if (
    page.tombstoneCause === undefined ||
    !(SOURCE_PAGE_TOMBSTONE_CAUSES as readonly string[]).includes(page.tombstoneCause)
  ) {
    throw new Error(
      `a tombstone source page requires a tombstone cause (${SOURCE_PAGE_TOMBSTONE_CAUSES.join(' or ')})`,
    );
  }
  return page.tombstoneCause;
}

export interface SourcePageRecord {
  readonly id: string;
  readonly interactionId: string;
  /** The permanent URL segment. Minted once; never derived. */
  readonly opaqueId: string;
  readonly state: SourcePageState;
  /** Present exactly when the page is a tombstone; read-only once decided. */
  readonly tombstoneCause?: SourcePageTombstoneCause;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** A source page together with the complete batch of first targets created with it. */
export interface SourcePageWithTargets {
  readonly page: SourcePageRecord;
  readonly targets: readonly TargetRecord[];
}

/**
 * The delivery vocabulary, spelled as a list as well as a type for the same
 * reason as the source page's. What each state means for a retry is the
 * delivery state machine's, in `src/delivery/delivery.ts`.
 */
export const DELIVERY_STATES = ['unsent', 'sent', 'skipped', 'failed', 'error'] as const;

export type DeliveryState = (typeof DELIVERY_STATES)[number];

export interface TargetRecord {
  readonly id: string;
  readonly sourcePageId: string;
  /** Byte-identical to the link the silo published. */
  readonly targetUrl: string;
  readonly state: DeliveryState;
  readonly attempts: number;
  readonly lastAttemptAt?: Date;
  readonly endpoint?: string;
  readonly statusCode?: number;
  readonly statusUrl?: string;
  /** Why the last attempt ended the way it did, in a closed vocabulary. */
  readonly lastReason?: string;
  readonly lastError?: string;
  /** Set when the state is `error`: the earliest time a retry is due. */
  readonly nextAttemptAt?: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * A syndication mapping: one silo copy and the user's own-site post it
 * syndicates.
 *
 * A mapping is active while at least one claim says so. `manual` is the
 * operator's hand import and stays until the operator changes it; `discovered`
 * is the latest reading of the own-site post and a later reading may retract
 * it. Keeping both claims on the one row is what makes a manual import and a
 * discovered mapping for the same pair one mapping rather than two, and what
 * keeps a manual mapping active when discovery no longer sees its link.
 */
export interface SyndicationMappingRecord {
  readonly id: string;
  /** The URL of the silo copy, byte-identical to what was stored. */
  readonly siloCopyUrl: string;
  /** The URL of the user's own-site post the copy syndicates, byte-identical. */
  readonly ownSiteUrl: string;
  readonly manual: boolean;
  readonly discovered: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** One claim on a mapping. At least one of `manual` and `discovered` is true. */
export interface NewSyndicationMapping {
  readonly siloCopyUrl: string;
  readonly ownSiteUrl: string;
  readonly manual?: boolean;
  readonly discovered?: boolean;
}

/**
 * The identity under which one channel's blocklist entries are stored: the
 * extension id plus the extension's stable native channel key. The extension
 * id keeps aliases distinct, and the native key may itself contain colons.
 */
export interface ChannelScope {
  readonly extensionId: string;
  readonly channelKey: string;
}

/** One canonical author identity denied in one channel scope: a blocklist row's key. */
export interface BlocklistEntryKey {
  readonly scope: ChannelScope;
  readonly authorIdentity: string;
}

/**
 * One stored account blocklist entry. It is independent of any silo account,
 * so it survives disconnecting or replacing the bot connection. The canonical
 * `<extensionId>:<channelKey>` spelling is a management-edge rendering of
 * `scope`, never stored alongside it.
 */
export interface AccountBlocklistEntryRecord extends BlocklistEntryKey {
  readonly createdAt: Date;
}

/** The result of an idempotent add: the stored row and whether this call wrote it. */
export interface AddBlocklistEntryResult {
  readonly entry: AccountBlocklistEntryRecord;
  readonly created: boolean;
}

export interface ListAccountBlocklistOptions {
  /** Return only entries for this extension id. */
  readonly extensionId?: string;
  /** Return only entries for this native channel key. */
  readonly channelKey?: string;
}

/**
 * One durable registration the core has successfully applied to an extension's
 * external state and must later remove when the extension stops desiring it.
 *
 * The registration key is opaque to the core and owned by the extension. The
 * identity account is the extension's stable identity for the registration
 * (for example, a bot's own user identity), so the record survives reconnecting
 * and replacing the credential and stays independent of the polling cursor. The
 * reserved fallback key `'default'` is always reasserted and is never recorded.
 */
export interface RegistrationLedgerKey {
  readonly extensionId: string;
  readonly identityAccount: string;
  readonly registrationKey: string;
}

/** One stored registration ledger row. */
export interface RegistrationLedgerEntryRecord extends RegistrationLedgerKey {
  readonly createdAt: Date;
}

export interface ListRegistrationLedgerOptions {
  /** Return only entries for this extension id. */
  readonly extensionId?: string;
  /** Return only entries for this stable identity account. */
  readonly identityAccount?: string;
}

/**
 * The one listing order both repositories share: extension id, then identity
 * account, then registration key, all ascending by code unit.
 */
export function compareRegistrationLedgerEntries(
  left: Pick<RegistrationLedgerEntryRecord, 'extensionId' | 'identityAccount' | 'registrationKey'>,
  right: Pick<RegistrationLedgerEntryRecord, 'extensionId' | 'identityAccount' | 'registrationKey'>,
): number {
  return (
    compareText(left.extensionId, right.extensionId) ||
    compareText(left.identityAccount, right.identityAccount) ||
    compareText(left.registrationKey, right.registrationKey)
  );
}

/**
 * The reserved fallback key is always reasserted and an empty key names no
 * registration; neither belongs in the durable ledger.
 */
export function assertRecordableRegistrationKey(registrationKey: string): void {
  if (registrationKey === '' || registrationKey === 'default') {
    throw new Error(
      `the registration ledger cannot record the ${registrationKey === '' ? 'empty' : 'reserved default'} key`,
    );
  }
}

/**
 * The one listing order both repositories share: extension id, then native
 * channel key, then author identity, all ascending by code unit.
 */
export function compareAccountBlocklistEntries(
  left: Pick<AccountBlocklistEntryRecord, 'scope' | 'authorIdentity'>,
  right: Pick<AccountBlocklistEntryRecord, 'scope' | 'authorIdentity'>,
): number {
  return (
    compareText(left.scope.extensionId, right.scope.extensionId) ||
    compareText(left.scope.channelKey, right.scope.channelKey) ||
    compareText(left.authorIdentity, right.authorIdentity)
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface ListSyndicationMappingsOptions {
  /** Return only mappings with a live claim (`manual` or `discovered`). */
  readonly activeOnly?: boolean;
}

/**
 * One discovery reading for one own-site post. Passing an empty `siloCopyUrls`
 * retracts the post's discovered claims; manual claims are untouched.
 */
export interface DiscoveredSyndicationUpdate {
  readonly ownSiteUrl: string;
  readonly siloCopyUrls: readonly string[];
}

/**
 * What the crawler last learned when it examined one own-site post.
 *
 * A page with `hasSyndication: false` is a negative result: the crawler fetched
 * it and found no syndication link, so a later run with an unchanged feed copy
 * does not fetch it again. Persisting this record keeps that promise across a
 * restart.
 */
export interface CrawledPageRecord {
  readonly ownSiteUrl: string;
  readonly hasSyndication: boolean;
  /**
   * The feed entry's update/publication stamp when this reading came from a
   * feed. A later run treats a changed stamp as a changed page even when the
   * previous reading was negative.
   */
  readonly feedVersion?: string;
  readonly lastExaminedAt: Date;
}

/** When discovery last completed a run. Absent means it has never run. */
export interface DiscoveryStateRecord {
  readonly lastRunAt?: Date;
}

export const AVATAR_JOB_MODES = ['download', 'upload'] as const;

export type AvatarJobMode = (typeof AVATAR_JOB_MODES)[number];

/**
 * One durable unit of pending avatar work for an author: either a descriptor
 * still to download, or validated bytes waiting to be uploaded. There is at
 * most one job per author.
 */
export interface AvatarJobRecord {
  readonly id: string;
  readonly authorId: string;
  readonly mode: AvatarJobMode;
  /** Download mode: an extension-owned, credential-free retry descriptor. */
  readonly descriptor?: string;
  /** Upload mode: the validated image bytes. */
  readonly bytes?: Uint8Array;
  readonly mediaType?: AvatarMediaType;
  /** Upload mode: SHA-256 hex digest of the pending bytes. */
  readonly contentHash?: string;
  readonly snapshotVersion: number;
  readonly attempts: number;
  readonly lastError?: string;
  readonly nextAttemptAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type NewAvatarJob = Omit<
  AvatarJobRecord,
  'id' | 'createdAt' | 'updatedAt' | 'attempts' | 'lastError'
> & { readonly attempts?: number; readonly lastError?: string };

/** Whether a mapping is currently used by target computation. */
export function isActiveSyndicationMapping(mapping: SyndicationMappingRecord): boolean {
  return mapping.manual || mapping.discovered;
}

/**
 * Inputs to `create*`. Internal ids and timestamps are the repository's to
 * mint, so nothing outside storage invents an identifier for a record; the one
 * identifier the core does own is the source page's public `opaqueId`.
 */
export type NewSiloAccount = Omit<SiloAccountRecord, 'id' | 'createdAt'>;
export type NewInteraction = Omit<
  InteractionRecord,
  'id' | 'createdAt' | 'updatedAt' | 'avatarVersion'
> & { readonly avatarVersion?: number };
export type NewSiloPost = Omit<SiloPostRecord, 'id' | 'createdAt' | 'updatedAt'>;
export type NewSourcePage = Omit<SourcePageRecord, 'id' | 'createdAt' | 'updatedAt'>;
export type NewTarget = Omit<TargetRecord, 'id' | 'createdAt' | 'updatedAt'>;

export interface Repository {
  // Silo accounts.
  createSiloAccount(account: NewSiloAccount): Promise<SiloAccountRecord>;
  getSiloAccount(id: string): Promise<SiloAccountRecord | undefined>;
  listSiloAccounts(): Promise<SiloAccountRecord[]>;
  updateSiloAccount(account: SiloAccountRecord): Promise<void>;
  /**
   * Record that a stored credential cannot be decrypted, only while the stored
   * ciphertext is still the one the failed attempt read. Returns whether the
   * row was changed; a reconnect that replaced it is left to its new owner.
   */
  markSiloAccountCredentialError(
    id: string,
    credential: string,
    error: string,
  ): Promise<boolean>;

  // Authors.
  /**
   * Insert a new author. Throws `UniqueViolationError` when
   * `(extensionId, authorNativeId)` is already recorded.
   */
  createAuthor(author: NewAuthor): Promise<AuthorRecord>;
  getAuthor(id: string): Promise<AuthorRecord | undefined>;
  findAuthorByNativeId(
    extensionId: string,
    authorNativeId: string,
  ): Promise<AuthorRecord | undefined>;
  /** Authors in `(extensionId, authorNativeId)` ascending order, optionally filtered. */
  listAuthors(options?: ListAuthorsOptions): Promise<AuthorRecord[]>;
  /** Every interaction that points at this author, in creation order. */
  listInteractionsByAuthor(authorId: string): Promise<InteractionRecord[]>;
  /**
   * Whether this author has at least one live source page for a recorded
   * interaction. Targetless interactions have no source page, and tombstoned
   * pages are not live, so neither counts.
   */
  authorHasLiveSourcePage(authorId: string): Promise<boolean>;
  /**
   * Advance an author's avatar version by one when it is still
   * `expectedVersion`, copying the new version into every live interaction
   * snapshot of that author. Tombstoned snapshots are left untouched. Returns
   * the updated author, or undefined when the author is gone or its version
   * moved on (in which case nothing is written).
   */
  advanceAuthorAvatarVersion(
    authorId: string,
    expectedVersion: number,
  ): Promise<AuthorRecord | undefined>;
  /**
   * Write the public URL of a completed avatar upload onto the author and on
   * every live interaction snapshot of that author, when the author's avatar
   * version is still `version`. Returns false and writes nothing for a stale
   * completion, a missing author or a version mismatch.
   */
  completeAuthorAvatar(authorId: string, version: number, url: string): Promise<boolean>;
  /**
   * Apply one observed author profile: replace the author's latest display
   * name, handle and profile URL, and copy the values into every live
   * interaction snapshot of that author. The read, the author write and the
   * fan-out are one serialized step, so two observations cannot leave the
   * author and its live pages on different versions. Absent values clear the
   * field on the author and on every live snapshot; avatar URL and avatar
   * version are untouched. Tombstoned interactions, other authors and
   * interactions without a live source page are not written. An unchanged
   * profile writes nothing and advances no timestamp. Throws
   * `NoSuchRecordError` when the author is gone.
   */
  applyAuthorProfile(
    authorId: string,
    profile: AuthorProfileValues,
  ): Promise<AuthorProfileApplication>;

  /**
   * Replace one author's refresh bookkeeping: last attempt, last success, next
   * due time, consecutive failure count with its last error, and the permanent
   * unavailable mark. Profile values, avatar state and `updatedAt` are
   * untouched. Optional fields left undefined are cleared. Throws
   * `NoSuchRecordError` when the author is gone.
   */
  setAuthorRefreshState(
    authorId: string,
    refresh: AuthorRefreshState,
  ): Promise<AuthorRecord>;
  /**
   * Clear an author's permanent-unavailable mark after a successful ordinary
   * observation (a poll item or a source-page refetch) and resume the
   * automatic schedule at `nextDueAt`; the failure count and last error clear
   * with the mark. When the author is not marked unavailable this is a no-op
   * that returns the record unchanged, so an ordinary observation never
   * postpones an already scheduled refresh. Throws `NoSuchRecordError` when
   * the author is gone.
   */
  clearAuthorUnavailable(authorId: string, nextDueAt: Date): Promise<AuthorRecord>;

  // Interactions.
  createInteraction(interaction: NewInteraction): Promise<InteractionRecord>;
  getInteraction(id: string): Promise<InteractionRecord | undefined>;
  findInteractionBySiloItem(
    siloAccountId: string,
    siloItemId: string,
  ): Promise<InteractionRecord | undefined>;
  listInteractions(siloAccountId: string): Promise<InteractionRecord[]>;
  updateInteraction(interaction: InteractionRecord): Promise<void>;

  // Silo posts.
  createSiloPost(siloPost: NewSiloPost): Promise<SiloPostRecord>;
  getSiloPost(id: string): Promise<SiloPostRecord | undefined>;
  findSiloPostBySiloItem(
    siloAccountId: string,
    siloItemId: string,
  ): Promise<SiloPostRecord | undefined>;
  listSiloPosts(siloAccountId: string): Promise<SiloPostRecord[]>;
  updateSiloPost(siloPost: SiloPostRecord): Promise<void>;

  // Avatar jobs.
  /** Remove any existing job for the author and insert this one with a new id. */
  replaceAvatarJob(job: NewAvatarJob): Promise<AvatarJobRecord>;
  getAvatarJob(authorId: string): Promise<AvatarJobRecord | undefined>;
  /** Jobs whose next attempt is due, ascending nextAttemptAt then createdAt and id. */
  listDueAvatarJobs(now: Date): Promise<AvatarJobRecord[]>;
  /**
   * Every queued avatar job ignoring `nextAttemptAt`, in the same ascending
   * nextAttemptAt, createdAt, and id order as the due list. Supports forced passes.
   */
  listAllAvatarJobs(): Promise<AvatarJobRecord[]>;
  /** The earliest next attempt across all jobs, or undefined when there are none. */
  nextAvatarJobAt(): Promise<Date | undefined>;
  /**
   * Update a job by id. Throws `NoSuchRecordError` when the id is gone, so a
   * stale worker cannot recreate or overwrite a newer job.
   */
  updateAvatarJob(job: AvatarJobRecord): Promise<void>;
  /** Delete by job id; deleting a job that is already gone is a no-op. */
  deleteAvatarJob(id: string): Promise<void>;

  // Source pages.
  createSourcePage(page: NewSourcePage): Promise<SourcePageRecord>;
  /**
   * Atomically create a live source page and its complete first batch of target
   * rows. Every target starts `unsent` with zero attempts. Target URLs must be
   * distinct, and the list must not be empty: a source page exists only with at
   * least one target. A failure leaves neither the page nor any target row.
   */
  createSourcePageWithTargets(
    page: NewSourcePage,
    targetUrls: readonly string[],
  ): Promise<SourcePageWithTargets>;
  getSourcePage(id: string): Promise<SourcePageRecord | undefined>;
  findSourcePageByInteraction(interactionId: string): Promise<SourcePageRecord | undefined>;
  findSourcePageByOpaqueId(opaqueId: string): Promise<SourcePageRecord | undefined>;
  updateSourcePage(page: SourcePageRecord): Promise<void>;

  // Targets.
  createTarget(target: NewTarget): Promise<TargetRecord>;
  getTarget(id: string): Promise<TargetRecord | undefined>;
  findTarget(sourcePageId: string, targetUrl: string): Promise<TargetRecord | undefined>;
  listTargets(sourcePageId: string): Promise<TargetRecord[]>;
  updateTarget(target: TargetRecord): Promise<void>;
  /**
   * Targets that should be attempted now: never attempted, or in `error` with a
   * retry that has come due. The retry policy that sets the time lives in the
   * delivery service; this is only the query.
   */
  listTargetsAwaitingDelivery(now: Date): Promise<TargetRecord[]>;
  /**
   * Every target still eligible for a delivery attempt, ignoring `nextAttemptAt`:
   * `unsent` and `error` targets in creation order. `sent`, `skipped` and
   * `failed` are never selected. Supports a forced full delivery pass.
   */
  listPendingDeliveryTargets(): Promise<TargetRecord[]>;

  // Syndication mappings.
  /**
   * Record a claim on `(siloCopyUrl, ownSiteUrl)`. The pair is unique: a second
   * claim (from either route) updates the one row by adding its claim, never a
   * second row. A retracted mapping is reactivated by a fresh claim.
   */
  upsertSyndicationMapping(mapping: NewSyndicationMapping): Promise<SyndicationMappingRecord>;
  listSyndicationMappings(
    options?: ListSyndicationMappingsOptions,
  ): Promise<SyndicationMappingRecord[]>;
  /**
   * Replace the discovered claims for one own-site post with `siloCopyUrls`:
   * each listed copy is an active discovered mapping, and a previously
   * discovered mapping for this post that is no longer listed loses only its
   * discovered claim. Records (and manual claims) are never deleted by this.
   */
  syncDiscoveredSyndicationMappings(
    ownSiteUrl: string,
    siloCopyUrls: readonly string[],
  ): Promise<void>;
  /** The batch form, applied atomically by one write transaction in SQLite. */
  syncDiscoveredSyndicationMappingsBatch(
    updates: readonly DiscoveredSyndicationUpdate[],
  ): Promise<void>;

  // Discovery crawl state.
  listCrawledPages(): Promise<CrawledPageRecord[]>;
  getCrawledPage(ownSiteUrl: string): Promise<CrawledPageRecord | undefined>;
  /** Insert or replace the crawler's reading for each supplied own-site post. */
  recordCrawledPages(pages: readonly CrawledPageRecord[]): Promise<void>;
  getDiscoveryState(): Promise<DiscoveryStateRecord>;
  /** Remember when a discovery run completed. */
  recordDiscoveryRun(ranAt: Date): Promise<void>;

  // Account blocklist.
  /**
   * Entries in `(extensionId, channelKey, authorIdentity)` ascending order,
   * optionally filtered by extension id and/or native channel key.
   */
  listBlocklistEntries(options?: ListAccountBlocklistOptions): Promise<AccountBlocklistEntryRecord[]>;
  /**
   * Atomically insert the entry, or return the existing row (with its
   * original createdAt) when the `(extensionId, channelKey, authorIdentity)`
   * tuple is already present. Adding is idempotent; `created` reports whether
   * this call inserted a new row. Account-control transitions use this
   * check-and-insert to report newly applied versus already-in-state from one
   * repository operation, with no separate read/write that could interleave.
   */
  addBlocklistEntry(key: BlocklistEntryKey): Promise<AddBlocklistEntryResult>;
  /** Remove the entry; the result is whether a row existed. */
  removeBlocklistEntry(key: BlocklistEntryKey): Promise<boolean>;
  /**
   * Atomically remove every entry of one extension for one exact author
   * identity: the extension-wide `*` entry and every per-channel entry, with
   * no other author, differently-cased identity or extension selected. Returns
   * the removed rows in listing order (empty when nothing matched). The
   * existence check and deletion are one serialized write / transaction, so a
   * concurrent write cannot interleave and leave a partial result.
   */
  removeAllBlocklistEntriesForExtensionAuthor(
    extensionId: string,
    authorIdentity: string,
  ): Promise<AccountBlocklistEntryRecord[]>;
  /** Whether the exact `(extensionId, channelKey, authorIdentity)` tuple is present. */
  isBlocklisted(key: BlocklistEntryKey): Promise<boolean>;
  /**
   * Whether a newly observed interaction in this channel scope is refused:
   * the exact `(extensionId, channelKey, authorIdentity)` tuple is present,
   * or an extension-wide entry `(extensionId, '*', authorIdentity)` exists
   * for the same extension. The author identity compare remains exact and
   * case-sensitive, and another extension id or another author never matches.
   * {@link isBlocklisted} stays the exact membership lookup.
   */
  isBlocklistedIncludingExtensionWide(key: BlocklistEntryKey): Promise<boolean>;

  // Extension registration ledger.
  /**
   * Durable records of successfully applied extension registrations, in
   * `(extensionId, identityAccount, registrationKey)` ascending order,
   * optionally filtered by extension id and/or stable identity account.
   */
  listRegistrationLedgerEntries(
    options?: ListRegistrationLedgerOptions,
  ): Promise<RegistrationLedgerEntryRecord[]>;
  /** The exact stored ledger row, or undefined when it is not recorded. */
  getRegistrationLedgerEntry(
    key: RegistrationLedgerKey,
  ): Promise<RegistrationLedgerEntryRecord | undefined>;
  /**
   * Record one successfully applied registration. Adding is idempotent: an
   * existing row keeps its original createdAt. The reserved key `'default'`
   * and an empty registration key are refused.
   */
  addRegistrationLedgerEntry(
    key: RegistrationLedgerKey,
  ): Promise<RegistrationLedgerEntryRecord>;
  /**
   * Remove one exact ledger row; the result is whether a row existed.
   * Removing an absent row is a no-op.
   */
  removeRegistrationLedgerEntry(key: RegistrationLedgerKey): Promise<boolean>;
}
