import { html as parse5Html, parse, type DefaultTreeAdapterTypes } from 'parse5';

import { eligibleUrl, type GuardedFetch } from './guarded-fetch.ts';

/**
 * Finding the endpoint a target's document advertises.
 *
 * The specification's precedence is exact and load-bearing: an HTTP `Link` header
 * first, then the first `<link>` or `<a>` with that relation in document order.
 * Two sites that advertise in both places expect the header's value to win, so
 * the order is the contract rather than an implementation detail.
 *
 * A relative endpoint resolves against the target, not against the source page:
 * an endpoint is a property of the receiver, and the receiver is the target.
 */

/** Where a discovered endpoint was advertised, or that it came from the cache. */
export type EndpointSource = 'header' | 'element' | 'cache';

export interface DiscoveredEndpoint {
  readonly endpoint: string;
  readonly source: EndpointSource;
}

/** One link-value out of a `Link` header, with its parameters. */
export interface LinkHeaderValue {
  readonly target: string;
  readonly params: ReadonlyMap<string, string>;
}

/** The relations that mean "this document accepts Webmentions", including the legacy one. */
const WEBMENTION_RELATIONS = new Set(['webmention', 'http://webmention.org/']);

export function parseLinkHeader(header: string): LinkHeaderValue[] {
  const values: LinkHeaderValue[] = [];

  for (const value of splitTopLevel(header, ',')) {
    const match = /^\s*<([^>]*)>\s*([\s\S]*)$/.exec(value);
    if (match === null) continue;

    const target = match[1] ?? '';
    const params = new Map<string, string>();
    for (const segment of splitTopLevel(match[2] ?? '', ';')) {
      const equals = segment.indexOf('=');
      if (equals === -1) continue;
      const name = segment.slice(0, equals).trim().toLowerCase();
      let parameter = segment.slice(equals + 1).trim();
      if (parameter.startsWith('"') && parameter.endsWith('"') && parameter.length >= 2) {
        parameter = parameter.slice(1, -1).replace(/\\(.)/g, '$1');
      }
      if (name !== '') params.set(name, parameter);
    }
    values.push({ target, params });
  }
  return values;
}

/** Whether a `rel` attribute, of either spelling, names the Webmention relation. */
export function hasWebmentionRelation(rel: string | undefined): boolean {
  if (rel === undefined) return false;
  return rel
    .trim()
    .split(/\s+/)
    .some((token) => WEBMENTION_RELATIONS.has(token.toLowerCase()));
}

/**
 * The document's own advertisements, in document order.
 *
 * Only real HTML elements from the parsed tree are considered: markup inside
 * comments, script/style text and inert template contents never becomes an
 * element. Attribute values are already HTML-decoded by parse5. A parser failure
 * leaves the document with no HTML advertisement rather than failing discovery.
 */
export function findAdvertisedEndpoints(html: string): string[] {
  try {
    const document = parse(html);
    const found: string[] = [];
    const pending: DefaultTreeAdapterTypes.ChildNode[] = [...document.childNodes].reverse();

    while (pending.length > 0) {
      const node = pending.pop();
      if (node === undefined || !isElement(node)) continue;

      if (isHtmlElement(node, 'link') || isHtmlElement(node, 'a')) {
        const href = getAttribute(node, 'href');
        if (hasWebmentionRelation(getAttribute(node, 'rel')) && href !== undefined && href !== '') {
          found.push(href);
        }
      }

      // The inert contents of an HTML template live in `node.content`, a separate
      // fragment that is never walked. Its own `childNodes` stay untouched.
      if (isHtmlElement(node, 'template')) continue;

      for (let index = node.childNodes.length - 1; index >= 0; index -= 1) {
        const child = node.childNodes[index];
        if (child !== undefined) pending.push(child);
      }
    }

    return found;
  } catch {
    return [];
  }
}

/**
 * The endpoint this document advertises, or `undefined`.
 *
 * A relative reference is resolved against `baseUrl` and its fragment is dropped:
 * an endpoint is fetched, and a fragment is not sent to a server.
 */
export function endpointFrom(
  header: string | undefined,
  html: string,
  baseUrl: string,
): DiscoveredEndpoint | undefined {
  if (header !== undefined) {
    for (const value of parseLinkHeader(header)) {
      if (value.params.get('rel')?.split(/\s+/).some((rel) => hasWebmentionRelation(rel))) {
        const endpoint = resolve(value.target, baseUrl);
        if (endpoint !== undefined) return { endpoint, source: 'header' };
      }
    }
  }

  if (html !== '') {
    for (const href of findAdvertisedEndpoints(html)) {
      const endpoint = resolve(href, baseUrl);
      if (endpoint !== undefined) return { endpoint, source: 'element' };
    }
  }

  return undefined;
}

