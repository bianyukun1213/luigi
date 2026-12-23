import type { DeliveryRunOptions, DeliveryRunSummary } from '../delivery/delivery.ts';
import { DeliveryService, clearedAttemptFields } from '../delivery/delivery.ts';
import type { DeliveryTransport } from '../delivery/transport.ts';
import type {
  AccountControlOutcome,
  AccountControlRequest,
  AccountStatus,
  AccountStatusRequest,
  AuthorAvatar,
  ConfiguredReplyRequest,
  ExtensionContext,
  Fetched,
  FetchStreamEntry,
  LossWindow,
  NormalizedItem,
  RedirectAuthorization,
  SiloExtension,
} from '../extension/interface.ts';
import { decideObservationAdmission, siloItemId } from '../extension/interface.ts';
import type { AnyExtension, ExtensionRegistry } from '../extension/registry.ts';
import type {
  AuthorRecord,
  AvatarJobRecord,
  DiscoveredSyndicationUpdate,
  DeliveryState,
  InteractionRecord,
  Repository,
  SiloAccountRecord,
  SiloPostRecord,
  SourcePageRecord,
  SourcePageTombstoneCause,
  SyndicationMappingRecord,
  TargetRecord,
} from '../repository/interface.ts';
import { UniqueViolationError } from '../repository/errors.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { inspectAvatarImage } from './avatar.ts';
import type { AvatarUploader } from './avatar-storage.ts';
import {
  authorProfileFromSnapshot,
  authorProfileSnapshot,
  normalizedAuthorProfile,
  sameAuthorProfileText,
  withoutAuthorProfile,
  withoutAuthorProfileValues,
} from './author-profile.ts';
import type { AuthorProfileValues } from './author-profile.ts';
import type { AvatarJobRunSummary, AvatarPassOptions } from './avatar-worker.ts';
import { runAvatarJobs } from './avatar-worker.ts';
import type { AuthorAvatarObservation, AuthorAvatarObserver } from './author-refresh.ts';
import { AuthorRefreshService, nextAuthorRefreshAt } from './author-refresh.ts';
import {
  BLOCKLIST_REFUSAL_REASON,
  BlocklistService,
  formatChannelScope,
  resolveChannelScope,
} from './blocklist.ts';
import type { ChannelScope } from './blocklist.ts';
import { contentHash } from './content-hash.ts';
import type { CredentialCipher } from './credential-cipher.ts';
import { CredentialDecryptionError } from './credential-cipher.ts';
import { isResendableTargetState } from './delivery-policy.ts';
import { InvalidClassificationError } from './errors.ts';
import type {
  ImportObservedItemsResult,
  ImportRecordOutcome,
  ObservedItemOutcome,
  PreviewImportState,
  PreviewObservedItemsResult,
} from './import-runner.ts';
import {
  createPreviewImportState,
  emptyObservationTally,
  runOfflineImportBatch,
  tallyObservation,
} from './import-runner.ts';
export type {
  ImportObservedItemsResult,
  ImportOutcomes,
  PreviewObservedItemsResult,
} from './import-runner.ts';
import type { Classification, InteractionType } from './interaction-types.ts';
import { isClassification } from './interaction-types.ts';
import { parseLossWindow } from './loss-windows.ts';
import type { Logger } from './logger.ts';
import { silentLogger } from './logger.ts';
import type { OpaqueIdFactory } from './opaque-id.ts';
import { randomOpaqueId, sourceUrlFor } from './opaque-id.ts';
import type { OwnSiteDomains } from './own-sites.ts';
import { ownSiteDomainsFrom } from './own-sites.ts';
import { ExtensionRegistrationCoordinator } from './registrations.ts';
import type { CoreServices } from './services.ts';
import {
  SiloAccountAccess,
  SiloAccountUnavailableError,
} from './silo-account-access.ts';
import type {
  SiloAccountAvailability,
  UsableSiloAccount,
} from './silo-account-access.ts';
import type { SourcePageHtmlRenderer, SourcePageView } from './source-page.ts';
import { sourcePageEtag, sourcePagePresentation } from './source-page.ts';
import { SourcePageRefreshQueue } from './source-page-refresh-queue.ts';
import type { SourcePageRefreshWork } from './source-page-refresh-queue.ts';
import type { MappingPair } from './syndication-mappings.ts';
import type { ComputedTarget } from './targets.ts';
import { computeTargets } from './targets.ts';

export const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

/** What one poll did. Counts are the poll log; the arrays are for tests and the UI. */
export interface PollResult {
  readonly fetched: number;
  readonly siloPosts: number;
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  /** Classified as neither an interaction nor a silo post: no record at all. */
  readonly dropped: number;
  /** Looked propagatable but was refused by core policy, so it has no record. */
  readonly suppressed: number;
  readonly sourcePagesMinted: readonly SourcePageRecord[];
  readonly targetsCreated: readonly TargetRecord[];
  readonly delivery: DeliveryRunSummary;
}

export interface RenderedSourcePage {
  readonly opaqueId: string;
  readonly sourceUrl: string;
  readonly state: SourcePageRecord['state'];
  readonly statusCode: 200 | 410;
  readonly contentType: typeof HTML_CONTENT_TYPE;
  readonly html: string;
  /** Strong validator over the rendered stored-snapshot bytes. */
  readonly etag: string;
}

export interface ConnectAccountInput {
  readonly extensionId: string;
  readonly credential: string;
}

/**
 * One fetched item that was examined and produced no Webmention.
 *
 * Refused interactions deliberately get no interaction or source-page record
 * (ADR-0008, ADR-0013, spec story 62). The delivery view still needs to say
 * that `luigi` saw them and why nothing was sent, so the pipeline keeps this
 * small bounded in-memory explanation feed for the running process. It is
 * never persisted and does not grow the store.
 */
export interface ExaminedItem {
  readonly siloAccountId: string;
  readonly siloItemId: string;
  readonly type: InteractionType;
  readonly authorIdentity?: string;
  /** The channel scope the refusal applied to, in canonical `<extensionId>:<channelKey>` form. */
  readonly channelScope?: string;
  readonly body?: string;
  readonly reason: string;
  readonly examinedAt: Date;
}

/** Raised when a target that is not failed, errored, or sent is asked to be resent. */
export class TargetNotResendableError extends Error {
  readonly targetId: string;
  readonly state: DeliveryState;

  constructor(target: TargetRecord) {
    super(
      `target ${target.id} is ${target.state}; only failed, errored, or sent targets can be resent`,
    );
    this.name = 'TargetNotResendableError';
    this.targetId = target.id;
    this.state = target.state;
  }
}

export interface PipelineOptions extends CoreServices {
  readonly registry: ExtensionRegistry;
  readonly transport: DeliveryTransport;
  /** The one credential cipher; the service builds it after validating the key. */
  readonly credentialCipher: CredentialCipher;
  /** The origin `luigi` is served from, e.g. `https://luigi.example`. */
  readonly baseUrl: string;
  /** The web layer's pure renderer for a completed source-page presentation. */
  readonly sourcePageRenderer: SourcePageHtmlRenderer;
  /**
   * The domains the user configured as their own. Canonicalized once here; the
   * repository keeps no own-site records (ADR-0010).
   */
  readonly ownSites: Iterable<string>;
  readonly mintOpaqueId?: OpaqueIdFactory;
  /** The instrumented client handed to extensions. Ticket 03 wires the real one. */
  readonly fetch?: typeof globalThis.fetch;
  /**
   * Avatar storage. Absent means avatars are ignored entirely: no job is
   * created and no upload is attempted.
   */
  readonly avatarStorage?: AvatarUploader;
  /** Wakes the background avatar loop after work is enqueued or replaced. */
  readonly onAvatarWork?: () => void;
  /** Jitter source for an author's first and next refresh due time. Defaults to Math.random. */
  readonly random?: () => number;
  /** The most due authors one automatic author refresh pass starts. Defaults to 10. */
  readonly authorRefreshBatchSize?: number;
  /** The most automatic author refreshes one pass keeps in flight together. Defaults to 4. */
  readonly authorRefreshConcurrency?: number;
}

const uninstrumentedFetch: typeof globalThis.fetch = () => {
  throw new Error('no HTTP client is wired up; the instrumented client arrives with ticket 03');
};

/** How one shared per-item observation treats the item it is handed. */
type ObservationMode = 'poll' | 'refresh' | 'import' | 'import-preview';

/**
 * What a recalculation decided about promoting a dormant targetless
 * interaction before it has a source page. `proceed` allows minting: either the
 * extension explicitly has no single-item fetch and the stored record is used
 * optimistically, or a supporting extension answered that the item still
 * exists. `gone` means the extension reported the subject deleted. `defer`
 * leaves the interaction targetless until a later recalculation.
 */
type PromotionVerdict = 'proceed' | 'gone' | 'defer';

/** Everything target computation needs beyond the interaction itself. */
interface TargetContext {
  readonly mappings: readonly SyndicationMappingRecord[];
  readonly canonicalizeSiloUrl?: (url: string) => string | null;
  readonly expandLinkUrl?: (url: string) => string | null;
}

/**
 * The walkthrough: an admitted interaction exists on a silo. While it has no
 * own-site target it is a targetless interaction with no source page; the first
 * non-empty target set creates the live source page and its complete first
 * target batch atomically, and each target carries a delivery state.
 *
 * The core here owns the interaction-type table, the visibility policy, edit
 * detection, target computation, the source page, and delivery. The extension is
 * asked only what it alone can answer, and is handed nothing from `luigi`'s own
 * URL space.
 */
export class Pipeline implements AuthorAvatarObserver {
  readonly #repo: Repository;
  /** The blocklist every policy evaluation consults, shared with management. */
  readonly blocklist: BlocklistService;
  readonly #registry: ExtensionRegistry;
  readonly #delivery: DeliveryService;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #mintOpaqueId: OpaqueIdFactory;
  readonly #fetch: typeof globalThis.fetch;
  readonly #cipher: CredentialCipher;
  readonly #accountAccess: SiloAccountAccess;
  readonly #signal: AbortSignal;
  readonly #baseUrl: string;
  readonly #sourcePageRenderer: SourcePageHtmlRenderer;
  readonly #ownSiteDomains: OwnSiteDomains;
  readonly #avatarStorage: AvatarUploader | undefined;
  readonly #onAvatarWork: (() => void) | undefined;
  readonly #random: () => number;
  /** The shared author refresh service; the admin surface and service use this one. */
  readonly authorRefresh: AuthorRefreshService;
  /** In-process scheduling and retry state for extension-owned registrations. */
  readonly #registrations: ExtensionRegistrationCoordinator;
  /**
   * Delivery runs are queued behind one another. A poll and the service's
   * delivery loop can both ask for due targets; serializing here means the
   * second run reads the states the first one wrote instead of attempting the
   * same target twice.
   */
  #deliveryChain: Promise<void> = Promise.resolve();
  /** Per-author avatar writes are serialized so a completion cannot race an observation. */
  readonly #avatarChains = new Map<string, Promise<void>>();
  /**
   * Per-account observation chains. Each item's lookup, classification and
   * recording run as one unit on the single process's store (ADR-0012), so a
   * concurrent poll/import cannot interleave between an import's existence
   * check and its record write.
   */
  readonly #observationChains = new Map<string, Promise<void>>();
  /** Per-interaction single-flight for request-triggered background source page refreshes. */
  readonly #sourcePageRefreshes: SourcePageRefreshQueue;
  #examined: ExaminedItem[] = [];

