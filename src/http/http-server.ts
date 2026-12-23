import type { AddressInfo } from 'node:net';

import type { FastifyInstance } from 'fastify';

import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import { normalizeBasePath } from '../core/opaque-id.ts';
import type { AdminSurface } from './admin.ts';
import type { SourcePageRenderer } from './app.ts';
import { buildHttpApp } from './app.ts';
import { bindFetchableEphemeralPort } from './fetch-port.ts';

export type { SourcePageRenderer } from './app.ts';

/**
 * The one HTTP listener (ADR-0007, ADR-0012).
 *
 * `/i/<opaqueId>` and, when a public base path is configured, its prefixed
 * equivalent are fetchable with no token because a Webmention receiver fetches
 * them to verify a mention. The token-guarded admin surface lives on this same
 * listener under `<basePath>/admin`. The adapter keeps the existing start,
 * bound-address and idempotent close interface; Fastify owns the application.
 */

export interface HttpServerOptions {
  readonly pipeline: SourcePageRenderer;
  readonly host: string;
  readonly port: number;
  readonly logger?: Logger;
  /** The token-guarded admin surface served on the same listener. */
  readonly admin?: AdminSurface;
  /**
   * A public subdirectory such as `/luigi`. Source pages are served at both
   * `<basePath>/i/<opaqueId>` and the internal `/i/<opaqueId>`, so a proxy may
   * preserve the public prefix or strip it. Admin routes are served only at
   * `<basePath>/admin`.
   */
  readonly basePath?: string;
}

export interface BoundAddress {
  /** The address actually bound, which for port 0 is the assigned port. */
  readonly host: string;
  readonly port: number;
}

export class LuigiHttpServer {
  readonly #pipeline: SourcePageRenderer;
  readonly #host: string;
  readonly #port: number;
  readonly #logger: Logger;
  readonly #admin: AdminSurface | undefined;
  readonly #basePath: string;
  #app: FastifyInstance | undefined;
  #bound: BoundAddress | undefined;
  #starting = false;

  constructor(options: HttpServerOptions) {
    this.#pipeline = options.pipeline;
    this.#host = options.host;
    this.#port = options.port;
    this.#logger = options.logger ?? silentLogger;
    this.#admin = options.admin;
    this.#basePath = normalizeBasePath(options.basePath);
  }

  /**
   * Bind the configured address and begin accepting requests. A running
   * listener keeps its address; a start while the listener is still starting is
   * refused. A failed bind leaves no listener behind, so a later start may try
   * again.
   */
  async start(): Promise<BoundAddress> {
    if (this.#app !== undefined) {
      if (this.#bound === undefined) {
        throw new Error('the HTTP listener is already starting');
      }
      return this.#bound;
    }
    if (this.#starting) throw new Error('the HTTP listener is already starting');

    this.#starting = true;
    try {
      // Fastify instances cannot reopen after close, so each attempt owns a
      // fresh application built through the one construction boundary.
      const attempt = async () => {
        const app = buildHttpApp({
          pipeline: this.#pipeline,
          logger: this.#logger,
          ...(this.#admin === undefined ? {} : { admin: this.#admin }),
          basePath: this.#basePath,
        });
        this.#app = app;
        try {
          await app.listen({ host: this.#host, port: this.#port });
        } catch (error) {
          this.#app = undefined;
          this.#bound = undefined;
          try {
            await app.close();
          } catch {
            // The bind failed, so there is nothing left to close.
          }
          throw error;
        }

        const address = app.server.address() as AddressInfo;
        const bound: BoundAddress = { host: address.address, port: address.port };
        return {
          app,
          port: bound.port,
          bound,
          close: async (): Promise<void> => {
            if (this.#app === app) {
              this.#app = undefined;
              this.#bound = undefined;
            }
            app.server.closeAllConnections();
            await app.close();
          },
        };
      };

      // `port 0` asks the OS for a usable port. Fetch refuses some ports that
      // the OS may assign, so those ephemeral bindings are released and retried.
      // An explicit port is the operator's choice and is never retried.
      const started = this.#port === 0
        ? await bindFetchableEphemeralPort(attempt)
        : await attempt();
      if (this.#app !== started.app) {
        await started.close();
        throw new Error('the HTTP listener was closed while starting');
      }
      this.#bound = started.bound;
      return started.bound;
    } finally {
      this.#starting = false;
    }
  }

  /** Stop accepting connections and close the listener. Idempotent. */
  async close(): Promise<void> {
    const app = this.#app;
    this.#app = undefined;
    this.#bound = undefined;
    if (app === undefined) return;
    app.server.closeAllConnections();
    await app.close();
  }
}
