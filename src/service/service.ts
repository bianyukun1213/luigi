import type { Configuration } from '../config/configuration.ts';
import { formatClientListenAddress, loadServiceSettings } from '../config/configuration.ts';
import { S3AvatarStorage } from '../core/avatar-storage.ts';
import { AvatarWorker } from '../core/avatar-worker.ts';
import { DEFAULT_AVATAR_IDLE_SLEEP_MS } from '../core/avatar-worker.ts';
import type { AuthorRefreshService } from '../core/author-refresh.ts';
import { AuthorRefreshScheduler } from '../core/author-refresh-scheduler.ts';
import { DEFAULT_AUTHOR_REFRESH_IDLE_MS } from '../core/author-refresh-scheduler.ts';
import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import type { CredentialCipher } from '../core/credential-cipher.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import type { OpaqueIdFactory } from '../core/opaque-id.ts';
import { publicBasePath } from '../core/opaque-id.ts';
import { Pipeline } from '../core/pipeline.ts';
import { SiloAccountAccess } from '../core/silo-account-access.ts';
import { DiscoveryCrawler } from '../crawler/discovery-crawler.ts';
import type { AddressLookup } from '../delivery/guarded-fetch.ts';
import { createGuardedFetch } from '../delivery/guarded-fetch.ts';
import { createSafeFetch } from '../delivery/extension-fetch.ts';
import type { DeliveryTransport } from '../delivery/transport.ts';
import { WebmentionTransport } from '../delivery/webmention-transport.ts';
import type { ExtensionRegistry } from '../extension/registry.ts';
import { createExtensionRegistry } from '../extensions/index.ts';
import type { BoundAddress } from '../http/http-server.ts';
import { LuigiHttpServer } from '../http/http-server.ts';
import { AdminSurface } from '../http/admin.ts';
import { renderSourcePageHtml } from '../http/source-page-renderer.ts';
import { SqliteRepository } from '../repository/sqlite.ts';
import { DEFAULT_POLL_IDLE_SLEEP_MS, PollScheduler } from '../scheduling/poll-scheduler.ts';
import { ScheduledLoop } from '../scheduling/scheduled-loop.ts';
import type { WaitUntil } from '../scheduling/scheduled-loop.ts';
import {
  TaskRegistry,
  summarizeAuthorRefresh,
  summarizeAvatars,
  summarizeDelivery,
  summarizeDiscovery,
  summarizePoll,
} from '../scheduling/task-registry.ts';
import { DataDirectoryLock } from './data-directory-lock.ts';

/** How often the h-feed crawler refreshes the syndication mapping store. */
export const DEFAULT_DISCOVERY_INTERVAL_MS = 15 * 60 * 1000;

/**
 * The one running process (ADR-0007, ADR-0012).
 *
 * Startup validates and reads configuration once, validates the encryption key,
 * takes the exclusive data-directory lock, opens and initializes or validates
 * the store, binds the configured listener, and then runs polling and delivery
 * in this same process. Everything the process owns is released by `stop()`,
 * and a failed start releases whatever it had already taken.
 */

export interface ServiceOptions {
  readonly config: Configuration;
  readonly credentialCipher: CredentialCipher;
  /** Defaults to the shipped extension registry configured from `config.extensions`. */
  readonly registry?: ExtensionRegistry;
  /** Defaults to the real Webmention transport with the network-safety rules. */
  readonly transport?: DeliveryTransport;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** The HTTP client handed to extensions. Defaults to the guarded instrumented client. */
  readonly fetch?: typeof globalThis.fetch;
  readonly mintOpaqueId?: OpaqueIdFactory;
  /** Address policy for the default transport and client. Defaults to public addresses only. */
  readonly isAddressAllowed?: (address: string) => boolean;
  readonly lookup?: AddressLookup;
  readonly requestTimeoutMs?: number;
  /** Jitter source for the poll scheduler. Defaults to Math.random. */
  readonly random?: () => number;
  /** Wait used by the delivery, discovery, poll and avatar loops. Defaults to a Croner one-shot timer. */
  readonly waitUntil?: WaitUntil;
  readonly idleSleepMs?: number;
  /** How often the delivery loop looks for due targets. Defaults to 30 seconds. */
  readonly deliveryIntervalMs?: number;
  /** How often the crawler runs discovery. Defaults to {@link DEFAULT_DISCOVERY_INTERVAL_MS}. */
  readonly discoveryIntervalMs?: number;
  /** Upper bound on the avatar loop's wait between checks. Defaults to 30 seconds. */
  readonly avatarIdleSleepMs?: number;
  /** Upper bound on the author refresh loop's wait between due checks. Defaults to 60 seconds. */
  readonly authorRefreshIdleSleepMs?: number;
  /** The most due authors one automatic author refresh pass starts. Defaults to 10. */
  readonly authorRefreshBatchSize?: number;
  /** The most automatic author refreshes one pass keeps in flight together. Defaults to 4. */
  readonly authorRefreshConcurrency?: number;
}