  constructor(options: PipelineOptions) {
    this.#repo = options.repo;
    this.#registry = options.registry;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#mintOpaqueId = options.mintOpaqueId ?? randomOpaqueId;
    this.#fetch = options.fetch ?? uninstrumentedFetch;
    this.#cipher = options.credentialCipher;
    this.#accountAccess = new SiloAccountAccess({
      repo: this.#repo,
      registry: this.#registry,
      credentialCipher: this.#cipher,
      logger: this.#logger,
    });
    this.#signal = options.signal ?? new AbortController().signal;
    this.#baseUrl = options.baseUrl;
    this.#sourcePageRenderer = options.sourcePageRenderer;
    this.#ownSiteDomains = ownSiteDomainsFrom(options.ownSites);
    this.#avatarStorage = options.avatarStorage;
    this.#onAvatarWork = options.onAvatarWork;
    this.#random = options.random ?? Math.random;
    this.blocklist = new BlocklistService({
      repo: options.repo,
      logger: this.#logger,
      supportsExtensionWideScope: (extensionId) =>
        this.#registry.get(extensionId)?.capabilities.supportsExtensionWideBlocklist === true,
    });
    this.#registrations = new ExtensionRegistrationCoordinator({
      repo: options.repo,
      registry: this.#registry,
      logger: this.#logger,
      accountAccess: this.#accountAccess,
      context: () => this.#extensionContext(),
    });
    this.#delivery = new DeliveryService({
      repo: options.repo,
      transport: options.transport,
      baseUrl: options.baseUrl,
      clock: this.#clock,
      logger: this.#logger,
      signal: this.#signal,
    });
    this.#sourcePageRefreshes = new SourcePageRefreshQueue({
      run: (work, signal) => this.#refreshSourcePage(work, signal),
      now: () => this.#clock.now().getTime(),
      signal: this.#signal,
    });
    this.authorRefresh = new AuthorRefreshService({
      repo: options.repo,
      registry: this.#registry,
      accountAccess: this.#accountAccess,
      fetch: this.#fetch,
      avatarObserver: this,
      clock: this.#clock,
      logger: this.#logger,
      signal: this.#signal,
      random: this.#random,
      ...(options.authorRefreshBatchSize === undefined
        ? {}
        : { batchSize: options.authorRefreshBatchSize }),
      ...(options.authorRefreshConcurrency === undefined
        ? {}
        : { concurrency: options.authorRefreshConcurrency }),
    });
  }

  /** True only while avatar storage is configured; extensions gate avatar work on it. */
  get avatarsEnabled(): boolean {
    return this.#avatarStorage !== undefined;
  }

  /** The URL a source page is served at. Permanent for the interaction's lifetime. */
  sourceUrl(opaqueId: string): string {
    return sourceUrlFor(this.#baseUrl, opaqueId);
  }

  /** Derive the account's identity once, and remember the credential. */
  async connectAccount(input: ConnectAccountInput): Promise<SiloAccountRecord> {
    const extension = this.#extension(input.extensionId);
    const identity = await extension.deriveIdentity(this.#extensionContext(), input.credential);
    const credential = this.#cipher.encrypt(input.credential);

    const existing = (await this.#repo.listSiloAccounts()).find(
      (account) =>
        account.extensionId === input.extensionId &&
        account.identity.accountId === identity.accountId,
    );

    if (existing !== undefined) {
      const reconnected: SiloAccountRecord = {
        ...existing,
        identity,
        credential,
        disabledAt: undefined,
        disabledReason: undefined,
        credentialError: undefined,
        refreshRetryAfterAt: undefined,
        // A fresh grant is polled promptly, like a new account: the quickest way
        // to show the user that the connection works is to use it.
        nextPollAt: undefined,
        pollIntervalMs: undefined,
      };
      await this.#repo.updateSiloAccount(reconnected);
      this.#logger.info('silo account reconnected', {
        siloAccountId: reconnected.id,
        extensionId: reconnected.extensionId,
        identity: identity.accountId,
        previousDisabledAt: existing.disabledAt?.toISOString() ?? null,
        previousCredentialError: existing.credentialError ?? null,
        previousNextPollAt: existing.nextPollAt?.toISOString() ?? null,
        nextPollAt: null,
      });
      await this.#reconcileRegistrations(reconnected, input.credential);
      return reconnected;
    }

    const created = await this.#repo.createSiloAccount({
      extensionId: input.extensionId,
      identity,
      credential,
    });
    this.#logger.info('silo account connected', {
      siloAccountId: created.id,
      extensionId: created.extensionId,
      identity: created.identity.accountId,
      identityDisplayName: created.identity.displayName,
      nextPollAt: null,
    });
    await this.#reconcileRegistrations(created, input.credential);
    return created;
  }

  /**
   * Reassert every connected account's extension-owned registrations. Called
   * by the service at startup before it returns; registration failures are
   * logged and never fail startup.
   */
  async reconcileExtensionRegistrations(): Promise<void> {
    try {
      await this.#registrations.reconcileAll();
    } catch (error) {
      this.#logger.warn('extension registration reconciliation failed at startup', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Complete a redirect credential flow. An extension whose silo requires
   * an authorization-code exchange turns the callback's code into the
   * credential worth storing; otherwise the code itself is the credential.
   */
  async credentialFromRedirect(
    extensionId: string,
    authorization: RedirectAuthorization,
  ): Promise<string> {
    const extension = this.#extension(extensionId);
    if (extension.exchangeAuthorizationCode === undefined) {
      return authorization.code;
    }
    return extension.exchangeAuthorizationCode(this.#extensionContext(), authorization);
  }

  /**
   * Remove an account's stored credential and stop polling it. The account
   * record and its interactions survive so reconnecting the same identity
   * keeps the dedup history, and its permanent source-page URLs keep serving.
   */
  async disconnectAccount(siloAccountId: string): Promise<SiloAccountRecord | undefined> {
    const account = await this.#repo.getSiloAccount(siloAccountId);
    if (account === undefined) {
      return undefined;
    }
    const disconnected: SiloAccountRecord = {
      ...account,
      credential: '',
      disabledAt: account.disabledAt ?? this.#clock.now(),
      disabledReason: 'the account was disconnected from the CLI',
      credentialError: undefined,
      nextPollAt: undefined,
      pollIntervalMs: undefined,
    };
    await this.#repo.updateSiloAccount(disconnected);
    this.#registrations.forgetAccount(disconnected.id);
    this.#logger.info('silo account disconnected', {
      siloAccountId: disconnected.id,
      extensionId: disconnected.extensionId,
      identity: disconnected.identity.accountId,
      disabledAt: disconnected.disabledAt?.toISOString(),
      state: 'disconnected',
    });
    return disconnected;
  }

  /**
   * Import syndication mappings by hand: one manual claim per distinct
   * `(siloCopyUrl, ownSiteUrl)` pair. A pair already claimed by discovery stays
   * the one mapping row, now with a manual claim too. Existing interactions
   * are re-targeted against the new mapping set, so a mapping imported after
   * an interaction was recorded still reaches it.
   */
  async importSyndicationMappings(
    pairs: readonly MappingPair[],
  ): Promise<SyndicationMappingRecord[]> {
    const seen = new Set<string>();
    const saved: SyndicationMappingRecord[] = [];
    for (const pair of pairs) {
      const key = `${pair.siloCopyUrl}\u0000${pair.ownSiteUrl}`;
      if (seen.has(key)) continue;
      seen.add(key);
      saved.push(
        await this.#repo.upsertSyndicationMapping({
          siloCopyUrl: pair.siloCopyUrl,
          ownSiteUrl: pair.ownSiteUrl,
          manual: true,
        }),
      );
    }
    for (const mapping of saved) {
      this.#logger.info('syndication mapping claimed', {
        mappingId: mapping.id,
        siloCopyUrl: mapping.siloCopyUrl,
        ownSiteUrl: mapping.ownSiteUrl,
        claim: 'manual',
      });
    }
    await this.recalculateTargetsForRecordedInteractions();
    await this.deliverPending();
    return saved;
  }

  /**
   * Record what a discovery read of one own-site post found: each listed silo
   * copy is an active discovered mapping; a previously discovered mapping for
   * this post that is no longer listed loses that claim and stops being used.
   * Existing mapping, interaction, and target records are never deleted.
   */
  async syncDiscoveredSyndicationMappings(
    ownSiteUrl: string,
    siloCopyUrls: readonly string[],
  ): Promise<void> {
    await this.syncDiscoveredSyndicationMappingsBatch([{ ownSiteUrl, siloCopyUrls }]);
  }

  /**
   * Apply one discovery page's readings. Batching retargets and delivers once
   * for the page rather than once per entry, so a large paginated crawl stays
   * proportionate to its pages and does not retain earlier entries in memory.
   */
  async syncDiscoveredSyndicationMappingsBatch(
    updates: readonly DiscoveredSyndicationUpdate[],
  ): Promise<void> {
    if (updates.length === 0) return;
    await this.#repo.syncDiscoveredSyndicationMappingsBatch(updates);
    for (const update of updates) {
      this.#logger.info('syndication mapping reading applied', {
        ownSiteUrl: update.ownSiteUrl,
        siloCopyUrls: [...update.siloCopyUrls],
        claim: 'discovered',
        state: update.siloCopyUrls.length === 0 ? 'retracted' : 'active',
      });
    }
    await this.recalculateTargetsForRecordedInteractions();
    await this.deliverPending();
  }

  /**
   * Read the account once: classify every item, record what is propagatable,
   * compute each interaction's targets against the configured own sites, create
   * a source page with its complete first target batch when that set first
   * becomes non-empty, then attempt whatever is awaiting delivery.
   */
  async recordPoll(siloAccountId: string): Promise<PollResult> {
    const accessed = await this.#accountAccess.credentialFor(siloAccountId);
    if (accessed.kind === 'unavailable') {
      if (accessed.reason === 'account-missing') {
        throw new Error(`no such silo account: ${siloAccountId}`);
      }
      if (
        accessed.reason === 'credential-error' ||
        accessed.reason === 'credential-unreadable'
      ) {
        throw new CredentialDecryptionError();
      }
      throw new SiloAccountUnavailableError(siloAccountId, accessed.reason);
    }
    const { account, extension, credential } = accessed;
    const now = this.#clock.now();
    // Retry only transiently failed registrations for this account. The
    // coordinator catches and logs every failure, so a registration problem
    // never blocks this poll, comments, blocklist state or delivery.
    await this.#registrations.retryPending(account, credential);

    const fetched = await extension.fetchItems(
      { ...this.#extensionContext(), cursor: account.cursor },
      account.identity,
      credential,
    );
    const targetContext = await this.#targetContextFor(account);
    const tally = emptyObservationTally();
    let fetchedCount = 0;
    const events: readonly FetchStreamEntry<never>[] =
      fetched.stream ??
      fetched.items.map((item) => ({ kind: 'item' as const, item }));

    for (const event of events) {
      if (event.kind === 'account-control') {
        await this.#applyAccountControl(account, extension, event.request, credential);
        continue;
      }
      if (event.kind === 'account-status') {
        await this.#applyAccountStatus(account, extension, event.request, credential);
        continue;
      }
      if (event.kind === 'configured-reply') {
        await this.#applyConfiguredReply(account, extension, event.request, credential);
        continue;
      }
      fetchedCount += 1;
      const observed = await this.#observeItem(
        account,
        extension,
        event.item,
        'poll',
        targetContext,
        now,
      );
      tallyObservation(tally, observed);
    }

    // Read back the row before writing the poll's fields: a reconnect may have
    // replaced the credential and cleared the fault while the silo call was in
    // flight, and this write must not restore the snapshot from before it.
    const latest = (await this.#repo.getSiloAccount(siloAccountId)) ?? account;
    const lossWindows = mergeLossWindows(latest.lossWindows, fetched.lossWindows);
    const knownLosses = new Set((latest.lossWindows ?? []).map(lossWindowKey));
    const addedLosses = (lossWindows ?? []).filter((window) => !knownLosses.has(lossWindowKey(window)));
    await this.#repo.updateSiloAccount({
      ...latest,
      // The core hands the cursor back unread, so it cannot know that an absent
      // one means "forget my mark"; an extension that means that can return ''.
      cursor: fetched.nextCursor ?? latest.cursor,
      lastPolledAt: now,
      ...(lossWindows === undefined ? {} : { lossWindows }),
    });
    if (addedLosses.length > 0) {
      this.#logger.warn('loss window recorded', {
        siloAccountId: account.id,
        extensionId: extension.id,
        identity: account.identity.accountId,
        lossWindows: addedLosses.map((window) => ({
          from: window.from.toISOString(),
          to: window.to.toISOString(),
          reason: window.reason,
        })),
      });
    }

    const delivery = await this.deliverPending();

    const cursorChanged = (fetched.nextCursor ?? latest.cursor) !== account.cursor;
    const result: PollResult = {
      fetched: fetchedCount,
      siloPosts: tally.siloPosts,
      created: tally.created,
      updated: tally.updated,
      unchanged: tally.unchanged,
      dropped: tally.dropped,
      suppressed: tally.refusedNotPublic + tally.refusedBlocklist,
      sourcePagesMinted: tally.sourcePagesMinted,
      targetsCreated: tally.targetsCreated,
      delivery,
    };
    this.#logger.info('poll finished', {
      siloAccountId: account.id,
      extensionId: extension.id,
      identity: account.identity.accountId,
      fetched: result.fetched,
      siloPosts: result.siloPosts,
      created: result.created,
      updated: result.updated,
      unchanged: result.unchanged,
      dropped: result.dropped,
      suppressed: result.suppressed,
      sourcePageOpaqueIds: tally.sourcePagesMinted.map((page) => page.opaqueId),
      targetsCreated: tally.targetsCreated.map((target) => target.targetUrl),
      delivery: result.delivery,
      cursorChanged,
    });
    return result;
  }

  /**
   * Record a batch of already-observed extension items through the ordinary
   * observation path. Missing interactions are created and existing ones can
   * be updated: content edits restage their existing targets, new links add
   * targets, and author/profile/avatar writes keep the import preservation
   * rules. Nothing here fetches from the silo or writes account state, so the
   * cursor, last-polled time and loss windows stay exactly as they were.
   *
   * After the recording loop, one ordinary delivery pass attempts every due
   * target, matching a poll: the import's new and requeued targets plus any
   * other work already awaiting delivery.
   */
  async importObservedItems<Item>(
    siloAccountId: string,
    items: readonly Fetched<Item>[],
  ): Promise<ImportObservedItemsResult> {
    const account = await this.#repo.getSiloAccount(siloAccountId);
    if (account === undefined) {
      throw new Error(`no such silo account: ${siloAccountId}`);
    }
    const extension = this.#extension(account.extensionId) as unknown as SiloExtension<Item>;
    const now = this.#clock.now();
    const targetContext = await this.#targetContextFor(account);
    const result = await runOfflineImportBatch({
      mode: 'commit',
      items,
      observe: (item, mode) =>
        this.#observeItem(account, extension, item, mode, targetContext, now),
    });

    // Poll and import share one delivery rule: after recording, attempt every
    // target that is due now, including work left by an earlier failed batch.
    const delivery = await this.deliverPending();

    return { ...result, delivery };
  }

  /**
   * Run the offline import decision path without its writes or delivery.
   *
   * The preview and the commit use the same per-item observation path. Only
   * the commit persists rows, queues avatar work, updates the examined feed
   * and attempts delivery; the preview returns the outcomes that a commit
   * against this same state would produce.
   */
  async previewObservedItems<Item>(
    siloAccountId: string,
    items: readonly Fetched<Item>[],
  ): Promise<PreviewObservedItemsResult> {
    const account = await this.#repo.getSiloAccount(siloAccountId);
    if (account === undefined) {
      throw new Error(`no such silo account: ${siloAccountId}`);
    }
    const extension = this.#extension(account.extensionId) as unknown as SiloExtension<Item>;
    const now = this.#clock.now();
    const targetContext = await this.#targetContextFor(account);
    const previewState = createPreviewImportState();
    const result = await runOfflineImportBatch({
      mode: 'preview',
      items,
      observe: (item, mode) =>
        this.#observeItem(
          account,
          extension,
          item,
          mode,
          targetContext,
          now,
          undefined,
          previewState,
        ),
    });
    return { fetched: result.fetched, outcomes: result.outcomes };
  }

  /**
   * Apply one extension-reported account-control request. The blocklist
   * transition is authoritative and must succeed before any confirmation: a
   * thrown transition propagates out of `recordPoll` before the cursor is
   * saved. Confirmation write-back is best effort: a failure is logged without
   * the transition being reverted or the poll failing.
   */
  async #applyAccountControl(
    account: SiloAccountRecord,
    extension: AnyExtension,
    request: AccountControlRequest,
    credential: string,
  ): Promise<void> {
    let outcome: AccountControlOutcome;
    switch (request.intent) {
      case 'disable': {
        const result = await this.blocklist.disableAccount(
          account.extensionId,
          request.authorIdentity,
        );
        outcome = result.outcome;
        break;
      }
      case 'enable': {
        const result = await this.blocklist.enableAccount(
          account.extensionId,
          request.authorIdentity,
        );
        outcome = result.outcome;
        break;
      }
      default:
        throw new Error(`account control intent "${String(request.intent)}" is not supported`);
    }
    this.#logger.info('account control event applied', {
      siloAccountId: account.id,
      extensionId: account.extensionId,
      authorIdentity: request.authorIdentity,
      intent: request.intent,
      outcome,
      channelScope: formatChannelScope({ extensionId: account.extensionId, channelKey: '*' }),
    });
    const writeConfirmation = extension.writeAccountControlConfirmation;
    await this.#writeBackBestEffort(
      writeConfirmation === undefined
        ? undefined
        : () =>
            writeConfirmation.call(
              extension,
              this.#extensionContext(),
              account.identity,
              request,
              outcome,
              credential,
            ),
      {
        unsupported: 'account control confirmation is not supported by the extension',
        failed: 'account control confirmation failed',
      },
      {
        siloAccountId: account.id,
        extensionId: account.extensionId,
        authorIdentity: request.authorIdentity,
        outcome,
      },
    );
  }

  /**
   * Read one extension-reported account-status request and ask the extension
   * to write the reply for the computed status. The read is authoritative: a
   * thrown repository read propagates out of `recordPoll` before the cursor is
   * saved so the update is retried, and no reply is written. The reply
   * write-back is best effort: a failure is logged with metadata only and
   * later stream elements continue. No blocklist state is written here.
   */
  async #applyAccountStatus(
    account: SiloAccountRecord,
    extension: AnyExtension,
    request: AccountStatusRequest,
    credential: string,
  ): Promise<void> {
    const disabled = await this.blocklist.isAccountDisabled(
      account.extensionId,
      request.authorIdentity,
    );
    const status: AccountStatus = disabled ? 'disabled' : 'enabled';
    const fields = {
      siloAccountId: account.id,
      extensionId: account.extensionId,
      authorIdentity: request.authorIdentity,
      status,
      channelScope: formatChannelScope({ extensionId: account.extensionId, channelKey: '*' }),
    };
    this.#logger.info('account status event read', fields);
    const writeReply = extension.writeAccountStatusReply;
    await this.#writeBackBestEffort(
      writeReply === undefined
        ? undefined
        : () =>
            writeReply.call(
              extension,
              this.#extensionContext(),
              account.identity,
              request,
              status,
              credential,
            ),
      {
        unsupported: 'account status reply is not supported by the extension',
        failed: 'account status reply failed',
      },
      fields,
    );
  }

  /**
   * Ask the extension to write one extension-owned configured reply. The core
   * never reads or changes blocklist state here and never learns the wording
   * or silo message shape. A missing write-back method or a thrown write-back
   * is logged with metadata only and consumed, so the poll and later stream
   * elements continue.
   */
  async #applyConfiguredReply(
    account: SiloAccountRecord,
    extension: AnyExtension,
    request: ConfiguredReplyRequest,
    credential: string,
  ): Promise<void> {
    const fields = {
      siloAccountId: account.id,
      extensionId: account.extensionId,
      authorIdentity: request.authorIdentity,
      replyKind: request.replyKind,
    };
    this.#logger.info('configured reply event received', fields);
    const writeReply = extension.writeConfiguredReply;
    await this.#writeBackBestEffort(
      writeReply === undefined
        ? undefined
        : () =>
            writeReply.call(
              extension,
              this.#extensionContext(),
              account.identity,
              request,
              credential,
            ),
      {
        unsupported: 'configured reply is not supported by the extension',
        failed: 'configured reply failed',
      },
      fields,
    );
  }

  /**
   * Run one optional, best-effort extension write-back. A missing method or a
   * thrown call is logged with the caller's metadata only and consumed, so the
   * poll and later stream elements continue. The extension owns redaction of
   * its own diagnostics; the core never logs the thrown error.
   */
  async #writeBackBestEffort(
    write: (() => Promise<void>) | undefined,
    messages: { readonly unsupported: string; readonly failed: string },
    fields: Record<string, unknown>,
  ): Promise<void> {
    if (write === undefined) {
      this.#logger.warn(messages.unsupported, fields);
      return;
    }
    try {
      await write();
    } catch {
      this.#logger.warn(messages.failed, fields);
    }
  }

  async #reconcileRegistrations(
    account: SiloAccountRecord,
    credential: string,
  ): Promise<void> {
    try {
      await this.#registrations.reconcileAccount(account, credential);
    } catch (error) {
      this.#logger.warn('extension registration reconciliation failed after connect', {
        siloAccountId: account.id,
        extensionId: account.extensionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Attempt pending targets, one run at a time. Ordinary runs keep the due-time
   * predicate; `{ force: true }` attempts every `unsent` and `error` target.
   */
  deliverPending(options: DeliveryRunOptions = {}): Promise<DeliveryRunSummary> {
    return this.#queueDelivery(() => this.#delivery.run(options));
  }

  /** One pass over due avatar jobs, or every queued job when forced. */
  runAvatarJobs(options: AvatarPassOptions = {}): Promise<AvatarJobRunSummary> {
    return runAvatarJobs({
      repo: this.#repo,
      force: options.force === true,
      ...(this.#avatarStorage === undefined ? {} : { uploader: this.#avatarStorage }),
      accountAccess: this.#accountAccess,
      fetch: this.#fetch,
      clock: this.#clock,
      logger: this.#logger,
      signal: this.#signal,
    });
  }

  /**
   * Make one failed, errored, or sent target due now and attempt it
   * immediately, without waiting for its retry time or an interaction edit.
   * Only this target's row is changed; it runs on the same queue as ordinary
   * delivery runs so two attempts cannot overlap.
   */
  resendTarget(targetId: string): Promise<TargetRecord | undefined> {
    return this.#queueDelivery(async () => {
      const target = await this.#repo.getTarget(targetId);
      if (target === undefined) {
        return undefined;
      }
      if (!isResendableTargetState(target.state)) {
        throw new TargetNotResendableError(target);
      }
      // Staging the target as due clears the previous attempt's outcome, so a
      // view or an interrupted attempt never shows a fresh state beside a
      // stale reason, status code, or endpoint.
      const due = await this.#stageForRedelivery(target, 'manual resend');
      return this.#delivery.attempt(due);
    });
  }

  /**
   * Operator tombstone for one live source page: the same public tombstone
   * transition as silo deletion, with the cause recorded as `operator` and
   * the caller's request waiting for the normal pending-delivery pass. A
   * repeated call on any existing tombstone is an idempotent read that queues
   * nothing; an unknown page id (including targetless or gone interactions)
   * answers undefined.
   */
  async tombstoneSourcePageByOperator(pageId: string): Promise<SourcePageRecord | undefined> {
    const outcome = await this.#queueDelivery(async () => {
      const page = await this.#repo.getSourcePage(pageId);
      if (page === undefined) return { kind: 'not-found' as const };
      if (page.state === 'tombstone') return { kind: 'unchanged' as const, page };
      const became = await this.#tombstoneSourcePage(page, 'operator');
      const updated = (await this.#repo.getSourcePage(pageId)) ?? page;
      return became
        ? { kind: 'tombstoned' as const, page: updated }
        : { kind: 'unchanged' as const, page: updated };
    });
    if (outcome.kind === 'tombstoned') await this.deliverPending();
    return outcome.kind === 'not-found' ? undefined : outcome.page;
  }

  /** Items the running process examined that produced no Webmention, oldest first. */
  examinedWithoutWebmention(): readonly ExaminedItem[] {
    return this.#examined.map((item) => ({ ...item }));
  }

  /**
   * Serve one source page from its stored snapshot. `undefined` means no such
   * page. A live page with a usable account and single-item capability
   * enqueues a background source page refresh; the response never waits for
   * the silo, and a conditional 304 is still determined from this snapshot.
   */
  async renderSourcePage(opaqueId: string): Promise<RenderedSourcePage | undefined> {
    const { page, interaction, account, eligible } =
      await this.#lookupSourcePageRefreshContext(opaqueId);
    if (page === undefined) {
      return undefined;
    }
    if (interaction === undefined) {
      throw new Error(`source page ${page.id} has no interaction`);
    }
    const targetContext: TargetContext =
      account === undefined
        ? { mappings: await this.#repo.listSyndicationMappings({ activeOnly: true }) }
        : await this.#targetContextFor(account);

    if (eligible !== undefined) {
      this.#sourcePageRefreshes.enqueue({
        interactionId: interaction.id,
        opaqueId: page.opaqueId,
      });
    }

    return this.#renderStoredSourcePage(page, interaction, targetContext);
  }

  // -- internals -------------------------------------------------------------

  /**
   * Resolve the records behind one source page: the page, its interaction, the
   * account of that interaction's silo and the registered extension, plus the
   * single-item eligibility gate. The request path and the queued refresh both
   * call this so they share one lookup and gate chain; the refresh calls it
   * when its work starts, so it always sees the state at that moment.
   */
  async #lookupSourcePageRefreshContext(opaqueId: string): Promise<{
    readonly page: SourcePageRecord | undefined;
    readonly interaction: InteractionRecord | undefined;
    readonly account: SiloAccountRecord | undefined;
    readonly eligible: UsableSiloAccount | undefined;
  }> {
    const page = await this.#repo.findSourcePageByOpaqueId(opaqueId);
    const interaction =
      page === undefined ? undefined : await this.#repo.getInteraction(page.interactionId);
    const account =
      interaction === undefined
        ? undefined
        : await this.#repo.getSiloAccount(interaction.siloAccountId);
    const assessed =
      account === undefined ? undefined : this.#accountAccess.assess(account);
    const eligible =
      page === undefined || interaction === undefined
        ? undefined
        : sourcePageRefreshEligibility(page, assessed);
    return { page, interaction, account, eligible };
  }

  /**
   * One background source page refresh. It re-observes a live page's subject
   * through the existing single-item vocabulary and applies the ordinary
   * recording, tombstone and delivery paths. Structured logs are the only
   * observable refresh state; a failure is consumed here so it can never fail
   * the already-served HTTP response.
   *
   * `signal` aborts when the service stops. Cancellation is checked after
   * every await that precedes a write, a delivery request or the finished
   * log, and the write chains (`#tombstoneSourcePage`, `#recordItem`) check it
   * between their writes too, so an aborted refresh stops at the next safe
   * point and logs no misleading outcome. A throw before the eligibility gate
   * was passed still logs the started and failed-finished pair under the
   * identifiers the request enqueued.
   */
  async #refreshSourcePage(work: SourcePageRefreshWork, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const startedAt = this.#clock.now();
    // The work names the interaction and page the request enqueued. Until the
    // records load, those are the identifiers an early failure must log.
    let opaqueId = work.opaqueId;
    let interactionId = work.interactionId;
    let startedLogged = false;
    const logStarted = (): void => {
      if (startedLogged) return;
      startedLogged = true;
      this.#logger.info('source page refresh started', { opaqueId, interactionId });
    };
    let outcome: 'ok' | 'deleted' | 'unavailable' | 'failed' = 'failed';
    let failure: string | undefined;
    try {
      const { page, interaction, eligible } = await this.#lookupSourcePageRefreshContext(
        work.opaqueId,
      );
      if (signal.aborted) return;
      // A page that vanished, a replaced interaction or a page that is no
      // longer eligible is skipped silently: this refresh never ran.
      if (
        page === undefined ||
        interaction === undefined ||
        interaction.id !== work.interactionId ||
        eligible === undefined
      ) {
        return;
      }
      opaqueId = page.opaqueId;
      interactionId = interaction.id;
      logStarted();
      const accessed = await this.#accountAccess.credentialFor(
        eligible.account.id,
        signal,
      );
      if (signal.aborted) return;
      if (accessed.kind !== 'credential') {
        throw new Error(
          `credential is unavailable for the source page refresh: ${accessed.reason}`,
        );
      }
      const {
        account: currentAccount,
        extension: currentExtension,
        credential,
      } = accessed;
      const availability = await currentExtension.fetchItem(
        { ...this.#extensionContext(), signal },
        currentAccount.identity,
        siloItemId(interaction.siloItemId),
        credential,
      );
      // A cancelled refresh's late result must not write state, stage
      // delivery or log a completion.
      if (signal.aborted) return;
      if (availability.kind === 'unavailable') {
        outcome = 'unavailable';
      } else if (availability.kind === 'deleted') {
        outcome = 'deleted';
        const becameTombstone = await this.#tombstoneSourcePage(page, 'silo-deleted', signal);
        if (becameTombstone && !signal.aborted) await this.deliverPending();
      } else {
        outcome = 'ok';
        const targetContext = await this.#targetContextFor(currentAccount);
        if (signal.aborted) return;
        const observed = await this.#observeItem(
          currentAccount,
          currentExtension,
          { itemId: siloItemId(interaction.siloItemId), item: availability.item },
          'refresh',
          targetContext,
          this.#clock.now(),
          signal,
        );
        if (
          observed.kind === 'recorded' &&
          !signal.aborted &&
          (observed.recorded.stagedForRedelivery || observed.recorded.targets.length > 0)
        ) {
          await this.deliverPending();
        }
      }
    } catch (error) {
      // An abort-triggered rejection is cancellation, not a refresh failure.
      if (signal.aborted) return;
      outcome = 'failed';
      failure = error instanceof Error ? error.message : String(error);
    }
    if (signal.aborted) return;
    // A throw before the eligibility gate was reached still logs the pair of
    // events, with the enqueued identifiers, so a failed refresh is diagnosable.
    logStarted();
    this.#logger.info('source page refresh finished', {
      opaqueId,
      interactionId,
      outcome,
      durationMs: this.#clock.now().getTime() - startedAt.getTime(),
      ...(failure === undefined ? {} : { error: failure }),
    });
  }

  /**
   * Mark the page gone and make every target row it ever accumulated due
   * again. Returns whether this call performed the transition, so a repeated
   * fetch of an already-tombstoned page notifies nobody.
   */
  async #tombstoneSourcePage(
    page: SourcePageRecord,
    cause: SourcePageTombstoneCause,
    signal?: AbortSignal,
  ): Promise<boolean> {
    throwIfRefreshCancelled(signal);
    const latest = await this.#repo.getSourcePage(page.id);
    throwIfRefreshCancelled(signal);
    if (latest === undefined || latest.state !== 'live') {
      return false;
    }
    // Stage the rows before committing the tombstone: if the process stops
    // partway, the page is still live so the next fetch repeats the staging,
    // and the due rows are already durable for the delivery loop.
    const targets = await this.#repo.listTargets(page.id);
    throwIfRefreshCancelled(signal);
    for (const target of targets) {
      // A cancelled refresh stops before staging the next target. Rows staged
      // before the abort stay durable for the ordinary delivery loop.
      throwIfRefreshCancelled(signal);
      await this.#stageForRedelivery(
        target,
        cause === 'operator' ? 'operator tombstone' : 'subject deleted',
      );
      this.#delivery.markForRediscovery(target.id);
    }
    throwIfRefreshCancelled(signal);
    await this.#repo.updateSourcePage({ ...latest, state: 'tombstone', tombstoneCause: cause });
    throwIfRefreshCancelled(signal);
    const interaction = await this.#repo.getInteraction(latest.interactionId);
    throwIfRefreshCancelled(signal);
    const authorId = interaction?.authorId;
    const pendingAvatarWork =
      authorId === undefined ? undefined : await this.#repo.getAvatarJob(authorId);
    throwIfRefreshCancelled(signal);
    if (
      authorId !== undefined &&
      (this.#avatarStorage !== undefined || pendingAvatarWork !== undefined) &&
      !(await this.#repo.authorHasLiveSourcePage(authorId))
    ) {
      throwIfRefreshCancelled(signal);
      await this.#withAuthorAvatarLock(authorId, () => {
        throwIfRefreshCancelled(signal);
        return this.#cancelAuthorAvatarWork(
          authorId,
          this.#avatarStorage === undefined
            ? 'the author has no live source page'
            : 'the source page was tombstoned',
          signal,
        );
      });
    }
    throwIfRefreshCancelled(signal);
    this.#logger.info('source page tombstoned', {
      sourcePageId: latest.id,
      opaqueId: latest.opaqueId,
      interactionId: latest.interactionId,
      previousState: latest.state,
      state: 'tombstone',
      tombstoneCause: cause,
      targetCount: targets.length,
      reason:
        cause === 'operator'
          ? 'the operator tombstoned the source page'
          : 'the silo reported the subject deleted',
    });
    return true;
  }

  #renderStoredSourcePage(
    page: SourcePageRecord,
    interaction: InteractionRecord,
    targetContext: TargetContext,
  ): RenderedSourcePage {
    const sourceUrl = this.sourceUrl(page.opaqueId);
    const view: SourcePageView = {
      sourceUrl,
      type: interaction.type,
      body: interaction.body,
      authorIdentity: interaction.authorIdentity,
      authorDisplayName: interaction.authorDisplayName,
      authorHandle: interaction.authorHandle,
      authorProfileUrl: interaction.authorProfileUrl,
      authorAvatarUrl: interaction.authorAvatarUrl,
      siloPermalink: interaction.siloPermalink,
      publishedAt: interaction.publishedAt,
      targetUrls: computeTargets(interaction.links, this.#ownSiteDomains, {
        siloPermalink: interaction.siloPermalink,
        mappings: targetContext.mappings,
        canonicalizeSiloUrl: targetContext.canonicalizeSiloUrl,
        expandLinkUrl: targetContext.expandLinkUrl,
      }).map((target) => target.url),
      state: page.state,
    };
    const presentation = sourcePagePresentation(view);
    const html = this.#sourcePageRenderer(presentation);

    return {
      opaqueId: page.opaqueId,
      sourceUrl,
      state: presentation.state,
      statusCode: presentation.statusCode,
      contentType: HTML_CONTENT_TYPE,
      html,
      etag: sourcePageEtag(html),
    };
  }

  /**
   * Serialize one item's observation for its account and hand it to the shared
   * per-item path. The lock covers the import existence check and the ordinary
   * record write, so concurrent poll/import observations cannot interleave.
   */
  #observeItem<Item>(
    account: SiloAccountRecord,
    extension: SiloExtension<Item>,
    fetchedItem: Fetched<Item>,
    mode: ObservationMode,
    targetContext: TargetContext,
    now: Date,
    signal?: AbortSignal,
    previewState?: PreviewImportState,
  ): Promise<ObservedItemOutcome> {
    return this.#withAccountObservation(account.id, () =>
      this.#observeItemNow(
        account,
        extension,
        fetchedItem,
        mode,
        targetContext,
        now,
        signal,
        previewState,
      ),
    );
  }

  /**
   * The one per-item observation and recording path shared by polling,
   * source-page refresh and offline import.
   *
   * Poll and import classify, record silo posts, apply visibility and
   * blocklist admission to new observations, keep the examined-item feed and
   * log their outcomes. Refresh only re-records an already admitted
   * interaction, so it skips silo posts, applies no blocklist and reports no
   * refusals and leaves the examined-item feed untouched. Import follows the
   * poll rules for both new and existing observations; only the write-free
   * preview mode suppresses persistence, logs and the examined-item feed.
   */
  async #observeItemNow<Item>(
    account: SiloAccountRecord,
    extension: SiloExtension<Item>,
    fetchedItem: Fetched<Item>,
    mode: ObservationMode,
    targetContext: TargetContext,
    now: Date,
    signal?: AbortSignal,
    previewState?: PreviewImportState,
  ): Promise<ObservedItemOutcome> {
    throwIfRefreshCancelled(signal);
    const refresh = mode === 'refresh';
    const preview = mode === 'import-preview';

    const classification = extension.classify(fetchedItem.item, account.identity);
    if (!isClassification(classification)) {
      throw new InvalidClassificationError(extension.id, classification);
    }
    if (classification === null) {
      // No record, and no audit trail beyond this line: persisting every
      // unclassifiable item would grow the store without bound (ADR-0008).
      if (refresh) return { kind: 'refresh-skipped' };
      if (!preview) {
        this.#logger.info('item classified as nothing', {
          siloAccountId: account.id,
          extensionId: extension.id,
          siloItemId: fetchedItem.itemId,
          reason: 'the extension classified the item as nothing to propagate',
        });
      }
      return { kind: 'dropped' };
    }

    if (classification === 'silo-post') {
      // A refresh only updates an already admitted interaction; it never
      // records silo-post context. Poll and import store it so they do not
      // re-derive it, but it never becomes a Webmention.
      if (refresh) return { kind: 'refresh-skipped' };
      if (preview) return { kind: 'silo-post' };
      const normalized = extension.normalize(fetchedItem.item, account.identity);
      await this.#recordSiloPost(account, fetchedItem.itemId, normalized);
      this.#forgetExamined(account.id, fetchedItem.itemId);
      this.#logger.info('item is a silo post and produces no Webmention', {
        siloAccountId: account.id,
        extensionId: extension.id,
        siloItemId: fetchedItem.itemId,
        type: classification,
        authorIdentity: normalized.authorIdentity,
        siloPermalink: normalized.siloPermalink,
        reason: 'a silo post is the subject interactions are found on',
      });
      return { kind: 'silo-post' };
    }

    const normalized = extension.normalize(fetchedItem.item, account.identity);

    // Shared with bundle-import previews so visibility, existing-record
    // and blocklist admission cannot drift. Already-recorded interactions keep
    // updating, refetching and delivering normally; the blocklist only gates a
    // new observation that would create a record. Refresh never blocklist-gates
    // and never re-reads an existing interaction here.
    let blocklistScope: ChannelScope | undefined;
    const admission = await decideObservationAdmission({
      existing: async () => {
        if (refresh) return false;
        const previewId = previewState?.existingInteractionIdBySiloItem.get(
          `${account.id}\u0000${fetchedItem.itemId}`,
        );
        if (previewId !== undefined) return true;
        return (
          (await this.#repo.findInteractionBySiloItem(account.id, fetchedItem.itemId)) !==
          undefined
        );
      },
      normalized,
      isPublic: (item) => visibilityRefusal(item) === null,
      isBlocked: async (item) => {
        if (refresh) return false;
        const channelScope = resolveChannelScope(
          account.extensionId,
          account.identity.accountId,
          item.channelKey,
        );
        if (
          await this.blocklist.isBlocked({
            scope: channelScope,
            authorIdentity: item.authorIdentity,
          })
        ) {
          blocklistScope = channelScope;
          return true;
        }
        return false;
      },
    });
    const refusal =
      admission.kind === 'refused'
        ? admission.reason === 'blocklist'
          ? BLOCKLIST_REFUSAL_REASON
          : visibilityRefusal(normalized)
        : null;
    if (refusal !== null) {
      if (refresh) return { kind: 'refresh-skipped' };
      if (preview) {
        return {
          kind: 'suppressed',
          reason: admission.kind === 'refused' ? admission.reason : 'not-public',
        };
      }
      const refusedAt = now;
      const scopeField =
        blocklistScope === undefined ? {} : { channelScope: formatChannelScope(blocklistScope) };
      this.#noteExamined({
        siloAccountId: account.id,
        siloItemId: fetchedItem.itemId,
        type: classification,
        authorIdentity: normalized.authorIdentity,
        ...scopeField,
        body: normalized.body,
        reason: refusal,
        examinedAt: refusedAt,
      });
      this.#logger.info('interaction produces no Webmention', {
        siloAccountId: account.id,
        extensionId: extension.id,
        siloItemId: fetchedItem.itemId,
        type: classification,
        authorIdentity: normalized.authorIdentity,
        ...scopeField,
        siloPermalink: normalized.siloPermalink,
        reason: refusal,
        examinedAt: refusedAt.toISOString(),
      });
      return {
        kind: 'suppressed',
        reason: admission.kind === 'refused' ? admission.reason : 'not-public',
      };
    }

    const recorded = await this.#recordItem(
      account,
      fetchedItem.itemId,
      classification,
      normalized,
      targetContext,
      mode,
      signal,
      previewState,
    );
    // Refresh observes an already admitted page and never cleared the
    // examined feed; only poll and import retire a recorded entry.
    if (!refresh && !preview) this.#forgetExamined(account.id, fetchedItem.itemId);
    return { kind: 'recorded', recorded };
  }

  /**
   * Record or update one of the user's silo posts. A silo post has its own
   * record and lifecycle: it gets no source page, shared author record, avatar
   * job or target. Its content hash still detects edits across polls.
   */
  async #recordSiloPost(
    account: SiloAccountRecord,
    siloItemId: string,
    normalized: NormalizedItem,
  ): Promise<void> {
    const hash = normalizedItemContentHash('silo-post', normalized);
    const fields = {
      siloAccountId: account.id,
      siloItemId,
      authorIdentity: normalized.authorIdentity,
      body: normalized.body,
      ...(normalized.siloPermalink === undefined
        ? {}
        : { siloPermalink: normalized.siloPermalink }),
      publishedAt: normalized.publishedAt,
      links: normalized.links,
      contentHash: hash,
    };
    const profileFields = normalizedAuthorProfile(normalized.authorProfile);
    const existing = await this.#repo.findSiloPostBySiloItem(account.id, siloItemId);
    if (existing === undefined) {
      await this.#repo.createSiloPost({ ...fields, ...profileFields });
      return;
    }
    const contentChanged = existing.contentHash !== hash;
    const profileChanged = !sameAuthorProfileText(existing, profileFields);
    if (!contentChanged && !profileChanged) {
      return;
    }
    // The previous profile keys are dropped from the base so an absent value
    // clears them.
    const { siloPermalink: previousSiloPermalink, ...base } = withoutAuthorProfile(existing);
    void previousSiloPermalink;
    const updated: SiloPostRecord = {
      ...base,
      ...fields,
      ...profileFields,
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    };
    await this.#repo.updateSiloPost(updated);
  }

  async #recordItem(
    account: SiloAccountRecord,
    siloItemId: string,
    type: InteractionType,
    normalized: NormalizedItem,
    targetContext: TargetContext,
    mode: ObservationMode,
    signal?: AbortSignal,
    previewState?: PreviewImportState,
  ): Promise<ImportRecordOutcome> {
    // Ordinary poll and author-refresh observations pass no signal; a queued
    // source page refresh passes its cancellation signal so an aborted write
    // chain stops before its next repository write.
    throwIfRefreshCancelled(signal);
    const preview = mode === 'import-preview';
    const importLike = mode === 'import' || preview;
    const hash = normalizedItemContentHash(type, normalized);

    const previewInteractionId = previewState?.existingInteractionIdBySiloItem.get(
      `${account.id}\u0000${siloItemId}`,
    );
    const existing =
      previewInteractionId === undefined
        ? await this.#repo.findInteractionBySiloItem(account.id, siloItemId)
        : previewState?.interactionsById.get(previewInteractionId);
    throwIfRefreshCancelled(signal);
    const existingPage =
      existing === undefined
        ? undefined
        : await this.#repo.findSourcePageByInteraction(existing.id);
    throwIfRefreshCancelled(signal);
    if (existingPage?.state === 'tombstone' && existingPage.tombstoneCause === 'operator') {
      // An operator tombstone is terminal for content: no snapshot, page,
      // target, author profile, avatar or edit-notification write happens.
      if (!preview) {
        this.#logger.debug('operator-tombstoned interaction skipped', {
          interactionId: existing?.id ?? null,
          siloAccountId: account.id,
          siloItemId,
        });
      }
      return {
        outcome: 'unchanged',
        targets: [],
        stagedForRedelivery: false,
        targetCount: 0,
        requeuedTargetCount: 0,
        mintedPage: false,
      };
    }
    // A tombstoned page keeps its last snapshot: avatar fan-out and observation
    // never rewrite its card.
    const snapshotFrozen = existingPage?.state === 'tombstone';
    let profileFields = normalizedAuthorProfile(normalized.authorProfile);
    let values = authorProfileFromSnapshot(profileFields);
    // A recorded interaction with an extension-supplied stable author native id
    // creates or attaches to its one shared author record on this same
    // observation. Refused observations never reach this point.
    let author = await this.#recordAuthor(account, normalized, signal, preview, previewState);
    if (author === undefined && existing?.authorId !== undefined) {
      // An extension that no longer supplies a native id still observes the
      // shared author its interaction already belongs to.
      throwIfRefreshCancelled(signal);
      author =
        previewState?.authorsById.get(existing.authorId) ??
        (await this.#repo.getAuthor(existing.authorId));
      throwIfRefreshCancelled(signal);
    }
    throwIfRefreshCancelled(signal);
    const authorId = author?.id ?? existing?.authorId;
    if (importLike && author !== undefined) {
      // A history snapshot supplies only the facts it observed. Merge field
      // by field so absent bundle fields keep the stored author. An interaction
      // that acquires a shared author keeps absent fields from its own prior
      // snapshot; live polling keeps replace-on-observation semantics.
      const priorSnapshot =
        existing !== undefined && existing.authorId !== authorId
          ? authorProfileFromSnapshot(existing)
          : {};
      const merged: AuthorProfileValues = {
        ...priorSnapshot,
        ...(author.displayName === undefined ? {} : { displayName: author.displayName }),
        ...(author.handle === undefined ? {} : { handle: author.handle }),
        ...(author.profileUrl === undefined ? {} : { profileUrl: author.profileUrl }),
        ...(values.displayName === undefined ? {} : { displayName: values.displayName }),
        ...(values.handle === undefined ? {} : { handle: values.handle }),
        ...(values.profileUrl === undefined ? {} : { profileUrl: values.profileUrl }),
      };
      values = merged;
      profileFields = authorProfileSnapshot(merged);
    }
    const linkChanged = existing !== undefined && existing.authorId !== authorId;
    // The re-send hash covers the semantic interaction only. A profile is a
    // presentation snapshot: a new one refreshes the stored row and its page
    // without turning into a redelivery.
    const contentChanged = existing !== undefined && existing.contentHash !== hash;
    // A tombstoned page keeps its rendered card, so a different observed
    // profile is not a change to that interaction (whether or not it has an
    // author record).
    // Shared-author profile fan-out and avatar completion write only live
    // source pages. A page-less interaction keeps its creation-time snapshot
    // (and a tombstoned page keeps its last snapshot), so a difference from
    // the author record is not a change to this interaction. Interactions
    // without a shared author still write their own snapshot on observation.
    const authorOwnsSnapshot = authorId === undefined || existingPage?.state === 'live';
    const profileChanged =
      existing !== undefined &&
      authorOwnsSnapshot &&
      !snapshotFrozen &&
      !sameAuthorProfileText(existing, profileFields);
    const avatarSnapshotChanged =
      existing !== undefined &&
      author !== undefined &&
      authorOwnsSnapshot &&
      !snapshotFrozen &&
      (existing.authorAvatarUrl !== author.avatarUrl ||
        existing.avatarVersion !== author.avatarVersion);
    const unchanged =
      existing !== undefined &&
      !contentChanged &&
      !profileChanged &&
      !linkChanged &&
      !avatarSnapshotChanged;

    const avatarFields =
      author === undefined || snapshotFrozen
        ? {}
        : {
            ...(author.avatarUrl === undefined
              ? {}
              : { authorAvatarUrl: author.avatarUrl }),
            avatarVersion: author.avatarVersion,
          };

    const fields = {
      siloAccountId: account.id,
      siloItemId,
      type,
      authorIdentity: normalized.authorIdentity,
      ...(authorId === undefined ? {} : { authorId }),
      ...avatarFields,
      body: normalized.body,
      siloPermalink: normalized.siloPermalink,
      publishedAt: normalized.publishedAt,
      links: normalized.links,
      contentHash: hash,
    };

    // A new interaction is persisted at once. An edit updates the stored
    // interaction only after its targets are staged and created: if the
    // process stops partway, the old hash still makes the next poll repeat the
    // whole edit instead of skipping the re-notification. The previous
    // profile keys are dropped from the base so an absent value clears them.
    //
    // For an interaction that belongs to a shared author, the snapshot text is
    // owned by the serialized author-profile write below. The direct content
    // write leaves the stored snapshot text alone; the fan-out then copies the
    // one observed profile into every live snapshot of that author, including
    // this one. Interactions without an author keep their per-interaction
    // profile write here.
    let interaction: InteractionRecord;
    if (existing === undefined) {
      if (preview) {
        // The write path creates this row before computing targets. The dry
        // run only needs its fields to choose the same target branch.
        const previewNow = this.#clock.now();
        interaction = {
          id: `preview-new-interaction:${previewState?.nextSyntheticId ?? 0}`,
          avatarVersion: 0,
          createdAt: previewNow,
          updatedAt: previewNow,
          ...fields,
          ...profileFields,
        };
        if (previewState !== undefined) previewState.nextSyntheticId += 1;
      } else {
        throwIfRefreshCancelled(signal);
        interaction = await this.#repo.createInteraction({ ...fields, ...profileFields });
      }
    } else if (authorId === undefined) {
      interaction = snapshotFrozen
        ? { ...existing, ...fields }
        : { ...withoutAuthorProfile(existing), ...fields, ...profileFields };
    } else {
      // The shared author owns the text snapshot through the profile fan-out
      // below; this write only carries the interaction's own fields and the
      // current avatar snapshot for a live page.
      const base = snapshotFrozen ? existing : withoutAvatarSnapshot(existing);
      interaction = { ...base, ...fields };
    }

    const computed = computeTargets(normalized.links, this.#ownSiteDomains, {
      siloPermalink: normalized.siloPermalink,
      mappings: targetContext.mappings,
      canonicalizeSiloUrl: targetContext.canonicalizeSiloUrl,
      expandLinkUrl: targetContext.expandLinkUrl,
    });

    let page =
      existingPage ??
      (preview && existing === undefined
        ? undefined
        : await this.#repo.findSourcePageByInteraction(interaction.id));
    throwIfRefreshCancelled(signal);
    let minted: SourcePageRecord | undefined;
    /** Targets the page had before this observation; the rows an edit re-notifies. */
    let existingTargets: readonly TargetRecord[] = [];
    let targets: TargetRecord[] = [];
    let plannedTargetCount = 0;
    let wouldMint = false;
    if (page === undefined) {
      if (interaction.goneAt !== undefined) {
        // A gone interaction never gains a source page, even when a fresh
        // observation reports it again or supplies a link. The record still
        // updates, so operator views explain the gone subject.
      } else if (computed.length > 0) {
        // The source page and its complete first target batch are one atomic
        // write. The rows start unsent; the poll's pending-delivery path sends
        // them only after that transaction commits.
        plannedTargetCount = new Set(computed.map((target) => target.url)).size;
        wouldMint = true;
        if (!preview) {
          throwIfRefreshCancelled(signal);
          const created = await this.#mintSourcePage(account, interaction, computed, signal);
          page = created.page;
          minted = page;
          targets = [...created.targets];
        }
      }
      // An empty target set leaves the interaction targetless: no source page,
      // no target row and no delivery. A later observation or edit retries
      // this branch once it computes a non-empty target set.
    } else {
      existingTargets = await this.#repo.listTargets(page.id);
      throwIfRefreshCancelled(signal);
      const knownUrls = new Set(existingTargets.map((target) => target.targetUrl));
      plannedTargetCount = new Set(
        computed.map((target) => target.url).filter((url) => !knownUrls.has(url)),
      ).size;
      // Target computation consults the current active mappings even when the
      // interaction is unchanged: a mapping imported or discovered after the
      // interaction was recorded must still add its target row.
      if (!preview) {
        targets = await this.#createMissingTargets(page.id, computed, existingTargets, signal);
      }
    }

    if (preview) {
      const outcome =
        existing === undefined
          ? 'created'
          : unchanged && !wouldMint
            ? 'unchanged'
            : 'updated';
      if (previewState !== undefined) {
        if (existing === undefined) {
          previewState.interactionsById.set(interaction.id, interaction);
          if (wouldMint) previewState.livePreviewInteractions.add(interaction.id);
        } else {
          previewState.existingInteractionIdBySiloItem.set(
            `${account.id}\u0000${siloItemId}`,
            existing.id,
          );
          const directlyUpdated =
            !unchanged && (authorId === undefined || contentChanged || linkChanged);
          previewState.interactionsById.set(
            existing.id,
            directlyUpdated
              ? interaction
              : (previewState.interactionsById.get(existing.id) ?? existing),
          );
        }
        if (author !== undefined) {
          await this.#applyPreviewAuthorProfile(previewState, author, values);
        }
      }
      return {
        outcome,
        // A preview never mints a page or creates a target row. It reports the
        // same branches and counts the write path would take.
        page: undefined,
        targets: [],
        stagedForRedelivery: existing !== undefined && contentChanged,
        targetCount: plannedTargetCount,
        requeuedTargetCount: existing !== undefined && contentChanged ? existingTargets.length : 0,
        mintedPage: wouldMint,
      };
    }

    if (computed.length === 0 && (existing === undefined || contentChanged)) {
      this.#logger.info('interaction produced no targets', {
        interactionId: interaction.id,
        siloAccountId: account.id,
        extensionId: account.extensionId,
        siloItemId,
        siloPermalink: normalized.siloPermalink,
        reason:
          'no current link or active syndication mapping points at one of the configured own-site URLs',
        remainingTargetCount: 0,
        previouslyNotifiedTargetCount: existingTargets.length,
      });
    }

    if (existing !== undefined && contentChanged) {
      // An edit is a new notification to every target this page ever had:
      // ones still linked, ones removed by the edit, and ones whose previous
      // attempt was skipped or failed. The attempt history stays on the row.
      // A page minted by this observation has no earlier targets to stage.
      for (const target of existingTargets) {
        // A cancelled refresh stops before staging the next target. Targets
        // already staged stay durable for the ordinary delivery loop.
        throwIfRefreshCancelled(signal);
        await this.#stageForRedelivery(target, 'interaction edited');
        this.#delivery.markForRediscovery(target.id);
      }
    }
    throwIfRefreshCancelled(signal);
    if (
      existing !== undefined &&
      !unchanged &&
      (authorId === undefined || contentChanged || linkChanged)
    ) {
      // A profile-only change reaches this write without staging any target,
      // and an author-linked interaction gets its snapshot text from the
      // shared author-profile write below.
      await this.#repo.updateInteraction(interaction);
    }

    throwIfRefreshCancelled(signal);
    // Avatar work is queued after the interaction and its targets are safely
    // recorded. It never blocks a poll's delivery path, and with no storage
    // configured every avatar input is ignored.
    if (author !== undefined) {
      const avatar = normalized.authorProfile?.avatar;
      // A history observation without avatar bytes (none/unavailable) carries
      // no avatar information; it must not cancel or replace stored work.
      if (!importLike || avatar !== undefined) {
        await this.#applyAvatarWork(author.id, account.id, avatar, signal);
      }
    }

    throwIfRefreshCancelled(signal);
    if (author !== undefined) {
      // The one shared internal write path for a successful profile
      // observation: replace the author's latest text profile and fan changed
      // fields into every live interaction snapshot of that author, atomically.
      // Later author refresh reuses this repository operation unchanged.
      const applied = await this.#repo.applyAuthorProfile(author.id, values);
      throwIfRefreshCancelled(signal);
      if (applied.changed) {
        this.#logger.info('author profile observed', {
          authorId: applied.author.id,
          extensionId: applied.author.extensionId,
          authorNativeId: applied.author.authorNativeId,
          authorIdentity: applied.author.authorIdentity,
          siloAccountId: account.id,
          ...values,
          interactionsUpdated: applied.interactionsUpdated,
        });
      }
      // A successful ordinary observation (poll item or source-page refetch)
      // clears a permanent-unavailable mark and resumes the schedule. For an
      // author that is not marked unavailable this is a no-op, so an
      // observation never postpones an already scheduled refresh.
      await this.#repo.clearAuthorUnavailable(
        author.id,
        nextAuthorRefreshAt(this.#clock.now(), this.#random),
      );
      throwIfRefreshCancelled(signal);
    }

    const outcome =
      existing === undefined
        ? 'created'
        : unchanged && minted === undefined
          ? 'unchanged'
          : 'updated';
    if (outcome === 'created' || outcome === 'updated') {
      this.#logger.info(`interaction ${outcome}`, {
        interactionId: interaction.id,
        siloAccountId: account.id,
        extensionId: account.extensionId,
        siloItemId,
        type,
        authorIdentity: normalized.authorIdentity,
        siloPermalink: normalized.siloPermalink,
        previousType: existing?.type ?? null,
        sourcePageId: page?.id ?? null,
        sourcePageOpaqueId: page?.opaqueId ?? null,
        sourceUrl: page === undefined ? null : this.sourceUrl(page.opaqueId),
        targetsCreated: targets.length,
        targetCount: existingTargets.length + targets.length,
        currentTargetCount: computed.length,
      });
    } else {
      this.#logger.debug('interaction unchanged', {
        interactionId: interaction.id,
        siloAccountId: account.id,
        extensionId: account.extensionId,
        siloItemId,
        type,
      });
    }

    return {
      outcome,
      page: minted,
      targets,
      stagedForRedelivery: existing !== undefined && contentChanged,
      targetCount: targets.length,
      requeuedTargetCount: existing !== undefined && contentChanged ? existingTargets.length : 0,
      mintedPage: minted !== undefined,
    };
  }

  /**
   * Find or create the shared author record for one recorded interaction
   * observation. Updating its latest text profile and fanning the change out to
   * live snapshots is the separate `applyAuthorProfile` write that ends the
   * observation. Extensions without a native id (or a blank one) keep
   * per-interaction behaviour and get no record.
   */
  async #recordAuthor(
    account: SiloAccountRecord,
    normalized: NormalizedItem,
    signal?: AbortSignal,
    preview = false,
    previewState?: PreviewImportState,
  ): Promise<AuthorRecord | undefined> {
    throwIfRefreshCancelled(signal);
    const nativeId = normalized.authorNativeId;
    if (nativeId === undefined || nativeId.trim() === '') return undefined;
    const values = authorProfileFromSnapshot(normalizedAuthorProfile(normalized.authorProfile));
    const previewKey = `${account.extensionId}\u0000${nativeId}`;
    let author =
      previewState?.authorsByNativeId.get(previewKey) ??
      (await this.#repo.findAuthorByNativeId(account.extensionId, nativeId));
    throwIfRefreshCancelled(signal);
    if (author === undefined && preview) {
      const now = this.#clock.now();
      // The write path creates the author and uses its id to link the
      // interaction. The dry run needs only the same profile/avatar values;
      // its synthetic id can never match an existing interaction.
      const synthetic: AuthorRecord = {
        id: `preview-author:${nativeId}`,
        extensionId: account.extensionId,
        authorNativeId: nativeId,
        authorIdentity: normalized.authorIdentity,
        ...values,
        avatarVersion: 0,
        refresh: { consecutiveFailures: 0 },
        createdAt: now,
        updatedAt: now,
      };
      previewState?.authorsByNativeId.set(previewKey, synthetic);
      previewState?.authorsById.set(synthetic.id, synthetic);
      return synthetic;
    }
    if (author === undefined) {
      try {
        throwIfRefreshCancelled(signal);
        author = await this.#repo.createAuthor({
          extensionId: account.extensionId,
          authorNativeId: nativeId,
          authorIdentity: normalized.authorIdentity,
          ...values,
          // The first automatic refresh is due about 24 hours after the first
          // observation, with the same ±10% jitter as every later one.
          refresh: {
            nextDueAt: nextAuthorRefreshAt(this.#clock.now(), this.#random),
          },
        });
        this.#logger.info('author recorded', {
          authorId: author.id,
          extensionId: author.extensionId,
          authorNativeId: author.authorNativeId,
          authorIdentity: author.authorIdentity,
          siloAccountId: account.id,
        });
        return author;
      } catch (error) {
        // Two observations of the same new author can race; the uniqueness of
        // the key is the arbiter and the loser joins the winner's record.
        throwIfRefreshCancelled(signal);
        if (!(error instanceof UniqueViolationError)) throw error;
        author = await this.#repo.findAuthorByNativeId(account.extensionId, nativeId);
        if (author === undefined) throw error;
      }
    }
    if (previewState !== undefined) {
      previewState.authorsByNativeId.set(previewKey, author);
      previewState.authorsById.set(author.id, author);
    }
    return author;
  }

  /**
   * Simulate the profile write a preview omits, so later observations in the
   * same dry run see the author record and live snapshots a commit would have
   * written. Only the in-memory preview state is changed.
   */
  async #applyPreviewAuthorProfile(
    previewState: PreviewImportState,
    author: AuthorRecord,
    values: AuthorProfileValues,
  ): Promise<void> {
    const snapshot = authorProfileSnapshot(values);
    const updatedAuthor: AuthorRecord = {
      ...withoutAuthorProfileValues(author),
      ...snapshot,
    };
    previewState.authorsById.set(updatedAuthor.id, updatedAuthor);
    previewState.authorsByNativeId.set(
      `${updatedAuthor.extensionId}\u0000${updatedAuthor.authorNativeId}`,
      updatedAuthor,
    );

    const candidates = new Map<string, InteractionRecord>();
    if (!updatedAuthor.id.startsWith('preview-author:')) {
      for (const interaction of await this.#repo.listInteractionsByAuthor(updatedAuthor.id)) {
        candidates.set(interaction.id, interaction);
      }
    }
    for (const interaction of previewState.interactionsById.values()) {
      if (interaction.authorId === updatedAuthor.id) {
        candidates.set(interaction.id, interaction);
      }
    }
    for (const interaction of candidates.values()) {
      let live = previewState.livePreviewInteractions.has(interaction.id);
      if (!live && !interaction.id.startsWith('preview-new-interaction:')) {
        live = (await this.#repo.findSourcePageByInteraction(interaction.id))?.state === 'live';
      }
      if (!live) continue;
      const updatedInteraction: InteractionRecord = {
        ...withoutAuthorProfile(interaction),
        ...snapshot,
      };
      previewState.interactionsById.set(interaction.id, updatedInteraction);
      previewState.existingInteractionIdBySiloItem.set(
        `${updatedInteraction.siloAccountId}\u0000${updatedInteraction.siloItemId}`,
        updatedInteraction.id,
      );
    }
  }

  /**
   * Serialize avatar writes for one author. A newer observation, a tombstone
   * and an upload completion for the same person can then never interleave
   * their version check and their write.
   */
  #withAuthorAvatarLock<T>(authorId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#avatarChains.get(authorId) ?? Promise.resolve();
    const operation = previous.then(run, run);
    const settled = operation.then(
      () => undefined,
      () => undefined,
    );
    this.#avatarChains.set(authorId, settled);
    void settled.then(() => {
      if (this.#avatarChains.get(authorId) === settled) this.#avatarChains.delete(authorId);
    });
    return operation;
  }

  /** Serialize every per-item observation of one silo account. */
  #withAccountObservation<T>(siloAccountId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#observationChains.get(siloAccountId) ?? Promise.resolve();
    const operation = previous.then(run, run);
    const settled = operation.then(
      () => undefined,
      () => undefined,
    );
    this.#observationChains.set(siloAccountId, settled);
    void settled.then(() => {
      if (this.#observationChains.get(siloAccountId) === settled) {
        this.#observationChains.delete(siloAccountId);
      }
    });
    return operation;
  }

  /**
   * Apply the avatar candidate of one author refresh's profile through the
   * same author-level avatar lifecycle every poll observation uses: the
   * per-author lock, version advancement, job replacement or cancellation and
   * the avatar-loop wake. Work is durable before this resolves; download and
   * upload stay background work. The returned outcome feeds the refresh
   * summary.
   */
  observeAuthorAvatar(
    authorId: string,
    avatar: AuthorAvatar | undefined,
    siloAccountId?: string,
  ): Promise<AuthorAvatarObservation> {
    return this.#applyAvatarWork(authorId, siloAccountId, avatar);
  }

  /**
   * Compare one author observation's avatar with the author's stored avatar
   * state and pending job. Valid changed bytes become a durable upload job for
   * a new author avatar version; an observation already matching the uploaded
   * URL needs no work; invalid, absent, or superseding observations cancel
   * pending work so an in-flight completion for the old version is stale.
   */
  async #applyAvatarWork(
    authorId: string,
    siloAccountId: string | undefined,
    avatar: AuthorAvatar | undefined,
    signal?: AbortSignal,
  ): Promise<AuthorAvatarObservation> {
    throwIfRefreshCancelled(signal);
    const uploader = this.#avatarStorage;
    if (uploader === undefined) {
      return { outcome: 'skipped', reason: 'avatar storage is not configured' };
    }
    return this.#withAuthorAvatarLock(authorId, async (): Promise<AuthorAvatarObservation> => {
      throwIfRefreshCancelled(signal);
      const current = await this.#repo.getAuthor(authorId);
      throwIfRefreshCancelled(signal);
      if (current === undefined) {
        return { outcome: 'skipped', reason: 'the author no longer exists' };
      }
      // An author with no live source page runs no avatar work: no download,
      // no upload, no job and no version change.
      if (!(await this.#repo.authorHasLiveSourcePage(authorId))) {
        return { outcome: 'skipped', reason: 'the author has no live source page' };
      }
      throwIfRefreshCancelled(signal);
      const pending = await this.#repo.getAvatarJob(authorId);
      throwIfRefreshCancelled(signal);

      if (avatar === undefined) {
        if (pending !== undefined) {
          await this.#cancelAuthorAvatarWork(
            authorId,
            'the new observation carries no avatar',
            signal,
          );
          return { outcome: 'cancelled', reason: 'the new observation carries no avatar' };
        }
        return { outcome: 'none' };
      }
      if (avatar.kind === 'descriptor') {
        const descriptor =
          typeof avatar.descriptor === 'string' ? avatar.descriptor : '';
        if (descriptor.trim() === '') {
          throwIfRefreshCancelled(signal);
          await this.#discardInvalidAvatar(
            siloAccountId,
            authorId,
            pending,
            {
              mode: 'download',
              reason: 'invalid-descriptor',
              detail: 'an avatar download descriptor must be a non-empty string',
            },
            signal,
          );
          return { outcome: 'discarded', reason: 'invalid-descriptor' };
        }
        const samePendingDownload =
          pending !== undefined &&
          pending.mode === 'download' &&
          pending.descriptor === descriptor &&
          pending.snapshotVersion === current.avatarVersion;
        if (samePendingDownload) {
          // Re-observing the same descriptor keeps the job id, attempts and
          // backoff. If it is already due, nudge the loop in case it is asleep.
          throwIfRefreshCancelled(signal);
          if (pending.nextAttemptAt.getTime() <= this.#clock.now().getTime()) {
            this.#onAvatarWork?.();
          }
          return {
            outcome: 'kept',
            mode: 'download',
            jobId: pending.id,
            version: pending.snapshotVersion,
          };
        }
        throwIfRefreshCancelled(signal);
        const advanced = await this.#repo.advanceAuthorAvatarVersion(
          authorId,
          current.avatarVersion,
        );
        throwIfRefreshCancelled(signal);
        if (advanced === undefined) {
          return { outcome: 'skipped', reason: 'the author avatar version moved on' };
        }
        throwIfRefreshCancelled(signal);
        const job = await this.#repo.replaceAvatarJob({
          authorId,
          mode: 'download',
          descriptor,
          snapshotVersion: advanced.avatarVersion,
          nextAttemptAt: this.#clock.now(),
        });
        this.#logger.info('avatar job enqueued', {
          jobId: job.id,
          authorId,
          siloAccountId: siloAccountId ?? null,
          mode: 'download',
          attempt: 0,
          snapshotVersion: advanced.avatarVersion,
          nextAttemptAt: job.nextAttemptAt.toISOString(),
          replacedJobId: pending?.id ?? null,
        });
        this.#onAvatarWork?.();
        return {
          outcome: 'enqueued',
          mode: 'download',
          jobId: job.id,
          version: advanced.avatarVersion,
        };
      }

      const bytes = avatar.bytes;
      if (!(bytes instanceof Uint8Array)) {
        throwIfRefreshCancelled(signal);
        await this.#discardInvalidAvatar(
          siloAccountId,
          authorId,
          pending,
          {
            reason: 'unsupported-format',
            detail: 'avatar bytes must be a Uint8Array',
          },
          signal,
        );
        return { outcome: 'discarded', reason: 'unsupported-format' };
      }
      const inspection = inspectAvatarImage(bytes, avatar.mediaType);
      if (!inspection.ok) {
        throwIfRefreshCancelled(signal);
        await this.#discardInvalidAvatar(
          siloAccountId,
          authorId,
          pending,
          {
            reason: inspection.reason,
            detail: inspection.detail,
            byteLength: bytes.byteLength,
            ...(typeof avatar.mediaType === 'string'
              ? { declaredMediaType: avatar.mediaType }
              : {}),
          },
          signal,
        );
        return { outcome: 'discarded', reason: inspection.reason };
      }
      const inspected = inspection.avatar;
      const publicUrl = uploader.publicUrl(inspected.key);

      if (current.avatarUrl === publicUrl) {
        // The bytes are already the published avatar. Any pending job for this
        // author is older or duplicate work and is stopped; the attempts of
        // a job are never reset.
        if (pending !== undefined) {
          throwIfRefreshCancelled(signal);
          await this.#cancelAuthorAvatarWork(
            authorId,
            'the observation matches the already uploaded avatar',
            signal,
          );
          return {
            outcome: 'cancelled',
            reason: 'the observation matches the already uploaded avatar',
          };
        }
        return { outcome: 'kept', reason: 'the observation matches the already uploaded avatar' };
      }

      const samePendingUpload =
        pending !== undefined &&
        pending.mode === 'upload' &&
        pending.contentHash === inspected.contentHash &&
        pending.mediaType === inspected.mediaType &&
        pending.snapshotVersion === current.avatarVersion;
      if (samePendingUpload) {
        // Identical bytes still awaiting upload keep their job id, attempts, and
        // backoff. If it is already due, nudge the loop in case it is sleeping.
        throwIfRefreshCancelled(signal);
        if (pending.nextAttemptAt.getTime() <= this.#clock.now().getTime()) {
          this.#onAvatarWork?.();
        }
        return {
          outcome: 'kept',
          mode: 'upload',
          jobId: pending.id,
          version: pending.snapshotVersion,
        };
      }

      throwIfRefreshCancelled(signal);
      const advanced = await this.#repo.advanceAuthorAvatarVersion(
        authorId,
        current.avatarVersion,
      );
      throwIfRefreshCancelled(signal);
      if (advanced === undefined) {
        return { outcome: 'skipped', reason: 'the author avatar version moved on' };
      }
      throwIfRefreshCancelled(signal);
      const job = await this.#repo.replaceAvatarJob({
        authorId,
        mode: 'upload',
        bytes,
        mediaType: inspected.mediaType,
        contentHash: inspected.contentHash,
        snapshotVersion: advanced.avatarVersion,
        nextAttemptAt: this.#clock.now(),
      });
      this.#logger.info('avatar job enqueued', {
        jobId: job.id,
        authorId,
        siloAccountId: siloAccountId ?? null,
        mode: 'upload',
        attempt: 0,
        contentHash: inspected.contentHash,
        contentType: inspected.mediaType,
        byteLength: inspected.byteLength,
        snapshotVersion: advanced.avatarVersion,
        nextAttemptAt: job.nextAttemptAt.toISOString(),
        replacedJobId: pending?.id ?? null,
      });
      this.#onAvatarWork?.();
      return {
        outcome: 'enqueued',
        mode: 'upload',
        jobId: job.id,
        version: advanced.avatarVersion,
      };
    });
  }

  /**
   * Delete an author's pending job and advance the author avatar version so
   * in-flight work is stale and every live snapshot records the new version.
   */
  async #cancelAuthorAvatarWork(
    authorId: string,
    reason: string,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfRefreshCancelled(signal);
    const current = await this.#repo.getAuthor(authorId);
    throwIfRefreshCancelled(signal);
    if (current === undefined) return;
    const pending = await this.#repo.getAvatarJob(authorId);
    throwIfRefreshCancelled(signal);
    if (pending !== undefined) {
      await this.#repo.deleteAvatarJob(pending.id);
    }
    throwIfRefreshCancelled(signal);
    const advanced = await this.#repo.advanceAuthorAvatarVersion(authorId, current.avatarVersion);
    if (pending !== undefined) {
      this.#logger.info('avatar job discarded as stale', {
        jobId: pending.id,
        authorId,
        mode: pending.mode,
        snapshotVersion: pending.snapshotVersion,
        nextVersion: advanced?.avatarVersion ?? current.avatarVersion + 1,
        reason,
      });
    }
  }

  async #discardInvalidAvatar(
    siloAccountId: string | undefined,
    authorId: string,
    pending: AvatarJobRecord | undefined,
    details: {
      readonly reason: string;
      readonly detail: string;
      readonly byteLength?: number;
      readonly declaredMediaType?: string;
      readonly mode?: AvatarJobRecord['mode'];
    },
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfRefreshCancelled(signal);
    if (pending !== undefined) {
      await this.#cancelAuthorAvatarWork(
        authorId,
        'the new observation is not a usable avatar',
        signal,
      );
    }
    throwIfRefreshCancelled(signal);
    this.#logger.warn('avatar permanently discarded', {
      authorId,
      siloAccountId: siloAccountId ?? null,
      mode: details.mode ?? pending?.mode ?? 'upload',
      reason: details.reason,
      detail: details.detail,
      ...(details.byteLength === undefined ? {} : { byteLength: details.byteLength }),
      ...(details.declaredMediaType === undefined
        ? {}
        : { declaredMediaType: details.declaredMediaType }),
      ...(pending === undefined ? {} : { jobId: pending.id }),
    });
  }

  /**
   * Recompute every recorded interaction's targets against the current own-site
   * configuration and active mappings. Mapping import and discovery call this
   * when the mapping table changes; the service calls it once at startup after
   * configuration is loaded. A page-less interaction whose target set becomes
   * non-empty is promoted through the shared atomic page-plus-first-targets
   * write. Existing live pages gain missing target rows, and existing target
   * rows are left alone: they are the record of what was previously notified,
   * and a mapping that disappeared must not delete them. Every newly created
   * target row is `unsent` and is delivered by the normal pending run.
   */
  async recalculateTargetsForRecordedInteractions(): Promise<void> {
    const mappings = await this.#repo.listSyndicationMappings({ activeOnly: true });
    for (const account of await this.#repo.listSiloAccounts()) {
      const canonicalizeSiloUrl = this.#canonicalizeFor(account);
      const expandLinkUrl = this.#expandLinkUrlFor(account);
      for (const interaction of await this.#repo.listInteractions(account.id)) {
        const page = await this.#repo.findSourcePageByInteraction(interaction.id);
        if (page?.state === 'tombstone' || interaction.goneAt !== undefined) continue;
        const computed = computeTargets(interaction.links, this.#ownSiteDomains, {
          siloPermalink: interaction.siloPermalink,
          mappings,
          canonicalizeSiloUrl,
          expandLinkUrl,
        });
        if (computed.length === 0) continue;
        if (page === undefined) {
          const verdict = await this.#promotionAvailability(account, interaction);
          if (verdict === 'defer') continue;
          if (verdict === 'gone') {
            await this.#markInteractionGone(account, interaction);
            continue;
          }
          await this.#promoteTargetlessInteraction(account, interaction, computed);
          continue;
        }
        await this.#createMissingTargets(
          page.id,
          computed,
          await this.#repo.listTargets(page.id),
        );
      }
    }
  }

  /**
   * Decide whether a dormant targetless interaction may be promoted by a
   * recalculation that has no fresh silo observation. Only a registered
   * extension that explicitly declares no single-item fetch may `proceed`
   * without asking, using stored data optimistically; a supporting extension
   * proceeds only after an `ok` answer. An unregistered extension or an
   * undeclared capability defers. A supporting extension defers whenever the
   * shared access module cannot hand out a credential, including a disabled or
   * disconnected account, a missing, errored or unreadable credential, a
   * temporary `unavailable` answer and a thrown fetch. Those cases wait instead
   * of minting a page from data that may belong to a deleted subject. A
   * `deleted` answer is `gone`.
   */
  async #promotionAvailability(
    account: SiloAccountRecord,
    interaction: InteractionRecord,
  ): Promise<PromotionVerdict> {
    const extension = this.#registry.get(account.extensionId);
    if (extension === undefined) {
      this.#logger.warn('promotion deferred: the extension is not registered', {
        interactionId: interaction.id,
        siloAccountId: account.id,
        extensionId: account.extensionId,
        siloItemId: interaction.siloItemId,
        state: 'targetless',
        reason: 'no registered extension can check whether the subject still exists',
      });
      return 'defer';
    }
    if (extension.capabilities.supportsSingleItemFetch === false) {
      // The extension explicitly has no single-item fetch: stored data is the
      // best available source and the interaction proceeds optimistically.
      return 'proceed';
    }
    if (extension.capabilities.supportsSingleItemFetch !== true) {
      // An undeclared capability is not an explicit lack of single-item fetch.
      this.#logger.warn('promotion deferred: single-item fetch capability is not declared', {
        interactionId: interaction.id,
        siloAccountId: account.id,
        extensionId: account.extensionId,
        siloItemId: interaction.siloItemId,
        state: 'targetless',
        reason: 'the extension does not explicitly declare whether it can fetch a single item',
      });
      return 'defer';
    }
    const accessed = await this.#accountAccess.credentialFor(account.id);
    if (accessed.kind !== 'credential') {
      this.#logger.warn('promotion deferred: the account cannot provide a usable credential', {
        interactionId: interaction.id,
        siloAccountId: account.id,
        extensionId: account.extensionId,
        siloItemId: interaction.siloItemId,
        state: 'targetless',
        reason: accessed.reason,
      });
      this.#logPromotionDeferred(account, interaction);
      return 'defer';
    }
    const { account: currentAccount, extension: currentExtension, credential } = accessed;
    let availability;
    try {
      availability = await currentExtension.fetchItem(
        this.#extensionContext(),
        currentAccount.identity,
        siloItemId(interaction.siloItemId),
        credential,
      );
    } catch (error) {
      this.#logger.warn('promotion availability check failed', {
        interactionId: interaction.id,
        siloAccountId: account.id,
        extensionId: account.extensionId,
        siloItemId: interaction.siloItemId,
        error: error instanceof Error ? error.message : String(error),
      });
      this.#logPromotionDeferred(account, interaction);
      return 'defer';
    }
    if (availability.kind === 'deleted') return 'gone';
    if (availability.kind === 'unavailable') {
      this.#logPromotionDeferred(account, interaction);
      return 'defer';
    }
    return 'proceed';
  }

  /** Log one silo availability answer that leaves a dormant interaction waiting. */
  #logPromotionDeferred(account: SiloAccountRecord, interaction: InteractionRecord): void {
    this.#logger.warn('promotion deferred: the silo subject is temporarily unavailable', {
      interactionId: interaction.id,
      siloAccountId: account.id,
      extensionId: account.extensionId,
      siloItemId: interaction.siloItemId,
      state: 'targetless',
      reason: 'the availability result was temporarily unavailable or failed',
    });
  }

  /**
   * Persist the gone lifecycle state for a targetless interaction whose silo
   * subject was deleted before its first target. No page, target row or
   * delivery is created, and later promotion attempts skip the interaction.
   */
  async #markInteractionGone(
    account: SiloAccountRecord,
    interaction: InteractionRecord,
  ): Promise<void> {
    const stored = (await this.#repo.getInteraction(interaction.id)) ?? interaction;
    if (stored.goneAt !== undefined) return;
    const goneAt = this.#clock.now();
    await this.#repo.updateInteraction({ ...stored, goneAt });
    this.#logger.info('interaction marked gone', {
      interactionId: stored.id,
      siloAccountId: account.id,
      extensionId: account.extensionId,
      siloItemId: stored.siloItemId,
      type: stored.type,
      authorIdentity: stored.authorIdentity,
      previousState: 'targetless',
      state: 'gone',
      goneAt: goneAt.toISOString(),
      reason: 'the silo reported the subject deleted before any source page existed',
    });
  }

  /**
   * Give a recorded targetless interaction its first source page and complete
   * first target batch in one repository write. Shared by mapping-driven and
   * configuration-driven recalculation.
   */
  async #promoteTargetlessInteraction(
    account: SiloAccountRecord,
    interaction: InteractionRecord,
    computed: readonly ComputedTarget[],
  ): Promise<void> {
    await this.#refreshPromotedPresentation(interaction);
    await this.#mintSourcePage(account, interaction, computed);
  }

  /**
   * Atomically create a live source page and its complete first target batch,
   * then log the mint and every created target. The repository write is the
   * transaction boundary: nothing is logged unless it committed. Shared by the
   * observation path and recalculation-driven promotion.
   */
  async #mintSourcePage(
    account: SiloAccountRecord,
    interaction: InteractionRecord,
    computed: readonly ComputedTarget[],
    signal?: AbortSignal,
  ): Promise<{ readonly page: SourcePageRecord; readonly targets: readonly TargetRecord[] }> {
    throwIfRefreshCancelled(signal);
    const created = await this.#repo.createSourcePageWithTargets(
      {
        interactionId: interaction.id,
        opaqueId: this.#mintOpaqueId(),
        state: 'live',
      },
      computed.map((target) => target.url),
    );
    this.#logger.info('source page minted', {
      sourcePageId: created.page.id,
      interactionId: interaction.id,
      siloAccountId: account.id,
      extensionId: account.extensionId,
      siloItemId: interaction.siloItemId,
      opaqueId: created.page.opaqueId,
      sourceUrl: this.sourceUrl(created.page.opaqueId),
      state: created.page.state,
    });
    for (const target of created.targets) {
      this.#logTargetCreated(target);
    }
    return { page: created.page, targets: [...created.targets] };
  }

  /**
   * A targetless interaction keeps its creation-time presentation snapshot
   * because the ordinary author-profile fan-out reaches only live pages. When
   * a mapping-triggered recalculation gives it its first page, seed that
   * snapshot from the author record's latest profile and uploaded avatar so
   * the new page shows current author presentation.
   */
  async #refreshPromotedPresentation(interaction: InteractionRecord): Promise<void> {
    if (interaction.authorId === undefined) return;
    const author = await this.#repo.getAuthor(interaction.authorId);
    if (author === undefined) return;
    const profile = authorProfileSnapshot(author);
    const avatarChanged =
      interaction.authorAvatarUrl !== author.avatarUrl ||
      interaction.avatarVersion !== author.avatarVersion;
    if (sameAuthorProfileText(interaction, profile) && !avatarChanged) return;
    const updated: InteractionRecord = {
      ...withoutAuthorProfile(withoutAvatarSnapshot(interaction)),
      ...profile,
      ...(author.avatarUrl === undefined ? {} : { authorAvatarUrl: author.avatarUrl }),
      avatarVersion: author.avatarVersion,
    };
    await this.#repo.updateInteraction(updated);
  }

  /**
   * Create the target rows a source page does not have yet. A target row is
   * never removed while its source page lives: it is the record of what was
   * previously notified, including a URL the current links no longer reach.
   */
  async #createMissingTargets(
    sourcePageId: string,
    computed: readonly ComputedTarget[],
    existingTargets: readonly TargetRecord[],
    signal?: AbortSignal,
  ): Promise<TargetRecord[]> {
    throwIfRefreshCancelled(signal);
    const knownUrls = new Set(existingTargets.map((target) => target.targetUrl));
    const created: TargetRecord[] = [];
    for (const target of computed) {
      if (knownUrls.has(target.url)) continue;
      throwIfRefreshCancelled(signal);
      const record = await this.#repo.createTarget({
        sourcePageId,
        targetUrl: target.url,
        state: 'unsent',
        attempts: 0,
      });
      this.#logTargetCreated(record);
      created.push(record);
      knownUrls.add(target.url);
    }
    return created;
  }

  #logTargetCreated(record: TargetRecord): void {
    this.#logger.info('target created', {
      targetId: record.id,
      sourcePageId: record.sourcePageId,
      targetUrl: record.targetUrl,
      state: record.state,
    });
  }

  /** Snapshot the current mappings and URL hooks for one account's targets. */
  async #targetContextFor(account: SiloAccountRecord): Promise<TargetContext> {
    return {
      mappings: await this.#repo.listSyndicationMappings({ activeOnly: true }),
      canonicalizeSiloUrl: this.#canonicalizeFor(account),
      expandLinkUrl: this.#expandLinkUrlFor(account),
    };
  }

  /** The extension's canonicalizer bound to this account's identity. */
  #canonicalizeFor(
    account: SiloAccountRecord,
  ): ((url: string) => string | null) | undefined {
    const extension = this.#registry.get(account.extensionId);
    if (extension === undefined) return undefined;
    return (url) => extension.canonicalizeSiloUrl(url, account.identity);
  }

  /**
   * The extension's optional link wrapper expansion bound to this account's
   * identity (ADR-0033). Absent when the extension does not implement it, so
   * target computation falls back to the published URL exactly as before.
   */
  #expandLinkUrlFor(
    account: SiloAccountRecord,
  ): ((url: string) => string | null) | undefined {
    const extension = this.#registry.get(account.extensionId);
    const expandLinkUrl = extension?.expandLinkUrl;
    if (extension === undefined || expandLinkUrl === undefined) return undefined;
    return (url) => expandLinkUrl.call(extension, url, account.identity);
  }

  #extension(id: string): AnyExtension {
    const extension = this.#registry.get(id);
    if (extension === undefined) {
      throw new Error(`no extension registered: ${id}`);
    }
    return extension;
  }

  #extensionContext(): ExtensionContext {
    return {
      fetch: this.#fetch,
      signal: this.#signal,
      logger: this.#logger,
      avatarsEnabled: this.#avatarStorage !== undefined,
    };
  }

  /**
   * Stage a target as due again, and record the state transition and its cause.
   * The target row stays: it is the record of every target ever notified.
   */
  async #stageForRedelivery(
    target: TargetRecord,
    cause: 'interaction edited' | 'subject deleted' | 'operator tombstone' | 'manual resend',
  ): Promise<TargetRecord> {
    const staged = dueForRedelivery(target);
    await this.#repo.updateTarget(staged);
    this.#logger.info('target queued for redelivery', {
      targetId: target.id,
      sourcePageId: target.sourcePageId,
      targetUrl: target.targetUrl,
      previousState: target.state,
      state: staged.state,
      cause,
    });
    return staged;
  }

  #queueDelivery<T>(run: () => Promise<T>): Promise<T> {
    const operation = this.#deliveryChain.then(run);
    this.#deliveryChain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  #noteExamined(entry: ExaminedItem): void {
    const existing = this.#examinedIndexOf(entry.siloAccountId, entry.siloItemId);
    if (existing !== -1) {
      this.#examined.splice(existing, 1);
    }
    this.#examined.push(entry);
    if (this.#examined.length > MAX_EXAMINED_ITEMS) {
      this.#examined.splice(0, this.#examined.length - MAX_EXAMINED_ITEMS);
    }
  }

  #forgetExamined(siloAccountId: string, siloItemId: string): void {
    const existing = this.#examinedIndexOf(siloAccountId, siloItemId);
    if (existing !== -1) {
      this.#examined.splice(existing, 1);
    }
  }

  #examinedIndexOf(siloAccountId: string, siloItemId: string): number {
    return this.#examined.findIndex(
      (item) => item.siloAccountId === siloAccountId && item.siloItemId === siloItemId,
    );
  }
}

