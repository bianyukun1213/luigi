import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { connect as tcpConnect, isIP, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

import { isPublicAddress } from '../core/address-guard.ts';

/**
 * The HTTP client, where the specification's network-safety rules live once.
 *
 * HTTP and HTTPS only, public addresses only, the checked address pinned for the
 * request, redirects re-checked, a POST that never follows one, and a ceiling on
 * the bytes any response may deliver. `WebmentionTransport` makes every request
 * through it, and it is the client an extension will be handed rather than
 * constructing its own — the wiring that puts it into `ExtensionContext` is
 * ticket 08's, since a silo extension is the first caller that needs it.
 *
 * `fetch` cannot express the pin: it resolves the hostname itself, which is the
 * same resolution a hostile DNS answer would win a second time. So the request is
 * made through `node:http` with the address already decided, and the client
 * presents a small result type rather than a stream.
 *
 * When an operator configures an `OutboundProxy`, every request opens an HTTP
 * CONNECT tunnel through it. The proxy resolves the target hostname, so the
 * local address check and pin apply to direct requests only. The scheme check
 * and per-hop redirect check still run before each tunnel is opened.
 */

export type AddressLookup = (hostname: string) => Promise<readonly string[]>;

/** Thrown, rather than returned, so a caller cannot mistake a refusal for a response. */
export class RequestRefusedError extends Error {
  readonly reason: 'scheme' | 'address' | 'url' | 'too-many-redirects' | 'loop';

  constructor(reason: RequestRefusedError['reason'], message: string) {
    super(message);
    this.name = 'RequestRefusedError';
    this.reason = reason;
  }
}

/** An operator-configured HTTP proxy; its host is reached without the address guard. */
export interface OutboundProxy {
  /** Host name or IP literal, without IPv6 brackets. */
  readonly host: string;
  /** TCP port of the proxy's CONNECT listener. */
  readonly port: number;
}

/** A proxy could not open or refused the CONNECT tunnel. */
export class ProxyError extends Error {
  /** The HTTP status the proxy answered with, when it sent one. */
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ProxyError';
    this.status = status;
  }
}

export interface GuardedRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Binary request body, sent verbatim (used by the avatar storage PUT). */
  readonly bodyBytes?: Uint8Array;
  readonly signal: AbortSignal;
  /** The most bytes of response body that will be read. */
  readonly sizeLimitBytes: number;
}

export interface GuardedResponse {
  readonly status: number;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** The body decoded as UTF-8. Kept for every existing text caller. */
  readonly body: string;
  /** The exact response bytes, including binary data and non-UTF-8 sequences. */
  readonly bytes: Uint8Array;
  /** False when the ceiling cut the body off before the response ended. */
  readonly complete: boolean;
  /** Stop downloading this response. Idempotent, and safe after it has ended. */
  abandon(): void;
}

/**
 * Set to `1` by the safe-fetch adapter on a response the ceiling truncated, so
 * an extension reading image bytes can treat a partial image as unusable rather
 * than validating a cut-off file.
 */
export const RESPONSE_TRUNCATED_HEADER = 'x-luigi-response-truncated';

export interface GuardedFetch {
  /** A document, with redirects followed and the address re-checked at each hop. */
  fetchDocument(
    url: string,
    options: Omit<GuardedRequest, 'url' | 'method'>,
  ): Promise<GuardedResponse>;
  /**
   * A form POST, whose redirects are never followed.
   *
   * A 3xx is returned as the answer, because following it would convert the POST
   * into a GET and silently misreport the outcome.
   */
  postForm(
    url: string,
    form: Readonly<Record<string, string>>,
    options: Omit<GuardedRequest, 'url' | 'method' | 'body'>,
  ): Promise<GuardedResponse>;
  /**
   * A binary PUT, whose redirects are never followed and whose body is sent as
   * the exact bytes supplied. The route is the same guarded direct address or
   * operator-configured CONNECT tunnel every other request uses.
   */
  putObject(
    url: string,
    options: {
      readonly headers: Readonly<Record<string, string>>;
      readonly body: Uint8Array;
      readonly signal: AbortSignal;
      readonly sizeLimitBytes: number;
    },
  ): Promise<GuardedResponse>;
}

