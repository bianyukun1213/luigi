import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import { normalizeBasePath } from '../core/opaque-id.ts';
import type { RenderedSourcePage } from '../core/pipeline.ts';
import type { AdminSurface } from './admin.ts';

/**
 * The one loopback HTTP listener (ADR-0007, ADR-0012).
 *
 * `/i/<opaqueId>` and, when a public base path is configured, its prefixed
 * equivalent are fetchable with no token because a Webmention receiver fetches
 * them to verify a mention. The token-guarded admin surface lives on this same
 * listener under `/admin`. The listener binds the configured loopback address.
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
  /**
   * A public subdirectory such as `/luigi`. Source pages are served at both
   * `<basePath>/i/<opaqueId>` and the internal `/i/<opaqueId>`, so a proxy may
   * preserve the public prefix or strip it. Admin routes stay at `/admin`.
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
  #server: Server | undefined;
  #bound: BoundAddress | undefined;

  constructor(options: HttpServerOptions) {
    this.#pipeline = options.pipeline;
    this.#host = options.host;
    this.#port = options.port;
    this.#logger = options.logger ?? silentLogger;
    this.#admin = options.admin;
    this.#basePath = normalizeBasePath(options.basePath);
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
    const sourcePathname = this.#sourcePathname(pathname);
    const match = /^\/i\/([^/]+)$/.exec(sourcePathname);
    if (
      match === null &&
      (pathname === '/admin' || pathname.startsWith('/admin/')) &&
      this.#admin !== undefined
    ) {
      await this.#admin.handle(request, response);
      return;
    }

    if (match === null) {
      // Anything this listener does not know is simply not found.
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

    // A subject the silo reports temporarily unavailable is an error response
    // and leaves the stored page live; it must never read as a gone report.
    if (page.state === 'unavailable') {
      sendBody(response, method, page.statusCode, page.contentType, page.html);
      return;
    }

    // A tombstone still has a permanent URL; it reports the subject is gone
    // rather than becoming a 404 (ticket 07). A live page and a tombstone both
    // carry a validator over their exact bytes, and a matching If-None-Match
    // answers 304 without a body.
    const validators: Record<string, string> = {};
    if (page.etag !== undefined) validators['etag'] = page.etag;
    if (
      page.etag !== undefined &&
      ifNoneMatchMatches(request.headers['if-none-match'], page.etag)
    ) {
      response.writeHead(304, {
        ...validators,
        'cache-control': 'no-cache',
      });
      response.end();
      return;
    }

    sendBody(response, method, page.statusCode, page.contentType, page.html, {
      ...validators,
      'cache-control': 'no-cache',
    });
  }

  #sourcePathname(pathname: string): string {
    if (this.#basePath !== '' && pathname.startsWith(`${this.#basePath}/`)) {
      return pathname.slice(this.#basePath.length);
    }
    return pathname;
  }
}

function ifNoneMatchMatches(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (header === undefined) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  const ours = opaqueTag(etag);
  for (const candidate of value.split(',')) {
    const tag = candidate.trim();
    if (tag === '*') return true;
    if (opaqueTag(tag) === ours) return true;
  }
  return false;
}

/** Weak comparison: a W/ prefix is ignored for If-None-Match on GET and HEAD. */
function opaqueTag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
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
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const body = Buffer.from(text, 'utf8');
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': String(body.length),
    ...extraHeaders,
  });
  response.end(method === 'HEAD' ? undefined : body);
}