/**
 * The semantic hash of one normalized item, shared by the silo-post and
 * interaction write paths. `kind` is the classification the item was observed
 * as, so a reclassification changes the hash.
 */
function normalizedItemContentHash(kind: Classification, normalized: NormalizedItem): string {
  return contentHash({
    kind,
    authorIdentity: normalized.authorIdentity,
    body: normalized.body,
    siloPermalink: normalized.siloPermalink,
    publishedAt: normalized.publishedAt,
    links: normalized.links,
  });
}

/** Bound on the in-memory explanation feed; it is a view aid, not a store. */
const MAX_EXAMINED_ITEMS = 200;

/**
 * Add the losses an extension reported to those already on the account. A
 * window is keyed by its bounds and explanation, so replaying the same report
 * (for example after a crash before the cursor write) cannot duplicate it.
 */
function mergeLossWindows(
  previous: readonly LossWindow[] | undefined,
  reported: readonly LossWindow[] | undefined,
): readonly LossWindow[] | undefined {
  if (previous === undefined && reported === undefined) return undefined;
  const byKey = new Map<string, LossWindow>();
  for (const window of [...(previous ?? []), ...(reported ?? [])]) {
    const copy = parseLossWindow(window);
    byKey.set(`${copy.from.getTime()}|${copy.to.getTime()}|${copy.reason}`, copy);
  }
  const merged = [...byKey.values()].sort((left, right) => {
    const byFrom = left.from.getTime() - right.from.getTime();
    if (byFrom !== 0) return byFrom;
    const byTo = left.to.getTime() - right.to.getTime();
    if (byTo !== 0) return byTo;
    return left.reason < right.reason ? -1 : left.reason > right.reason ? 1 : 0;
  });
  return merged.length === 0 ? undefined : merged;
}