export interface GuardedFetchOptions {
  /** Which addresses may be reached. Defaults to globally reachable ones. */
  readonly isAddressAllowed?: (address: string) => boolean;
  /** Defaults to the system resolver. Injected by tests and by a pinned resolver. */
  readonly lookup?: AddressLookup;
  /** Identifies the service, as the specification requires. */
  readonly userAgent?: string;
  readonly maxRedirects?: number;
  /**
   * Tunnel every request through this HTTP proxy. With a proxy configured the
   * target hostname is resolved by the proxy and `isAddressAllowed`/`lookup`
   * are not consulted; the proxy endpoint itself is operator configuration and
   * is reached directly.
   */
  readonly proxy?: OutboundProxy;
}

export const defaultUserAgent = 'luigi/0.1';

/** One DNS lookup, all answers, in the resolver's own order. */
export const systemLookup: AddressLookup = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses.map((entry) => entry.address));
    });
  });

export function createGuardedFetch(options: GuardedFetchOptions = {}): GuardedFetch {
  const isAllowed = options.isAddressAllowed ?? isPublicAddress;
  const lookup = options.lookup ?? systemLookup;
  const userAgent = options.userAgent ?? defaultUserAgent;
  const maxRedirects = options.maxRedirects ?? 5;
  const proxy = options.proxy;

  async function send(request: GuardedRequest, url: URL): Promise<GuardedResponse> {
    assertEligibleUrl(url);
    if (proxy !== undefined) return exchangeThroughProxy(request, url, proxy, userAgent);
    const address = await decideAddress(url, isAllowed, lookup);
    return exchangeDirect(request, url, address, userAgent);
  }

  async function followRedirects(request: GuardedRequest, start: URL): Promise<GuardedResponse> {
    const seen = new Set<string>();
    let url = start;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (seen.has(url.href)) {
        throw new RequestRefusedError('loop', `redirect loop at ${url.href}`);
      }
      seen.add(url.href);

      const response = await send(request, url);
      const location = response.headers['location'];
      if (response.status < 300 || response.status >= 400 || location === undefined) return response;
      // A hop that is about to be left behind stops downloading here rather than
      // having its body read for nothing.
      response.abandon();

      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new RequestRefusedError('url', `unusable redirect location ${JSON.stringify(location)}`);
      }
      url = assertEligibleUrl(next);
    }

    throw new RequestRefusedError(
      'too-many-redirects',
      `more than ${maxRedirects} redirects from ${start.href}`,
    );
  }

  return {
    async fetchDocument(url, requestOptions) {
      const parsed = assertEligibleUrl(parseUrl(url));
      return followRedirects({ ...requestOptions, url: parsed.href, method: 'GET' }, parsed);
    },

    async postForm(url, form, requestOptions) {
      const parsed = assertEligibleUrl(parseUrl(url));
      const body = new URLSearchParams(form).toString();
      const request: GuardedRequest = {
        ...requestOptions,
        url: parsed.href,
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': String(Buffer.byteLength(body)),
          accept: '*/*',
          'user-agent': userAgent,
          ...requestOptions.headers,
        },
      };
      // The address is checked before the POST is sent, and the redirect a
      // receiver answers with is handed back rather than followed.
      return send(request, parsed);
    },

    async putObject(url, putOptions) {
      const parsed = assertEligibleUrl(parseUrl(url));
      if (putOptions.signal.aborted) {
        throw putOptions.signal.reason ?? new Error('the request was aborted');
      }
      const request: GuardedRequest = {
        url: parsed.href,
        method: 'PUT',
        headers: headersForPut(putOptions.headers, putOptions.body.byteLength, parsed, userAgent),
        bodyBytes: putOptions.body,
        signal: putOptions.signal,
        sizeLimitBytes: putOptions.sizeLimitBytes,
      };
      // A 3xx is the answer: a PUT is never turned into a followed request.
      return send(request, parsed);
    },
  };
}

/**
 * Keep every SDK-prepared signed header exactly as given, merging only the
 * headers a local HTTP client must supply itself. Content-Length is always the
 * length of the bytes actually written, so a stale value cannot desynchronise
 * the wire request from its body.
 */
function headersForPut(
  supplied: Readonly<Record<string, string>>,
  byteLength: number,
  url: URL,
  userAgent: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const present = new Set<string>();
  for (const [name, value] of Object.entries(supplied)) {
    const lower = name.toLowerCase();
    if (lower === 'content-length') continue;
    // Host and User-Agent are merged over defaults by the shared request
    // options, so normalizing their spelling prevents duplicate headers when a
    // caller supplies them capitalized.
    headers[lower === 'host' || lower === 'user-agent' ? lower : name] = value;
    present.add(lower);
  }
  if (!present.has('host')) headers['host'] = url.host;
  if (!present.has('user-agent')) headers['user-agent'] = userAgent;
  headers['content-length'] = String(byteLength);
  return headers;
}

