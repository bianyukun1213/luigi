import type { DeliveryRunSummary } from '../delivery/delivery.ts';
import { DeliveryService, clearedAttemptFields } from '../delivery/delivery.ts';
import type { DeliveryTransport } from '../delivery/transport.ts';
import type {
  ExtensionContext,
  NormalizedInteraction,
  RedirectAuthorization,
} from '../extension/interface.ts';
import { siloItemId } from '../extension/interface.ts';
import type { AnyExtension, ExtensionRegistry } from '../extension/registry.ts';
import type {
  DeliveryState,
  InteractionRecord,
  Repository,
  SiloAccountRecord,
  SourcePageRecord,
  TargetRecord,
} from '../repository/interface.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { contentHash } from './content-hash.ts';
import type { CredentialCipher } from './credential-cipher.ts';
import { CredentialDecryptionError } from './credential-cipher.ts';
import { InvalidClassificationError } from './errors.ts';
import type { InteractionKind, InteractionType } from './interaction-types.ts';
import { isClassification } from './interaction-types.ts';
import type { Logger } from './logger.ts';
import { silentLogger } from './logger.ts';
import type { OpaqueIdFactory } from './opaque-id.ts';
import { randomOpaqueId, sourceUrlFor } from './opaque-id.ts';
import type { OwnDomains } from './own-sites.ts';
import { ownDomainsFrom } from './own-sites.ts';
import type { CoreServices } from './services.ts';
import type { SourcePageView } from './source-page.ts';
import { renderSourcePage, renderUnavailableSourcePage, sourcePageEtag } from './source-page.ts';
import { computeTargets } from './targets.ts';

export const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

/** What one poll did. Counts are the poll log; the arrays are for tests and the UI. */
export interface PollResult {
  readonly fetched: number;
  readonly ownPosts: number;
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  /** Classified as neither an interaction nor an own post: no record at all. */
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
  readonly state: SourcePageRecord['state'] | 'unavailable';
  readonly statusCode: 200 | 410 | 503;
  readonly contentType: typeof HTML_CONTENT_TYPE;
  readonly html: string;
  /** Strong validator over the rendered bytes, absent for an error page. */
  readonly etag?: string;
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
  readonly kind: InteractionType;
  readonly authorIdentity?: string;
  readonly body?: string;
  readonly reason: string;
  readonly examinedAt: Date;
}

/** Raised when a target that is not failed or errored is asked to be resent. */
export class TargetNotResendableError extends Error {
  readonly targetId: string;
  readonly state: DeliveryState;

  constructor(target: TargetRecord) {
    super(`target ${target.id} is ${target.state}; only failed or errored targets can be resent`);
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
  /**
   * The domains the user configured as their own. Canonicalized once here; the
   * repository keeps no own-site records (ADR-0010).
   */
  readonly ownSites: Iterable<string>;
  readonly mintOpaqueId?: OpaqueIdFactory;
  /** The instrumented client handed to extensions. Ticket 03 wires the real one. */
  readonly fetch?: typeof globalThis.fetch;
}

const uninstrumentedFetch: typeof globalThis.fetch = () => {
  throw new Error('no HTTP client is wired up; the instrumented client arrives with ticket 03');
};

interface RecordOutcome {
  readonly outcome: 'created' | 'updated' | 'unchanged';
  /** The page, when this poll minted one. */
  readonly page?: SourcePageRecord;
  readonly targets: readonly TargetRecord[];
}

/**
 * The walkthrough: an interaction exists on a silo, and a source page serving it
 * is live with a delivery state on each of its targets.
 *
 * The core here owns the interaction-type table, the visibility policy, edit
 * detection, target computation, the source page, and delivery. The extension is
 * asked only what it alone can answer, and is handed nothing from `luigi`'s own
 * URL space.
 */
export class Pipeline {
  readonly #repo: Repository;
  readonly #registry: ExtensionRegistry;
  readonly #delivery: DeliveryService;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #mintOpaqueId: OpaqueIdFactory;
  readonly #fetch: typeof globalThis.fetch;
  readonly #cipher: CredentialCipher;
  readonly #signal: AbortSignal;
  readonly #baseUrl: string;
  readonly #ownDomains: OwnDomains;
  /**
   * Delivery runs are queued behind one another. A poll and the service's
   * delivery loop can both ask for due targets; serializing here means the
   * second run reads the states the first one wrote instead of attempting the
   * same target twice.
   */
  #deliveryChain: Promise<void> = Promise.resolve();
  #examined: ExaminedItem[] = [];