export interface ConfiguredServiceOptions
  extends Omit<ServiceOptions, 'config' | 'credentialCipher'> {
  readonly configPath: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export class ConfiguredService {
  readonly config: Configuration;
  readonly repository: SqliteRepository;
  readonly pipeline: Pipeline;
  /** The shared author refresh service; the admin API and any scheduler use this instance. */
  readonly authorRefresh: AuthorRefreshService;
  /** The automatic author refresh loop: wake timing only; policy lives on authorRefresh. */
  readonly authorRefreshScheduler: AuthorRefreshScheduler;
  readonly scheduler: PollScheduler;
  readonly server: LuigiHttpServer;
  readonly lock: DataDirectoryLock;
  /** The address the listener actually bound (port 0 resolves to its port). */
  readonly address: BoundAddress;
  /** Present only when `avatarStorage` is configured. */
  readonly avatarWorker?: AvatarWorker;
  readonly #controller: AbortController;
  readonly #deliveryLoop: ScheduledLoop;
  readonly #discoveryLoop: ScheduledLoop;
  readonly #logger: Logger;
  #stopping: Promise<void> | undefined;

  constructor(fields: {
    config: Configuration;
    repository: SqliteRepository;
    pipeline: Pipeline;
    scheduler: PollScheduler;
    authorRefreshScheduler: AuthorRefreshScheduler;
    server: LuigiHttpServer;
    lock: DataDirectoryLock;
    address: BoundAddress;
    controller: AbortController;
    deliveryLoop: ScheduledLoop;
    discoveryLoop: ScheduledLoop;
    avatarWorker?: AvatarWorker;
    logger: Logger;
  }) {
    this.config = fields.config;
    this.repository = fields.repository;
    this.pipeline = fields.pipeline;
    this.authorRefresh = fields.pipeline.authorRefresh;
    this.scheduler = fields.scheduler;
    this.authorRefreshScheduler = fields.authorRefreshScheduler;
    this.server = fields.server;
    this.lock = fields.lock;
    this.address = fields.address;
    this.#controller = fields.controller;
    this.#deliveryLoop = fields.deliveryLoop;
    this.#discoveryLoop = fields.discoveryLoop;
    this.avatarWorker = fields.avatarWorker;
    this.#logger = fields.logger;
  }

  /** The client-reachable origin, for logs and local clients. */
  get localUrl(): string {
    return `http://${formatClientListenAddress({
      host: this.config.listen.host,
      port: this.address.port,
    })}`;
  }

  /** Stop polling, delivery, serving, the store, and the directory lock. Idempotent. */
  stop(): Promise<void> {
    this.#stopping ??= this.#shutdown();
    return this.#stopping;
  }

  async #shutdown(): Promise<void> {
    await releaseOwned(
      {
        scheduler: this.scheduler,
        authorRefreshScheduler: this.authorRefreshScheduler,
        deliveryLoop: this.#deliveryLoop,
        discoveryLoop: this.#discoveryLoop,
        ...(this.avatarWorker === undefined ? {} : { avatarWorker: this.avatarWorker }),
        server: this.server,
        repository: this.repository,
        lock: this.lock,
      },
      this.#controller,
      this.#logger,
      true,
    );
  }
}

