import type { DeliveryRunSummary } from '../delivery/delivery.ts';
import { DeliveryService } from '../delivery/delivery.ts';
import type { DeliveryTransport } from '../delivery/transport.ts';
import type {
  ExtensionContext,
  NormalizedInteraction,
  RedirectAuthorization,
} from '../extension/interface.ts';
import type { AnyExtension, ExtensionRegistry } from '../extension/registry.ts';
import type {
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
import type { InteractionKind } from './interaction-types.ts';
import { isClassification } from './interaction-types.ts';
import type { Logger } from './logger.ts';
import { silentLogger } from './logger.ts';
import type { OpaqueIdFactory } from './opaque-id.ts';
import { randomOpaqueId, sourceUrlFor } from './opaque-id.ts';
import type { OwnDomains } from './own-sites.ts';
import { ownDomainsFrom } from './own-sites.ts';
import type { CoreServices } from './services.ts';
import type { SourcePageView } from './source-page.ts';
import { renderSourcePage } from './source-page.ts';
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
  readonly state: SourcePageRecord['state'];
  readonly contentType: typeof HTML_CONTENT_TYPE;
  readonly html: string;
}

export interface ConnectAccountInput {
  readonly extensionId: string;
  readonly credential: string;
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
   * Complete a redirect credential flow. An extension that needs a token
   * exchange implements `exchangeAuthorizationCode`; otherwise the code the
   * authorization server returned is itself the credential.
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
        ownPosts += 1;
        continue;
      }

      const refusal = propagationRefusal(normalized, account.identity.accountId);
      if (refusal !== null) {
        suppressed += 1;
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
    const run = this.#deliveryChain.then(() => this.#delivery.run());
    this.#deliveryChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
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

    const view: SourcePageView = {
      sourceUrl: this.sourceUrl(page.opaqueId),
      kind: interaction.kind,
      body: interaction.body,
      authorIdentity: interaction.authorIdentity,
      siloUrl: interaction.siloUrl,
      publishedAt: interaction.publishedAt,
      targetUrls: computeTargets(interaction.links, this.#ownDomains).map((target) => target.url),
      state: page.state,
    };

    return {
      opaqueId: page.opaqueId,
      sourceUrl: view.sourceUrl,
      state: page.state,
      contentType: HTML_CONTENT_TYPE,
      html: renderSourcePage(view),
    };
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

    let interaction: InteractionRecord;
    if (existing === undefined) {
      interaction = await this.#repo.createInteraction(fields);
    } else {
      // 05 adds re-notification of every previously notified target on edit.
      interaction = { ...existing, ...fields };
      await this.#repo.updateInteraction(interaction);
    }

    if (kind === 'own-post') {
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

    const targets: TargetRecord[] = [];
    for (const target of computeTargets(normalized.links, this.#ownDomains)) {
      const already = await this.#repo.findTarget(page.id, target.url);
      if (already === undefined) {
        // A target row is never removed while its source page lives: it is the
        // record of what was previously notified.
        targets.push(
          await this.#repo.createTarget({
            sourcePageId: page.id,
            targetUrl: target.url,
            state: 'unsent',
            attempts: 0,
          }),
        );
      }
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