  constructor(options: PipelineOptions) {
    this.#repo = options.repo;
    this.#registry = options.registry;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#mintOpaqueId = options.mintOpaqueId ?? randomOpaqueId;
    this.#fetch = options.fetch ?? uninstrumentedFetch;
    this.#cipher = options.credentialCipher;
    this.#signal = options.signal ?? new AbortController().signal;
    this.#baseUrl = options.baseUrl;
    this.#ownDomains = ownDomainsFrom(options.ownSites);
    this.#delivery = new DeliveryService({
      repo: options.repo,
      transport: options.transport,
      baseUrl: options.baseUrl,
      clock: this.#clock,
      logger: this.#logger,
      signal: this.#signal,
    });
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
        // A fresh grant is polled promptly, like a new account: the quickest way
        // to show the user that the connection works is to use it.
        nextPollAt: undefined,
        pollIntervalMs: undefined,
      };
      await this.#repo.updateSiloAccount(reconnected);
      return reconnected;
    }

    return this.#repo.createSiloAccount({
      extensionId: input.extensionId,
      identity,
      credential,
    });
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
    return disconnected;
  }

  /**
   * Read the account once: classify every item, record what is propagatable,
   * mint a source page per interaction, compute its targets against the
   * configured own sites, then attempt whatever is awaiting delivery.
   */
  async recordPoll(siloAccountId: string): Promise<PollResult> {
    const account = await this.#repo.getSiloAccount(siloAccountId);
    if (account === undefined) {
      throw new Error(`no such silo account: ${siloAccountId}`);
    }
    const extension = this.#extension(account.extensionId);
    const now = this.#clock.now();
    const credential = await this.#credentialForExtensionCall(account);

    const fetched = await extension.fetchItems(
      { ...this.#extensionContext(), cursor: account.cursor },
      account.identity,
      credential,
    );

    const sourcePagesMinted: SourcePageRecord[] = [];
    const targetsCreated: TargetRecord[] = [];
    let ownPosts = 0;
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let dropped = 0;
    let suppressed = 0;

    for (const fetchedItem of fetched.items) {
      const classification = extension.classify(fetchedItem.item, account.identity);
      if (!isClassification(classification)) {
        throw new InvalidClassificationError(extension.id, classification);
      }
      if (classification === null) {
        // No record, and no audit trail beyond this line: persisting every
        // unclassifiable item would grow the store without bound (ADR-0008).
        dropped += 1;
        this.#logger.debug('item classified as nothing', {
          extensionId: extension.id,
          siloItemId: fetchedItem.itemId,
        });
        continue;
      }

      const normalized = extension.normalize(fetchedItem.item, account.identity);

      if (classification === 'own-post') {
        // Stored so the poll does not re-derive it, but it never becomes a
        // Webmention: an own post is what interactions are found on.
        await this.#recordItem(account, fetchedItem.itemId, classification, normalized);
        this.#forgetExamined(account.id, fetchedItem.itemId);
        ownPosts += 1;
        continue;
      }

      const refusal = propagationRefusal(normalized, account.identity.accountId);
      if (refusal !== null) {
        suppressed += 1;
        this.#noteExamined({
          siloAccountId: account.id,
          siloItemId: fetchedItem.itemId,
          kind: classification,
          authorIdentity: normalized.authorIdentity,
          body: normalized.body,
          reason: refusal,
          examinedAt: now,
        });
        this.#logger.debug('interaction produces no Webmention', {
          siloItemId: fetchedItem.itemId,
          reason: refusal,
        });
        continue;
      }

      const recorded = await this.#recordItem(
        account,
        fetchedItem.itemId,
        classification,
        normalized,
      );
      this.#forgetExamined(account.id, fetchedItem.itemId);
      if (recorded.outcome === 'created') created += 1;
      else if (recorded.outcome === 'updated') updated += 1;
      else unchanged += 1;
      if (recorded.page !== undefined) sourcePagesMinted.push(recorded.page);
      targetsCreated.push(...recorded.targets);
    }

    // Read back the row before writing the poll's fields: a reconnect may have
    // replaced the credential and cleared the fault while the silo call was in
    // flight, and this write must not restore the snapshot from before it.
    const latest = (await this.#repo.getSiloAccount(siloAccountId)) ?? account;
    await this.#repo.updateSiloAccount({
      ...latest,
      // The core hands the cursor back unread, so it cannot know that an absent
      // one means "forget my mark"; an extension that means that can return ''.
      cursor: fetched.nextCursor ?? latest.cursor,
      lastPolledAt: now,
    });

    const delivery = await this.deliverPending();

    return {
      fetched: fetched.items.length,
      ownPosts,
      created,
      updated,
      unchanged,
      dropped,
      suppressed,
      sourcePagesMinted,
      targetsCreated,
      delivery,
    };
  }

  /** Attempt every target whose delivery is due, one run at a time. */
  deliverPending(): Promise<DeliveryRunSummary> {
    return this.#queueDelivery(() => this.#delivery.run());
  }

  /**
   * Make one failed or errored target due now and attempt it immediately,
   * without waiting for its retry time or an interaction edit. Only this
   * target's row is changed; it runs on the same queue as ordinary delivery
   * runs so two attempts cannot overlap.
   */
  resendTarget(targetId: string): Promise<TargetRecord | undefined> {
    return this.#queueDelivery(async () => {
      const target = await this.#repo.getTarget(targetId);
      if (target === undefined) {
        return undefined;
      }
      if (target.state !== 'failed' && target.state !== 'error') {
        throw new TargetNotResendableError(target);
      }
      // Staging the target as due clears the previous attempt's outcome, so a
      // view or an interrupted attempt never shows a fresh state beside a
      // stale reason, status code, or endpoint.
      const due = stagedForRedelivery(target);
      await this.#repo.updateTarget(due);
      return this.#delivery.attempt(due);
    });
  }

  /** Items the running process examined that produced no Webmention, oldest first. */
  examinedWithoutWebmention(): readonly ExaminedItem[] {
    return this.#examined.map((item) => ({ ...item }));
  }

  /** Serve one source page. `undefined` means no such page. */
  async renderSourcePage(opaqueId: string): Promise<RenderedSourcePage | undefined> {
    const page = await this.#repo.findSourcePageByOpaqueId(opaqueId);
    if (page === undefined) {
      return undefined;
    }
    const interaction = await this.#repo.getInteraction(page.interactionId);
    if (interaction === undefined) {
      throw new Error(`source page ${page.id} has no interaction`);
    }
    if (interaction.kind === 'own-post') {
      throw new Error(`source page ${page.id} serves an own post, which is never propagatable`);
    }

    const sourceUrl = this.sourceUrl(page.opaqueId);
    const unavailable = (): RenderedSourcePage => ({
      opaqueId: page.opaqueId,
      sourceUrl,
      state: 'unavailable',
      statusCode: 503,
      contentType: HTML_CONTENT_TYPE,
      html: renderUnavailableSourcePage(sourceUrl),
    });

    if (page.state === 'live') {
      const account = await this.#repo.getSiloAccount(interaction.siloAccountId);
      const extension =
        account === undefined ? undefined : this.#registry.get(account.extensionId);
      // A disconnected, disabled, or unreadable account cannot be asked about
      // the subject. Its permanent page still serves the last stored snapshot,
      // which is the promise the URL makes for the interaction's lifetime.
      if (
        account !== undefined &&
        extension !== undefined &&
        extension.capabilities.supportsSingleItemFetch &&
        account.credential !== '' &&
        account.disabledAt === undefined &&
        account.credentialError === undefined
      ) {
        let credential: string | undefined;
        try {
          credential = await this.#credentialForExtensionCall(account);
        } catch (error) {
          if (!(error instanceof CredentialDecryptionError)) throw error;
          // The account fault is recorded by the credential helper. The page
          // itself still serves its stored snapshot.
          credential = undefined;
        }
        if (credential !== undefined) {
          let availability;
          try {
            availability = await extension.fetchItem(
              this.#extensionContext(),
              account.identity,
              siloItemId(interaction.siloItemId),
              credential,
            );
          } catch (error) {
            // A fetch the silo did not answer is an error page, never a gone
            // report: conflating them would re-notify every target during an
            // outage and tombstone a page that is still live.
            this.#logger.warn('refetching the subject of a source page failed', {
              opaqueId: page.opaqueId,
              siloItemId: interaction.siloItemId,
              error: error instanceof Error ? error.message : String(error),
            });
            return unavailable();
          }

          if (availability.kind === 'unavailable') {
            this.#logger.warn('the subject of a source page is temporarily unavailable', {
              opaqueId: page.opaqueId,
              siloItemId: interaction.siloItemId,
            });
            return unavailable();
          }

          if (availability.kind === 'deleted') {
            const becameTombstone = await this.#tombstoneSourcePage(page);
            if (becameTombstone) await this.deliverPending();
          } else {
            const classification = extension.classify(availability.item, account.identity);
            if (!isClassification(classification)) {
              throw new InvalidClassificationError(extension.id, classification);
            }
            if (classification !== null && classification !== 'own-post') {
              const normalized = extension.normalize(availability.item, account.identity);
              if (propagationRefusal(normalized, account.identity.accountId) === null) {
                const recorded = await this.#recordItem(
                  account,
                  interaction.siloItemId,
                  classification,
                  normalized,
                );
                if (recorded.outcome === 'updated') await this.deliverPending();
              }
            }
          }
        }
      }
    }

    const currentPage = (await this.#repo.getSourcePage(page.id)) ?? page;
    const currentInteraction =
      (await this.#repo.getInteraction(page.interactionId)) ?? interaction;
    return this.#renderStoredSourcePage(currentPage, currentInteraction);
  }

  // -- internals -------------------------------------------------------------

  /**
   * Decrypt the stored credential only for the extension call that talks to
   * the silo. A value that cannot be decrypted is this account's fault alone:
   * record that its credential must be entered again and throw a typed failure
   * the scheduler treats as terminal.
   *
   * If a reconnect replaced the credential while this poll was starting, try
   * the fresh one instead of marking the new connection as faulted.
   */
  async #credentialForExtensionCall(account: SiloAccountRecord): Promise<string> {
    let current = account;
    for (;;) {
      try {
        return this.#cipher.decrypt(current.credential);
      } catch (error) {
        if (!(error instanceof CredentialDecryptionError)) {
          throw error;
        }
        const latest = (await this.#repo.getSiloAccount(current.id)) ?? current;
        if (latest.credential !== current.credential) {
          current = latest;
          continue;
        }
        await this.#repo.updateSiloAccount({
          ...latest,
          credentialError: error.message,
        });
        this.#logger.warn('stored credential cannot be decrypted', {
          siloAccountId: current.id,
          extensionId: current.extensionId,
          reason: error.message,
        });
        throw error;
      }
    }
  }

  /**
   * Mark the page gone and make every target row it ever accumulated due
   * again. Returns whether this call performed the transition, so a repeated
   * fetch of an already-tombstoned page notifies nobody.
   */
  async #tombstoneSourcePage(page: SourcePageRecord): Promise<boolean> {
    const latest = await this.#repo.getSourcePage(page.id);
    if (latest === undefined || latest.state !== 'live') {
      return false;
    }
    // Stage the rows before committing the tombstone: if the process stops
    // partway, the page is still live so the next fetch repeats the staging,
    // and the due rows are already durable for the delivery loop.
    const targets = await this.#repo.listTargets(page.id);
    for (const target of targets) {
      await this.#repo.updateTarget(stagedForRedelivery(target));
      this.#delivery.markForRediscovery(target.id);
    }
    await this.#repo.updateSourcePage({ ...latest, state: 'tombstone' });
    return true;
  }

  #renderStoredSourcePage(
    page: SourcePageRecord,
    interaction: InteractionRecord,
  ): RenderedSourcePage {
    if (interaction.kind === 'own-post') {
      throw new Error(`source page ${page.id} serves an own post, which is never propagatable`);
    }
    const sourceUrl = this.sourceUrl(page.opaqueId);
    const view: SourcePageView = {
      sourceUrl,
      kind: interaction.kind,
      body: interaction.body,
      authorIdentity: interaction.authorIdentity,
      siloUrl: interaction.siloUrl,
      publishedAt: interaction.publishedAt,
      targetUrls: computeTargets(interaction.links, this.#ownDomains).map((target) => target.url),
      state: page.state,
    };
    const html = renderSourcePage(view);

    return {
      opaqueId: page.opaqueId,
      sourceUrl,
      state: page.state,
      statusCode: page.state === 'tombstone' ? 410 : 200,
      contentType: HTML_CONTENT_TYPE,
      html,
      etag: sourcePageEtag(html),
    };
  }

  async #recordItem(
    account: SiloAccountRecord,
    siloItemId: string,
    kind: InteractionKind,
    normalized: NormalizedInteraction,
  ): Promise<RecordOutcome> {
    const hash = contentHash({
      kind,
      authorIdentity: normalized.authorIdentity,
      body: normalized.body,
      siloUrl: normalized.siloUrl,
      publishedAt: normalized.publishedAt,
      links: normalized.links,
    });

    const existing = await this.#repo.findInteractionBySiloItem(account.id, siloItemId);
    if (existing !== undefined && existing.contentHash === hash) {
      return { outcome: 'unchanged', targets: [] };
    }

    const fields = {
      siloAccountId: account.id,
      siloItemId,
      kind,
      authorIdentity: normalized.authorIdentity,
      body: normalized.body,
      siloUrl: normalized.siloUrl,
      publishedAt: normalized.publishedAt,
      links: normalized.links,
      contentHash: hash,
    };

    // A new interaction is persisted at once. An edit updates the stored
    // interaction only after its targets are staged and created: if the
    // process stops partway, the old hash still makes the next poll repeat the
    // whole edit instead of skipping the re-notification.
    const interaction: InteractionRecord =
      existing === undefined
        ? await this.#repo.createInteraction(fields)
        : { ...existing, ...fields };

    if (kind === 'own-post') {
      if (existing !== undefined) {
        await this.#repo.updateInteraction(interaction);
      }
      return { outcome: existing === undefined ? 'created' : 'updated', targets: [] };
    }

    let page = await this.#repo.findSourcePageByInteraction(interaction.id);
    let minted: SourcePageRecord | undefined;
    if (page === undefined) {
      // Minted even when the target set is empty: the URL is permanent, so
      // waiting for a target would change a URL a receiver may already have seen.
      page = await this.#repo.createSourcePage({
        interactionId: interaction.id,
        opaqueId: this.#mintOpaqueId(),
        state: 'live',
      });
      minted = page;
    }

    const existingTargets = await this.#repo.listTargets(page.id);
    const knownUrls = new Set(existingTargets.map((target) => target.targetUrl));
    const targets: TargetRecord[] = [];
    for (const target of computeTargets(normalized.links, this.#ownDomains)) {
      if (!knownUrls.has(target.url)) {
        // A target row is never removed while its source page lives: it is the
        // record of what was previously notified.
        const created = await this.#repo.createTarget({
          sourcePageId: page.id,
          targetUrl: target.url,
          state: 'unsent',
          attempts: 0,
        });
        targets.push(created);
        knownUrls.add(target.url);
      }
    }

    if (existing !== undefined) {
      // An edit is a new notification to every target this page ever had:
      // ones still linked, ones removed by the edit, and ones whose previous
      // attempt was skipped or failed. The attempt history stays on the row.
      for (const target of existingTargets) {
        await this.#repo.updateTarget(stagedForRedelivery(target));
        this.#delivery.markForRediscovery(target.id);
      }
      await this.#repo.updateInteraction(interaction);
    }

    return {
      outcome: existing === undefined ? 'created' : 'updated',
      page: minted,
      targets,
    };
  }

  #extension(id: string): AnyExtension {
    const extension = this.#registry.get(id);
    if (extension === undefined) {
      throw new Error(`no extension registered: ${id}`);
    }
    return extension;
  }

  #extensionContext(): ExtensionContext {
    return { fetch: this.#fetch, signal: this.#signal, logger: this.#logger };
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

/** Bound on the in-memory explanation feed; it is a view aid, not a store. */
const MAX_EXAMINED_ITEMS = 200;

/**
 * A target made due immediately with no stale outcome from its previous
 * attempt. Its attempt count and last-attempt time stay as the record of that
 * attempt; callers staging a re-notification also tell the delivery service to
 * rediscover the endpoint on the next attempt.
 */
function stagedForRedelivery(target: TargetRecord): TargetRecord {
  return { ...target, ...clearedAttemptFields() };
}

/**
 * Why the core declines to propagate an interaction, or null to propagate it.
 *
 * The extension answers whether its silo considers the interaction public; the
 * core decides what that implies, in exactly one place. A `like` by the user on
 * their own post is the user's own action, not something to tell them about.
 */
function propagationRefusal(
  normalized: NormalizedInteraction,
  accountId: string,
): string | null {
  if (!normalized.isPublic) {
    return 'not public on the silo';
  }
  if (normalized.authorIdentity === accountId) {
    return "the user's own action";
  }
  return null;
}
