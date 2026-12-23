import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { TestContext } from 'node:test';

import { listenOnFetchableEphemeralPort } from '../../../src/http/fetch-port.ts';

/**
 * A local HTTP server, and the record of what was asked of it.
 *
 * The transport is not testable through a fake extension: it *is* the thing under
 * test, and the specification's discovery and notification rules are about bytes
 * on a socket. So the transport's tests talk to a real server on the loopback
 * interface, and nothing is mocked.
 */

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
  /** The exact request body bytes, for binary and signed requests. */
  readonly bodyBytes: Buffer;
}

export type Responder = (request: RecordedRequest, response: ServerResponse) => void;

export interface LocalServer {
  /** The server's origin, e.g. `http://127.0.0.1:51234`. */
  readonly origin: string;
  readonly requests: RecordedRequest[];
  /** Sockets the client abandoned, which an expected disconnect makes ordinary. */
  readonly errors: Error[];
  /** Every request the server has answered. */
  seen(method: string, path?: string): RecordedRequest[];
  close(): Promise<void>;
}

/** A responder that answers every request with the same status and body. */
export function always(status: number, body = '', headers: Record<string, string> = {}): Responder {
  return (_request, response) => {
    response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
    response.end(body);
  };
}

/** A responder that answers one path and 404s everything else. */
export function byPath(routes: Record<string, Responder>): Responder {
  return (request, response) => {
    const route = routes[request.path];
    if (route === undefined) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
      return;
    }
    route(request, response);
  };
}

/** A responder that never answers, so a request can be timed out. */
export function never(): Responder {
  return () => {};
}

/**
 * Start a loopback server for one test.
 *
 * The test context owns the listener: it is closed after the test, and `close`
 * stays available for a test that needs to stop it earlier. The origin uses the
 * IPv4 loopback address the listener actually bound. The OS-chosen port is
 * retried when Fetch would refuse to connect to it.
 */
export async function startServer(t: TestContext, responder: Responder): Promise<LocalServer> {
  const requests: RecordedRequest[] = [];
  const errors: Error[] = [];

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const bodyBytes = Buffer.concat(chunks);
      const recorded: RecordedRequest = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body: bodyBytes.toString('utf8'),
        bodyBytes,
      };
      requests.push(recorded);
      responder(recorded, response);
    });
  });

  // A client that drops a connection — for instance because a response exceeded
  // its ceiling — makes the server's socket error. Holding them here keeps an
  // expected disconnect from failing the run, and a test can still see them.
  server.on('clientError', (error) => errors.push(error));

  const bound = await listenOnFetchableEphemeralPort(server);

  t.after(() => bound.close());
  return {
    origin: `http://127.0.0.1:${bound.port}`,
    requests,
    errors,
    seen(method, path) {
      return requests.filter(
        (request) => request.method === method && (path === undefined || request.path === path),
      );
    },
    close: bound.close,
  };
}

/** The `Link` header value the Webmention specification's discovery looks for. */
export function linkHeader(endpoint: string, relation = 'webmention'): string {
  return `<${endpoint}>; rel="${relation}"`;
}

/** A page advertising an endpoint, in the HTML form. */
export function htmlWithLink(endpoint: string, before = '', after = ''): string {
  return `<!DOCTYPE html><html><head>${before}<link rel="webmention" href="${endpoint}">${after}</head><body>a post</body></html>`;
}

/**
 * The POST body as the destination parses it, so a test compares the parameters
 * rather than the encoding's key order.
 */
export function formParams(body: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const pair of body.split('&')) {
    if (pair === '') continue;
    const index = pair.indexOf('=');
    const key = index === -1 ? pair : pair.slice(0, index);
    const value = index === -1 ? '' : pair.slice(index + 1);
    params[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, ' '));
  }
  return params;
}

/** Fails the test if the assertion does not settle in time, so a hang is a failure. */
export async function withDeadline<T>(promise: Promise<T>, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export { assert };