/** Parse, and refuse anything that is not an HTTP or HTTPS URL. */
function parseUrl(url: string): URL {
  try {
    return new URL(url);
  } catch {
    throw new RequestRefusedError('url', `${JSON.stringify(url)} is not a URL`);
  }
}

function assertEligibleUrl(url: URL): URL {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RequestRefusedError('scheme', `refusing the ${url.protocol} scheme at ${url.href}`);
  }
  return url;
}

/**
 * A URL that may be fetched, or `undefined` for one that may not.
 *
 * The same question `assertEligibleUrl` answers, asked by a caller that wants to
 * skip a URL rather than fail the request, and with the fragment dropped because
 * a fragment is not sent to a server.
 */
export function eligibleUrl(reference: string, base?: string): string | undefined {
  try {
    const url = base === undefined ? new URL(reference) : new URL(reference, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * The one resolution a request gets.
 *
 * Every answer is checked, so a host resolving to one public and one private
 * address is refused rather than raced. The address that comes back here is the
 * one the socket is opened to, which is what closes the rebinding window.
 */
async function decideAddress(
  url: URL,
  isAllowed: (address: string) => boolean,
  lookup: AddressLookup,
): Promise<string> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');

  if (isIP(hostname) !== 0) {
    if (!isAllowed(hostname)) {
      throw new RequestRefusedError('address', `${hostname} is not an address this service may reach`);
    }
    return hostname;
  }

  let addresses: readonly string[];
  try {
    addresses = await lookup(hostname);
  } catch (error) {
    throw new DnsError(hostname, error);
  }
  if (addresses.length === 0) throw new DnsError(hostname, undefined);

  const refused = addresses.filter((address) => !isAllowed(address));
  if (refused.length > 0) {
    throw new RequestRefusedError(
      'address',
      `${hostname} resolves to ${refused.join(', ')}, which this service may not reach`,
    );
  }
  return addresses[0] as string;
}

/** A hostname that does not resolve. Distinct from a refusal, and worth retrying. */
export class DnsError extends Error {
  readonly hostname: string;

  constructor(hostname: string, cause: unknown) {
    super(`could not resolve ${hostname}`, { cause });
    this.name = 'DnsError';
    this.hostname = hostname;
  }
}

function exchangeDirect(
  request: GuardedRequest,
  url: URL,
  address: string,
  userAgent: string,
): Promise<GuardedResponse> {
  const secure = url.protocol === 'https:';

  const requestOptions: RequestOptions = {
    ...commonRequestOptions(request, url, userAgent),
    // `lookup` is supplied by the pinned address below rather than by the
    // resolver, so the connection goes where the check went.
    lookup: (_hostname, options, callback) => {
      const family = isIP(address) === 6 ? 6 : 4;
      // `autoSelectFamily` makes Node ask for every answer and choose among
      // them; there is one answer here, and it is the one that was checked.
      if (options.all === true) callback(null, [{ address, family }]);
      else callback(null, address, family);
    },
    protocol: url.protocol,
    agent: false,
  };

  return performRequest(secure ? httpsRequest : httpRequest, requestOptions, url, request);
}

type RequestSender = (
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

async function exchangeThroughProxy(
  request: GuardedRequest,
  url: URL,
  proxy: OutboundProxy,
  userAgent: string,
): Promise<GuardedResponse> {
  const port = targetPort(url);
  const hostname = bareHostname(url);
  // `url.hostname` keeps the brackets an IPv6 authority needs.
  const authority = `${url.hostname}:${port}`;
  const socket = await openProxyTunnel(proxy, authority, request.signal);
  let requestSocket: Socket = socket;
  if (url.protocol === 'https:') {
    try {
      requestSocket = tlsConnect({
        socket,
        host: hostname,
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
      });
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  const requestOptions: RequestOptions = {
    ...commonRequestOptions(request, url, userAgent),
    createConnection: () => requestSocket,
  };
  const pending = performRequest(httpRequest, requestOptions, url, request);
  // A TLS socket resumes itself during its handshake. The plain socket handed
  // to a CONNECT tunnel is still paused from the tunnel handshake, so reading
  // starts after the client has installed its response parser on the socket.
  if (url.protocol === 'http:') requestSocket.resume();
  try {
    return await pending;
  } catch (error) {
    requestSocket.destroy();
    throw error;
  }
}

function performRequest(
  send: RequestSender,
  requestOptions: RequestOptions,
  url: URL,
  request: GuardedRequest,
): Promise<GuardedResponse> {
  return new Promise<GuardedResponse>((resolve, reject) => {
    const settled = { done: false };
    let outgoing: ClientRequest;
    try {
      outgoing = send(requestOptions, (incoming: IncomingMessage) => {
        const chunks: Buffer[] = [];
        let length = 0;
        let complete = true;

        incoming.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > request.sizeLimitBytes) {
            // Stop reading, and stop the destination writing: the caller decides
            // whether a truncated body is useless to it or irrelevant.
            complete = false;
            incoming.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        incoming.on('error', (error) => {
          // Destroying the stream to enforce the ceiling produces a socket error
          // on some platforms; the ceiling is the reason, and it is recorded
          // already.
          if (!settled.done && complete) reject(error);
        });
        incoming.on('close', () => settleResponse());
        incoming.on('end', () => settleResponse());

        function settleResponse(): void {
          if (settled.done) return;
          settled.done = true;
          const buffer = Buffer.concat(chunks);
          const bytes = new Uint8Array(buffer);
          const headers = flattenHeaders(incoming);
          if (!complete) headers[RESPONSE_TRUNCATED_HEADER] = '1';
          resolve({
            status: incoming.statusCode ?? 0,
            url: url.href,
            headers,
            body: buffer.toString('utf8'),
            bytes,
            complete,
            abandon: () => incoming.destroy(),
          });
        }
      });
    } catch (error) {
      reject(error);
      return;
    }

    outgoing.on('error', (error) => {
      if (settled.done) return;
      settled.done = true;
      reject(error);
    });
    if (request.method === 'POST') outgoing.write(request.body ?? '');
    else if (request.method === 'PUT' && request.bodyBytes !== undefined) {
      outgoing.write(Buffer.from(request.bodyBytes));
    }
    outgoing.end();
  });
}

const MAX_PROXY_RESPONSE_BYTES = 16_384;

/**
 * Open a CONNECT tunnel through the configured HTTP proxy.
 *
 * The socket is paused with any bytes that arrived after the response headers
 * pushed back, ready for TLS or HTTP to take it over. A proxy socket keeps a
 * no-op error listener so an error before its new owner attaches cannot become
 * an uncaught event; the owner still receives the same error.
 */
function openProxyTunnel(
  proxy: OutboundProxy,
  authority: string,
  signal: AbortSignal,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('the request was aborted'));
      return;
    }

    const socket = tcpConnect({ host: proxy.host, port: proxy.port });
    socket.on('error', () => {});
    let received = Buffer.alloc(0);
    let settled = false;

    const cleanup = (): void => {
      socket.off('connect', onConnect);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onAbort = (): void => fail(signal.reason ?? new Error('the request was aborted'));
    const onError = (error: Error): void => fail(error);
    const onClose = (): void =>
      fail(new ProxyError('the proxy closed the connection before accepting the tunnel'));
    const onConnect = (): void => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    };
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf('\r\n\r\n');
      if (end === -1) {
        if (received.length > MAX_PROXY_RESPONSE_BYTES) {
          fail(new ProxyError('the proxy sent an oversized CONNECT response'));
        }
        return;
      }
      const statusLine = received.subarray(0, end).toString('latin1').split('\r\n')[0] ?? '';
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s|$)/.exec(statusLine);
      if (match === null) {
        fail(new ProxyError(`the proxy sent a malformed CONNECT response: ${JSON.stringify(statusLine)}`));
        return;
      }
      const status = Number(match[1]);
      if (status < 200 || status >= 300) {
        fail(new ProxyError(`the proxy refused the tunnel to ${authority}: ${statusLine}`, status));
        return;
      }
      settled = true;
      cleanup();
      socket.pause();
      const rest = received.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    };

    socket.once('connect', onConnect);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function targetPort(url: URL): number {
  return url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
}

function bareHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

/**
 * The request shape both routes share. Setting `host` explicitly from the URL
 * keeps the default port out of the header; the proxy route sends through
 * `node:http` even for TLS, whose own default-port inference would add `:443`.
 */
function commonRequestOptions(
  request: GuardedRequest,
  url: URL,
  userAgent: string,
): RequestOptions {
  return {
    hostname: bareHostname(url),
    port: targetPort(url),
    path: `${url.pathname}${url.search}`,
    method: request.method,
    headers: { host: url.host, 'user-agent': userAgent, ...request.headers },
    signal: request.signal,
  };
}

function flattenHeaders(incoming: IncomingMessage): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(incoming.headers)) {
    headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}
