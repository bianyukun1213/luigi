import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import type { RenderedSourcePage } from '../core/pipeline.ts';
import type { AdminSurface } from './admin.ts';

/**
 * The one loopback HTTP listener (ADR-0007, ADR-0012).
 *
 * Right now it serves the public face only: `/i/<opaqueId>` is fetchable with
 * no token because a Webmention receiver fetches it to verify a mention. Admin
 * routes arrive on this same listener with later tickets. The listener is bound
 * to the loopback address validated in the configuration.
 */

export interface SourcePageRenderer {
  renderSourcePage(opaqueId: string): Promise<RenderedSourcePage | undefined>;
}

export interface HttpServerOptions {
  readonly pipeline: SourcePageRenderer;
  readonly host: string;
  readonly port: number;
  readonly logger?: Logger;
  /** The token-guarded admin surface served on the same listener. */
  readonly admin?: AdminSurface;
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
  #server: Server | undefined;
  #bound: BoundAddress | undefined;

  constructor(options: HttpServerOptions) {
    this.#pipeline = options.pipeline;
    this.#host = options.host;
    this.#port = options.port;
    this.#logger = options.logger ?? silentLogger;
    this.#admin = options.admin;
  }

  /** Bind the configured loopback address and begin accepting requests. */
  async start(): Promise<BoundAddress> {
    if (this.#server !== undefined) {
      if (this.#bound === undefined) {
        throw new Error('the HTTP listener is already starting');
      }
      return this.#bound;
    }

    const server = createServer((request, response) => {
      void this.#handle(request, response).catch((error: unknown) => {
        this.#logger.error('http request failed', { error: String(error) });
        if (!response.headersSent) {
          response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        }
        response.end('internal server error');
      });
    });
    this.#server = server;

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.#port, this.#host);
      });
    } catch (error) {
      this.#server = undefined;
      try {
        server.close();
      } catch {
        // The bind failed, so there is nothing to close.
      }
      throw error;
    }

    server.on('error', (error) => {
      this.#logger.error('http listener error', { error: String(error) });
    });

    const address = server.address() as AddressInfo;
    this.#bound = { host: address.address, port: address.port };
    return this.#bound;
  }

  /** Stop accepting connections and close the listener. Idempotent. */
  async close(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    this.#bound = undefined;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  // -- routing -----------------------------------------------------------------

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? 'GET';
    const pathname = requestPath(request.url);
    if ((pathname === '/admin' || pathname.startsWith('/admin/')) && this.#admin !== undefined) {
      await this.#admin.handle(request, response);
      return;
    }
    const match = /^\/i\/([^/]+)$/.exec(pathname);

    if (match === null) {
      // Admin routes and the source-page lifecycle are later tickets. Anything
      // this listener does not know is simply not found.
      sendText(response, method, 404, 'not found');
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      response.setHeader('allow', 'GET, HEAD');
      sendText(response, method, 405, 'method not allowed');
      return;
    }

    let opaqueId: string;
    try {
      opaqueId = decodeURIComponent(match[1] ?? '');
    } catch {
      sendText(response, method, 404, 'not found');
      return;
    }
    if (opaqueId === '' || opaqueId.includes('/')) {
      sendText(response, method, 404, 'not found');
      return;
    }

    const page = await this.#pipeline.renderSourcePage(opaqueId);
    if (page === undefined) {
      sendText(response, method, 404, 'not found');
      return;
    }

    // A tombstone still has a permanent URL; it reports the subject is gone
    // rather than becoming a 404 (ticket 07).
    const status = page.state === 'tombstone' ? 410 : 200;
    sendBody(response, method, status, page.contentType, page.html);
  }
}

function requestPath(url: string | undefined): string {
  try {
    return new URL(url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

function sendText(
  response: ServerResponse,
  method: string,
  status: number,
  text: string,
): void {
  sendBody(response, method, status, 'text/plain; charset=utf-8', text);
}

function sendBody(
  response: ServerResponse,
  method: string,
  status: number,
  contentType: string,
  text: string,
): void {
  const body = Buffer.from(text, 'utf8');
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': String(body.length),
  });
  response.end(method === 'HEAD' ? undefined : body);
}