interface OwnedResources {
  readonly scheduler?: PollScheduler;
  readonly authorRefreshScheduler?: AuthorRefreshScheduler;
  readonly deliveryLoop?: ScheduledLoop;
  readonly discoveryLoop?: ScheduledLoop;
  readonly avatarWorker?: AvatarWorker;
  readonly server?: LuigiHttpServer;
  readonly repository?: SqliteRepository;
  readonly lock: DataDirectoryLock;
}

/**
 * Release whatever a start acquired, in dependency order: loops stop before the
 * store and listener they use, the store closes before the next process may
 * lock the directory, and the lock goes last. A failed start reports nothing
 * beyond its original error; a normal stop logs what could not be released.
 */
async function releaseOwned(
  resources: OwnedResources,
  controller: AbortController,
  logger: Logger,
  report: boolean,
): Promise<void> {
  controller.abort();
  const results = await Promise.allSettled([
    resources.scheduler?.stop(),
    resources.authorRefreshScheduler?.stop(),
    resources.deliveryLoop?.stop(),
    resources.discoveryLoop?.stop(),
    resources.avatarWorker?.stop(),
  ]);
  if (report) {
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.error('a background loop failed while stopping', {
          error: String(result.reason),
        });
      }
    }
  }

  try {
    await resources.server?.close();
  } catch (error) {
    if (report) logger.error('the HTTP listener failed to close', { error: String(error) });
  }
  try {
    await resources.repository?.close();
  } catch (error) {
    if (report) logger.error('the repository failed to close', { error: String(error) });
  }
  resources.lock.release();
}

/** The earliest queued avatar job's next attempt, read from the opened repository. */
function avatarNextDueAt(repository: SqliteRepository): () => Promise<Date | undefined> {
  return () => repository.nextAvatarJobAt();
}

