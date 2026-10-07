import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';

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

export interface GuardedRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
  /** The most bytes of response body that will be read. */
  readonly sizeLimitBytes: number;
}

export interface GuardedResponse {
  readonly status: number;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
  /** False when the ceiling cut the body off before the response ended. */
  readonly complete: boolean;
  /** Stop downloading this response. Idempotent, and safe after it has ended. */
  abandon(): void;
}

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
}

export interface GuardedFetchOptions {
  /** Which addresses may be reached. Defaults to globally reachable ones. */
  readonly isAddressAllowed?: (address: string) => boolean;
  /** Defaults to the system resolver. Injected by tests and by a pinned resolver. */
  readonly lookup?: AddressLookup;
  /** Identifies the service, as the specification requires. */
  readonly userAgent?: string;
  readonly maxRedirects?: number;
}

export const defaultUserAgent = 'luigi/0.1 (+https://github.com/luigi)';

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

  async function send(request: GuardedRequest, url: URL): Promise<GuardedResponse> {
    assertEligibleUrl(url);
    const address = await decideAddress(url, isAllowed, lookup);
    return exchange(request, url, address, userAgent);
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
  };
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

async function exchange(
  request: GuardedRequest,
  url: URL,
  address: string,
  userAgent: string,
): Promise<GuardedResponse> {
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  const secure = url.protocol === 'https:';

  const requestOptions: RequestOptions = {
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
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port,
    path: `${url.pathname}${url.search}`,
    method: request.method,
    headers: { 'user-agent': userAgent, ...request.headers },
    signal: request.signal,
    agent: false,
  };

  return new Promise<GuardedResponse>((resolve, reject) => {
    const send = secure ? httpsRequest : httpRequest;
    const settled = { done: false };

    const outgoing = send(requestOptions, (incoming: IncomingMessage) => {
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
        resolve({
          status: incoming.statusCode ?? 0,
          url: url.href,
          headers: flattenHeaders(incoming),
          body: Buffer.concat(chunks).toString('utf8'),
          complete,
          abandon: () => incoming.destroy(),
        });
      }
    });

    outgoing.on('error', (error) => {
      if (settled.done) return;
      settled.done = true;
      reject(error);
    });
    if (request.method === 'POST') outgoing.write(request.body ?? '');
    outgoing.end();
  });
}

function flattenHeaders(incoming: IncomingMessage): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(incoming.headers)) {
    headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}