/** The identity of one loss window, matching the deduplication merge uses. */
function lossWindowKey(window: LossWindow): string {
  return `${window.from.getTime()}|${window.to.getTime()}|${window.reason}`;
}

/**
 * A target made due immediately with no stale outcome from its previous
 * attempt. Its attempt count and last-attempt time stay as the record of that
 * attempt; callers staging a re-notification also tell the delivery service to
 * rediscover the endpoint on the next attempt.
 */
function dueForRedelivery(target: TargetRecord): TargetRecord {
  return { ...target, ...clearedAttemptFields() };
}

/**
 * Stop a cancelled background source page refresh at its next safe point.
 * Ordinary poll, resend and author-refresh work passes no signal, so its
 * behaviour is unchanged. The refresh consumes this rejection as cancellation
 * and logs no finished outcome for it.
 */
function throwIfRefreshCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new Error('source page refresh cancelled');
  }
}

/** Drop the snapshot avatar fields so an author without an uploaded URL clears them. */
function withoutAvatarSnapshot<T extends { authorAvatarUrl?: string }>(
  record: T,
): Omit<T, 'authorAvatarUrl'> {
  const { authorAvatarUrl, ...rest } = record;
  void authorAvatarUrl;
  return rest;
}

/**
 * Why the core declines to propagate an interaction because of silo
 * visibility, or null when it is public. The extension answers whether its silo
 * considers the interaction public; the core decides what that implies, in
 * exactly one place.
 */
function visibilityRefusal(normalized: NormalizedItem): string | null {
  if (!normalized.isPublic) {
    return 'not public on the silo';
  }
  return null;
}

/**
 * The single-item capability gate shared by the request trigger and the queued
 * refresh: a live page, a registered extension that declares single-item fetch,
 * and a connected account with a usable credential.
 */
function sourcePageRefreshEligibility(
  page: SourcePageRecord,
  assessed: SiloAccountAvailability | undefined,
): UsableSiloAccount | undefined {
  if (
    page.state !== 'live' ||
    assessed?.kind !== 'usable' ||
    assessed.extension.capabilities.supportsSingleItemFetch !== true
  ) {
    return undefined;
  }
  return { account: assessed.account, extension: assessed.extension };
}
