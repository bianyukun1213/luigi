import { setTimeout as delay } from 'node:timers/promises';

import type { Configuration } from '../config/configuration.ts';
import { formatClientListenAddress, loadServiceSettings } from '../config/configuration.ts';
import { S3AvatarStorage } from '../core/avatar-storage.ts';
import { AvatarWorker } from '../core/avatar-worker.ts';
import { BlocklistService } from '../core/blocklist.ts';
import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import type { CredentialCipher } from '../core/credential-cipher.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import type { OpaqueIdFactory } from '../core/opaque-id.ts';
import { publicBasePath } from '../core/opaque-id.ts';
import { Pipeline } from '../core/pipeline.ts';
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
import { SqliteRepository } from '../repository/sqlite.ts';
import type { Sleep } from '../scheduling/poll-scheduler.ts';
import { PollScheduler } from '../scheduling/poll-scheduler.ts';
import { DataDirectoryLock } from './data-directory-lock.ts';

/** How often the h-feed crawler refreshes the syndication mapping store. */
export const DEFAULT_DISCOVERY_INTERVAL_MS = 15 * 60 * 1000;

/**
 * The one running process (ADR-0007, ADR-0012).
 *
 * Startup validates and reads configuration once, validates the encryption key,
 * takes the exclusive data-directory lock, opens and migrates the store, binds
 * the configured listener, and then runs polling and delivery in this same
 * process. Everything the process owns is released by `stop()`, and a failed
 * start releases whatever it had already taken.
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
  readonly sleep?: Sleep;
  readonly idleSleepMs?: number;
  /** How often the delivery loop looks for due targets. Defaults to 30 seconds. */
  readonly deliveryIntervalMs?: number;
  /** How often the crawler runs discovery. Defaults to {@link DEFAULT_DISCOVERY_INTERVAL_MS}. */
  readonly discoveryIntervalMs?: number;
  /** Upper bound on the avatar loop's sleep between checks. Defaults to 30 seconds. */
  readonly avatarIdleSleepMs?: number;
  /** Sleep used by the avatar loop; defaults to the service `sleep` or a real timer. */
  readonly avatarSleep?: Sleep;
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
  readonly scheduler: PollScheduler;
  readonly server: LuigiHttpServer;
  readonly lock: DataDirectoryLock;
  /** The address the listener actually bound (port 0 resolves to its port). */
  readonly address: BoundAddress;
  /** Present only when `avatarStorage` is configured. */
  readonly avatarWorker?: AvatarWorker;
  readonly #controller: AbortController;
  readonly #deliveryLoop: RepeatingLoop;
  readonly #discoveryLoop: RepeatingLoop;
  readonly #logger: Logger;
  #stopping: Promise<void> | undefined;

  constructor(fields: {
    config: Configuration;
    repository: SqliteRepository;
    pipeline: Pipeline;
    scheduler: PollScheduler;
    server: LuigiHttpServer;
    lock: DataDirectoryLock;
    address: BoundAddress;
    controller: AbortController;
    deliveryLoop: RepeatingLoop;
    discoveryLoop: RepeatingLoop;
    avatarWorker?: AvatarWorker;
    logger: Logger;
  }) {
    this.config = fields.config;
    this.repository = fields.repository;
    this.pipeline = fields.pipeline;
    this.scheduler = fields.scheduler;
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
  readonly deliveryLoop?: RepeatingLoop;
  readonly discoveryLoop?: RepeatingLoop;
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
  let deliveryLoop: RepeatingLoop | undefined;
  let discoveryLoop: RepeatingLoop | undefined;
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
            region: config.avatarStorage.region,
            bucket: config.avatarStorage.bucket,
            publicBaseUrl: config.avatarStorage.publicBaseUrl,
            keyPrefix: config.avatarStorage.keyPrefix,
            forcePathStyle: config.avatarStorage.forcePathStyle,
            credentials: config.avatarStorage.credentials,
            guarded: siloGuarded,
            timeoutMs: options.requestTimeoutMs,
          });

    // One shared blocklist service: the admin API and the pipeline policy gate
    // read and write the same instance, so a successful write is visible to the
    // very next policy evaluation with no restart.
    const blocklist = new BlocklistService({ repo: repository, logger });
    const pipeline = new Pipeline({
      repo: repository,
      registry,
      transport,
      credentialCipher: options.credentialCipher,
      baseUrl: config.publicUrl,
      ownSites: config.ownSites,
      clock,
      logger,
      signal: controller.signal,
      mintOpaqueId: options.mintOpaqueId,
      fetch: extensionFetch,
      ...(avatarStorage === undefined ? {} : { avatarStorage }),
      onAvatarWork: () => avatarWorker?.wake(),
      blocklist,
    });

    if (avatarStorage !== undefined) {
      avatarWorker = new AvatarWorker({
        repo: repository,
        uploader: avatarStorage,
        registry,
        credentialCipher: options.credentialCipher,
        fetch: extensionFetch,
        clock,
        logger,
        signal: controller.signal,
        idleSleepMs: options.avatarIdleSleepMs,
        sleep: options.avatarSleep ?? options.sleep,
      });
    }

    let localUrl = `http://${formatClientListenAddress(config.listen)}`;
    const basePath = publicBasePath(config.publicUrl);
    const admin = new AdminSurface({
      pipeline,
      repository,
      registry,
      blocklist,
      token: config.adminToken,
      ownSites: config.ownSites,
      localBaseUrl: () => localUrl,
      basePath,
      logger,
      onAccountsChanged: () => scheduler?.wake(),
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

    scheduler = new PollScheduler({
      repo: repository,
      registry,
      clock,
      logger,
      signal: controller.signal,
      poll: (siloAccountId) => pipeline.recordPoll(siloAccountId),
      random: options.random,
      sleep: options.sleep,
      idleSleepMs: options.idleSleepMs,
    });

    deliveryLoop = new RepeatingLoop(
      () => pipeline.deliverPending(),
      Math.max(1, options.deliveryIntervalMs ?? 30_000),
      controller.signal,
      logger,
      'a delivery pass failed',
    );
    const crawler = new DiscoveryCrawler({
      pipeline,
      repository,
      ownSites: config.ownSites,
      fetch: crawlerFetch,
      clock,
      logger,
      signal: controller.signal,
    });
    discoveryLoop = new RepeatingLoop(
      async () => {
        const result = await crawler.run();
        logger.info('discovery run complete', { ...result });
      },
      Math.max(1, options.discoveryIntervalMs ?? DEFAULT_DISCOVERY_INTERVAL_MS),
      controller.signal,
      logger,
      'a discovery run failed',
    );

    scheduler.start();
    deliveryLoop.start();
    discoveryLoop.start();
    avatarWorker?.start();

    return new ConfiguredService({
      config,
      repository,
      pipeline,
      scheduler,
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
      { scheduler, deliveryLoop, discoveryLoop, avatarWorker, server, repository, lock },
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

/** A repeating pass, started immediately, that never overlaps itself. */
class RepeatingLoop {
  readonly #task: () => Promise<unknown>;
  readonly #intervalMs: number;
  readonly #signal: AbortSignal;
  readonly #logger: Logger;
  readonly #failureMessage: string;
  readonly #localStop = new AbortController();
  #done: Promise<void> | undefined;
  #running = false;

  constructor(
    task: () => Promise<unknown>,
    intervalMs: number,
    signal: AbortSignal,
    logger: Logger,
    failureMessage: string,
  ) {
    this.#task = task;
    this.#intervalMs = intervalMs;
    this.#signal = signal;
    this.#logger = logger;
    this.#failureMessage = failureMessage;
  }

  start(): void {
    if (this.#done !== undefined) return;
    this.#running = true;
    this.#done = this.#run();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#localStop.abort();
    await this.#done;
    this.#done = undefined;
  }

  async #run(): Promise<void> {
    while (this.#running && !this.#signal.aborted) {
      try {
        await this.#task();
      } catch (error) {
        if (!this.#signal.aborted && !this.#localStop.signal.aborted) {
          this.#logger.error(this.#failureMessage, { error: String(error) });
        }
      }
      if (!this.#running || this.#signal.aborted) break;
      try {
        await delay(this.#intervalMs, undefined, { signal: this.#localStop.signal });
      } catch {
        break;
      }
    }
  }
}
