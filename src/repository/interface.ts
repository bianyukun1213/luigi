import type { LinkRef, SiloIdentity } from '../extension/interface.ts';
import type { InteractionKind } from '../core/interaction-types.ts';

/**
 * All persistence goes through this interface (ADR-0004).
 *
 * The interface is asynchronous from the start even though an in-memory or
 * SQLite implementation could satisfy a synchronous signature, because moving to
 * a client/server database later would otherwise change every call site.
 *
 * Uniqueness constraints are part of the contract, not an implementation
 * detail: the pipeline relies on `(silo account, silo item id)` and
 * `(source page, target url)` being unique, on one source page per interaction,
 * and on a source page's opaque identifier being unique. Silently accepting a
 * second row is how a duplicate mention starts.
 */

export interface UserRecord {
  readonly id: string;
  /** The user's `me` URL, as returned by IndieAuth. */
  readonly meUrl: string;
  readonly createdAt: Date;
}

export interface OwnSiteRecord {
  readonly userId: string;
  readonly domain: string;
  readonly verifiedAt: Date;
}

export interface SiloAccountRecord {
  readonly id: string;
  readonly userId: string;
  readonly extensionId: string;
  /** Derived once, when the credential was connected. */
  readonly identity: SiloIdentity;
  /** Ciphertext in the shipped implementation; see ticket 07. */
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
  readonly createdAt: Date;
}

export interface InteractionRecord {
  readonly id: string;
  readonly userId: string;
  readonly siloAccountId: string;
  /** The extension's stable id for the silo item. Unique with the account. */
  readonly siloItemId: string;
  /** One of the six interaction types, or `own-post`. Never null: an item
   * classified as nothing gets no record at all (ADR-0008). */
  readonly kind: InteractionKind;
  readonly authorIdentity: string;
  readonly body: string;
  readonly siloUrl?: string;
  readonly publishedAt: Date;
  /** The links as the silo currently reports them. Drives rendering and targets. */
  readonly links: readonly LinkRef[];
  /** Over the fields that matter for re-sending. Drives resend. */
  readonly contentHash: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * The two states of a source page. Spelled as a list as well as a type so a
 * value coming back out of storage can be checked against the vocabulary
 * instead of cast to it.
 */
export const SOURCE_PAGE_STATES = ['live', 'tombstone'] as const;

export type SourcePageState = (typeof SOURCE_PAGE_STATES)[number];

export interface SourcePageRecord {
  readonly id: string;
  readonly userId: string;
  readonly interactionId: string;
  /** The permanent URL segment. Minted once; never derived. */
  readonly opaqueId: string;
  readonly state: SourcePageState;
  readonly createdAt: Date;
  readonly updatedAt: Date;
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
  readonly userId: string;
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
 * Inputs to `create*`. Internal ids and timestamps are the repository's to
 * mint, so nothing outside storage invents an identifier for a record; the one
 * identifier the core does own is the source page's public `opaqueId`.
 */
export type NewUser = Omit<UserRecord, 'id' | 'createdAt'>;
export type NewSiloAccount = Omit<SiloAccountRecord, 'id' | 'createdAt'>;
export type NewInteraction = Omit<InteractionRecord, 'id' | 'createdAt' | 'updatedAt'>;
export type NewSourcePage = Omit<SourcePageRecord, 'id' | 'createdAt' | 'updatedAt'>;
export type NewTarget = Omit<TargetRecord, 'id' | 'createdAt' | 'updatedAt'>;

export interface Repository {
  // Users and the domains they have proven they own.
  createUser(user: NewUser): Promise<UserRecord>;
  getUser(id: string): Promise<UserRecord | undefined>;
  addOwnSite(userId: string, domain: string, verifiedAt: Date): Promise<OwnSiteRecord>;
  listOwnSites(userId: string): Promise<OwnSiteRecord[]>;
  removeOwnSite(userId: string, domain: string): Promise<void>;

  // Silo accounts.
  createSiloAccount(account: NewSiloAccount): Promise<SiloAccountRecord>;
  getSiloAccount(id: string): Promise<SiloAccountRecord | undefined>;
  listSiloAccounts(userId?: string): Promise<SiloAccountRecord[]>;
  updateSiloAccount(account: SiloAccountRecord): Promise<void>;

  // Interactions.
  createInteraction(interaction: NewInteraction): Promise<InteractionRecord>;
  getInteraction(id: string): Promise<InteractionRecord | undefined>;
  findInteractionBySiloItem(
    siloAccountId: string,
    siloItemId: string,
  ): Promise<InteractionRecord | undefined>;
  listInteractions(siloAccountId: string): Promise<InteractionRecord[]>;
  updateInteraction(interaction: InteractionRecord): Promise<void>;

  // Source pages.
  createSourcePage(page: NewSourcePage): Promise<SourcePageRecord>;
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
}