/** Start one service process from validated settings. */
export async function startService(options: ServiceOptions): Promise<ConfiguredService> {
  const config = options.config;
  const logger = options.logger ?? silentLogger;
  const clock = options.clock ?? systemClock;
  const registry = options.registry ?? createExtensionRegistry(config.extensions);

  // Everything from here is owned by this attempt; a failure at any later step
  // releases it before the error reaches the operator.
  const lock = DataDirectoryLock.acquire(config.dataDir);
  let repository: SqliteRepository | undefined;
  let server: LuigiHttpServer | undefined;
  let scheduler: PollScheduler | undefined;
  let authorRefreshScheduler: AuthorRefreshScheduler | undefined;
  let deliveryLoop: ScheduledLoop | undefined;
  let discoveryLoop: ScheduledLoop | undefined;
  let avatarWorker: AvatarWorker | undefined;
  const controller = new AbortController();

  try {
    repository = new SqliteRepository({ dataDirectory: config.dataDir, clock, logger });

    const guardedOptions = {
      isAddressAllowed: options.isAddressAllowed,
      lookup: options.lookup,
    };
    const guarded = createGuardedFetch(guardedOptions);
    const siloGuarded =
      config.outboundProxy === undefined
        ? guarded
        : createGuardedFetch({ ...guardedOptions, proxy: config.outboundProxy });
    const transport =
      options.transport ??
      new WebmentionTransport({
        clock,
        fetch: guarded,
        requestTimeoutMs: options.requestTimeoutMs,
      });
    // The outbound proxy carries silo extension traffic only. Webmention
    // delivery and own-site discovery stay on the direct guarded client.
    const extensionFetch =
      options.fetch ?? createSafeFetch(siloGuarded, { timeoutMs: options.requestTimeoutMs });
    const crawlerFetch =
      options.fetch ?? createSafeFetch(guarded, { timeoutMs: options.requestTimeoutMs });
    // Uploads go through the same proxy-aware guarded client as silo traffic
    // when the operator configured an outbound proxy. Constructing the storage
    // client performs no network I/O: there is no startup connectivity probe.
    const avatarStorage =
      config.avatarStorage === undefined
        ? undefined
        : new S3AvatarStorage({
            endpoint: config.avatarStorage.endpoint,
            bucket: config.avatarStorage.bucket,
            region: config.avatarStorage.region,
            keyPrefix: config.avatarStorage.keyPrefix,
            forcePathStyle: config.avatarStorage.forcePathStyle,
            publicBaseUrl: config.avatarStorage.publicBaseUrl,
            credentials: config.avatarStorage.credentials,
            guarded: siloGuarded,
            timeoutMs: options.requestTimeoutMs,
          });

    const pipeline = new Pipeline({
      repo: repository,
      registry,
      transport,
      credentialCipher: options.credentialCipher,
      baseUrl: config.publicUrl,
      sourcePageRenderer: renderSourcePageHtml,
      ownSites: config.ownSites,
      clock,
      logger,
      signal: controller.signal,
      mintOpaqueId: options.mintOpaqueId,
      fetch: extensionFetch,
      ...(avatarStorage === undefined ? {} : { avatarStorage }),
      onAvatarWork: () => avatarWorker?.wake(),
      random: options.random,
      ...(options.authorRefreshBatchSize === undefined
        ? {}
        : { authorRefreshBatchSize: options.authorRefreshBatchSize }),
      ...(options.authorRefreshConcurrency === undefined
        ? {}
        : { authorRefreshConcurrency: options.authorRefreshConcurrency }),
    });

    // Built before the admin surface so the Tasks tab reads one registry the
    // service fills as it creates each loop below.
    const tasks = new TaskRegistry();
    let localUrl = `http://${formatClientListenAddress(config.listen)}`;
    const basePath = publicBasePath(config.publicUrl);
    const admin = new AdminSurface({
      pipeline,
      repository,
      registry,
      token: config.adminToken,
      ownSites: config.ownSites,
      localBaseUrl: () => localUrl,
      basePath,
      logger,
      onAccountsChanged: () => {
        scheduler?.wake();
        authorRefreshScheduler?.wake();
      },
      tasks,
    });
    server = new LuigiHttpServer({
      pipeline,
      host: config.listen.host,
      port: config.listen.port,
      logger,
      admin,
      basePath,
    });

    // Bound before polling starts, so the source page a delivery advertises is
    // already fetchable when the receiver verifies it.
    const address = await server.start();
    localUrl = `http://${formatClientListenAddress({
      host: config.listen.host,
      port: address.port,
    })}`;

    const pollScheduler = new PollScheduler({
      repo: repository,
      registry,
      clock,
      logger,
      signal: controller.signal,
      poll: (siloAccountId) => pipeline.recordPoll(siloAccountId),
      random: options.random,
      waitUntil: options.waitUntil,
      idleSleepMs: options.idleSleepMs,
    });
    scheduler = pollScheduler;
    tasks.register({
      id: 'poll',
      label: 'Account poll',
      enabled: true,
      forceSupported: true,
      kind: 'due-driven',
      intervalMs: options.idleSleepMs ?? DEFAULT_POLL_IDLE_SLEEP_MS,
      loop: pollScheduler,
      nextDueAt: () => pollScheduler.nextDueAt(),
      summarize: summarizePoll,
    });

    const deliveryIntervalMs = Math.max(1, options.deliveryIntervalMs ?? 30_000);
    const delivery = new ScheduledLoop({
      run: (context) => pipeline.deliverPending({ force: context.force }),
      intervalMs: deliveryIntervalMs,
      failureMessage: 'a delivery pass failed',
      clock,
      logger,
      signal: controller.signal,
      waitUntil: options.waitUntil,
    });
    deliveryLoop = delivery;
    tasks.register({
      id: 'delivery',
      label: 'Webmention delivery',
      enabled: true,
      forceSupported: true,
      kind: 'fixed',
      intervalMs: deliveryIntervalMs,
      loop: delivery,
      summarize: summarizeDelivery,
    });
    const crawler = new DiscoveryCrawler({
      pipeline,
      repository,
      ownSites: config.ownSites,
      fetch: crawlerFetch,
      clock,
      logger,
      signal: controller.signal,
    });
    const discoveryIntervalMs = Math.max(
      1,
      options.discoveryIntervalMs ?? DEFAULT_DISCOVERY_INTERVAL_MS,
    );
    const discovery = new ScheduledLoop({
      run: async ({ force }) => {
        const result = await crawler.run({ force });
        logger.info('discovery run complete', { ...result });
        return result;
      },
      intervalMs: discoveryIntervalMs,
      failureMessage: 'a discovery run failed',
      clock,
      logger,
      signal: controller.signal,
      waitUntil: options.waitUntil,
    });
    discoveryLoop = discovery;
    tasks.register({
      id: 'discovery',
      label: 'Own-site discovery',
      enabled: true,
      forceSupported: true,
      kind: 'fixed',
      intervalMs: discoveryIntervalMs,
      loop: discovery,
      summarize: summarizeDiscovery,
    });
    const authorRefreshIdleMs =
      options.authorRefreshIdleSleepMs ?? DEFAULT_AUTHOR_REFRESH_IDLE_MS;
    const authorScheduler = new AuthorRefreshScheduler({
      authorRefresh: pipeline.authorRefresh,
      clock,
      logger,
      signal: controller.signal,
      waitUntil: options.waitUntil,
      idleSleepMs: authorRefreshIdleMs,
    });
    authorRefreshScheduler = authorScheduler;
    tasks.register({
      id: 'author-refresh',
      label: 'Author refresh',
      enabled: true,
      forceSupported: true,
      kind: 'due-driven',
      intervalMs: authorRefreshIdleMs,
      loop: authorScheduler,
      nextDueAt: () => authorScheduler.nextDueAt(),
      summarize: summarizeAuthorRefresh,
    });

    const avatarIdleMs = options.avatarIdleSleepMs ?? DEFAULT_AVATAR_IDLE_SLEEP_MS;
    if (avatarStorage !== undefined) {
      const worker = new AvatarWorker({
        repo: repository,
        uploader: avatarStorage,
        accountAccess: new SiloAccountAccess({
          repo: repository,
          registry,
          credentialCipher: options.credentialCipher,
          logger,
        }),
        fetch: extensionFetch,
        clock,
        logger,
        signal: controller.signal,
        idleSleepMs: avatarIdleMs,
        waitUntil: options.waitUntil,
      });
      avatarWorker = worker;
      tasks.register({
        id: 'avatars',
        label: 'Avatar work',
        enabled: true,
        forceSupported: true,
        kind: 'due-driven',
        intervalMs: avatarIdleMs,
        loop: worker,
        nextDueAt: avatarNextDueAt(repository),
        summarize: summarizeAvatars,
      });
    } else {
      tasks.register({
        id: 'avatars',
        label: 'Avatar work',
        enabled: false,
        forceSupported: false,
        kind: 'due-driven',
        intervalMs: avatarIdleMs,
        disabledReason: 'Avatar storage is not configured, so avatar jobs are not enabled.',
      });
    }

    // Awaited before startService returns so registrations for existing
    // connections are observable immediately and never depend on a first poll.
    // Registration failures are logged and do not fail startup.
    await pipeline.reconcileExtensionRegistrations();

    // Configuration and persisted mappings are loaded. Recalculate every
    // recorded interaction once before the loops start, so a changed own-site
    // set promotes newly targetable interactions and fills missing targets on
    // existing pages; the pending-delivery loop sends what it created.
    await pipeline.recalculateTargetsForRecordedInteractions();

    scheduler.start();
    deliveryLoop.start();
    discoveryLoop.start();
    authorRefreshScheduler.start();
    avatarWorker?.start();

    return new ConfiguredService({
      config,
      repository,
      pipeline,
      scheduler,
      authorRefreshScheduler,
      server,
      lock,
      address,
      controller,
      deliveryLoop,
      discoveryLoop,
      ...(avatarWorker === undefined ? {} : { avatarWorker }),
      logger,
    });
  } catch (error) {
    await releaseOwned(
      {
        scheduler,
        authorRefreshScheduler,
        deliveryLoop,
        discoveryLoop,
        avatarWorker,
        server,
        repository,
        lock,
      },
      controller,
      logger,
      false,
    );
    throw error;
  }
}

/**
 * Read the configuration file once, validate the key, and start the service.
 * The CLI is a thin caller of this; an edit to the file while it runs is
 * invisible until the next start.
 */
export async function startConfiguredService(
  options: ConfiguredServiceOptions,
): Promise<ConfiguredService> {
  const { configPath, env, ...rest } = options;
  const { config, credentialCipher } = loadServiceSettings(configPath, env);
  return startService({ ...rest, config, credentialCipher });
}