export interface DiscoveryRequest {
  readonly target: string;
  readonly signal: AbortSignal;
  /** The most bytes of target document that will be read. */
  readonly sizeLimitBytes: number;
}

export interface DiscoveryOutcome {
  readonly found?: DiscoveredEndpoint;
  /** The status the target document answered with. */
  readonly status: number;
  /** The target document's headers, so the transport can honour its cache policy. */
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export interface EndpointDiscovery {
  discover(request: DiscoveryRequest): Promise<DiscoveryOutcome>;
}

/** The target document exceeded the ceiling, so its advertisements were never fully read. */
export class DiscoveryTooLargeError extends Error {
  constructor(target: string, limitBytes: number) {
    super(`${target} answered with more than ${limitBytes} bytes`);
    this.name = 'DiscoveryTooLargeError';
  }
}

export interface EndpointDiscoveryOptions {
  readonly fetch: GuardedFetch;
}

export class HttpEndpointDiscovery implements EndpointDiscovery {
  readonly #fetch: GuardedFetch;

  constructor(options: EndpointDiscoveryOptions) {
    this.#fetch = options.fetch;
  }

  async discover(request: DiscoveryRequest): Promise<DiscoveryOutcome> {
    const response = await this.#fetch.fetchDocument(request.target, {
      signal: request.signal,
      sizeLimitBytes: request.sizeLimitBytes,
      headers: { accept: 'text/html, application/xhtml+xml;q=0.9, */*;q=0.1' },
    });

    // A document that was cut off might have advertised the endpoint further
    // down, so its silence is not an answer. This is the whole point of the
    // ceiling: abandon the response instead of buffering it.
    if (!response.complete) {
      throw new DiscoveryTooLargeError(request.target, request.sizeLimitBytes);
    }

    // The body is read whatever the destination calls it. The specification's
    // precedence is about where the advertisement appears, and a receiver with a
    // misconfigured content type still advertises the endpoint it accepts.
    return {
      found: endpointFrom(response.headers['link'], response.body, request.target),
      status: response.status,
      headers: response.headers,
    };
  }
}

/**
 * How long a discovery answer may be reused, in the destination's own words.
 *
 * An explicit `no-store` or `max-age=0` is honoured as "ask again", and a
 * destination that says nothing gets the transport's own time to live.
 */
export function cacheTtlMs(
  headers: Readonly<Record<string, string | undefined>>,
  fallbackTtlMs: number,
  now: Date,
): number {
  const cacheControl = headers['cache-control'];
  if (cacheControl !== undefined) {
    const directives = cacheControl.toLowerCase();
    if (/\bno-store\b|\bno-cache\b/.test(directives)) return 0;
    const maxAge = /\b(?:s-maxage|max-age)\s*=\s*(\d+)/.exec(directives);
    if (maxAge?.[1] !== undefined) return Math.min(Number(maxAge[1]) * 1_000, fallbackTtlMs);
  }

  const expires = headers['expires'];
  if (expires !== undefined) {
    const at = Date.parse(expires);
    if (!Number.isNaN(at)) return Math.max(0, Math.min(at - now.getTime(), fallbackTtlMs));
  }

  return fallbackTtlMs;
}

/** A URL that the transport can act on, or `undefined` for one it cannot. */
export function resolve(reference: string, baseUrl: string): string | undefined {
  return eligibleUrl(reference, baseUrl);
}

function isElement(node: DefaultTreeAdapterTypes.ChildNode): node is DefaultTreeAdapterTypes.Element {
  return 'tagName' in node;
}

function isHtmlElement(node: DefaultTreeAdapterTypes.Element, tagName: string): boolean {
  return node.namespaceURI === parse5Html.NS.HTML && node.tagName === tagName;
}

function getAttribute(node: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  return node.attrs.find((attribute) => attribute.name.toLowerCase() === name)?.value;
}

/** Split on a delimiter that is not inside a quoted string. */
function splitTopLevel(source: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: string | undefined;

  for (const character of source) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      continue;
    }
    if (character === delimiter) {
      parts.push(current);
      current = '';
      continue;
    }
    current += character;
  }

  parts.push(current);
  return parts;
}
