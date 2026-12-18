import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import { isPublicAddress } from '../core/address-guard.ts';
import { errorMessage } from '../core/errors.ts';
import type { EndpointCache } from './endpoint-cache.ts';
import { InMemoryEndpointCache } from './endpoint-cache.ts';
import {
  HttpEndpointDiscovery,
  DiscoveryTooLargeError,
  cacheTtlMs,
  resolve,
  type DiscoveredEndpoint,
  type EndpointDiscovery,
} from './endpoint-discovery.ts';
import {
  DnsError,
  RequestRefusedError,
  createGuardedFetch,
  eligibleUrl,
  type AddressLookup,
  type GuardedFetch,
} from './guarded-fetch.ts';
import type {
  DeliveryContext,
  DeliveryOutcome,
  DeliveryRequest,
  DeliveryTransport,
  ErrorReason,
  FailureReason,
} from './transport.ts';

/**
 * Delivering a Webmention to a receiver on the network.
 *
 * Discovery finds the endpoint, the endpoint gets a form-encoded `source` and
 * `target`, and any 2xx is success. What each answer means for the target's
 * delivery state is the core's decision, so this class answers in the reasons the
 * state machine already speaks and invents no state of its own.
 */

export interface WebmentionTransportOptions {
  readonly clock?: Clock;
  /** Defaults to a fetch that reaches globally routable addresses only. */
  readonly fetch?: GuardedFetch;
  readonly discovery?: EndpointDiscovery;
  readonly cache?: EndpointCache;
  /** How long a discovery answer is reused when the destination says nothing. */
  readonly endpointTtlMs?: number;
  readonly discoverySizeLimitBytes?: number;
  readonly responseSizeLimitBytes?: number;
  readonly requestTimeoutMs?: number;
  /**
   * Which address literals a request may reach. The default is the production
   * policy; the transport's own tests point it at the loopback interface.
   */
  readonly isAddressAllowed?: (address: string) => boolean;
  /** Defaults to the system resolver. */
  readonly lookup?: AddressLookup;
  readonly userAgent?: string;
}

/** A destination's advertised endpoint is cached for two hours by default. */
export const defaultEndpointTtlMs = 2 * 60 * 60 * 1_000;

/** A target document is HTML, and a megabyte of it is already a very large page. */
export const defaultDiscoverySizeLimitBytes = 1_048_576;

/** An endpoint's answer matters for its status code and its `Location`, nothing else. */
export const defaultResponseSizeLimitBytes = 8_192;

export const defaultRequestTimeoutMs = 15_000;

export class WebmentionTransport implements DeliveryTransport {
  readonly #clock: Clock;
  readonly #fetch: GuardedFetch;
  readonly #discovery: EndpointDiscovery;
  readonly #cache: EndpointCache;
  readonly #endpointTtlMs: number;
  readonly #discoverySizeLimitBytes: number;
  readonly #responseSizeLimitBytes: number;
  readonly #requestTimeoutMs: number;

  constructor(options: WebmentionTransportOptions = {}) {
    this.#clock = options.clock ?? systemClock;
    this.#fetch =
      options.fetch ??
      createGuardedFetch({
        isAddressAllowed: options.isAddressAllowed ?? isPublicAddress,
        lookup: options.lookup,
        userAgent: options.userAgent,
      });
    this.#discovery = options.discovery ?? new HttpEndpointDiscovery({ fetch: this.#fetch });
    this.#cache = options.cache ?? new InMemoryEndpointCache({ clock: this.#clock });
    this.#endpointTtlMs = options.endpointTtlMs ?? defaultEndpointTtlMs;
    this.#discoverySizeLimitBytes = options.discoverySizeLimitBytes ?? defaultDiscoverySizeLimitBytes;
    this.#responseSizeLimitBytes = options.responseSizeLimitBytes ?? defaultResponseSizeLimitBytes;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs;
  }

  async deliver(request: DeliveryRequest, ctx: DeliveryContext): Promise<DeliveryOutcome> {
    const cacheKey = endpointCacheKey(request.target);
    if (cacheKey === undefined) {
      ctx.logger.warn('refusing a target that is not an HTTP URL', { target: request.target });
      return { kind: 'skipped', reason: 'malformed-url' };
    }

    const deadline = this.#requestSignal(ctx.signal);
    let found: DiscoveredEndpoint | undefined;
    try {
      if (ctx.rediscover === true) {
        // A re-notification asks the receiver again. Dropping the entry
        // first also keeps a failed fresh discovery from leaving the old answer
        // cached for a later ordinary attempt.
        this.#cache.forget(cacheKey);
      }
      const cached = ctx.rediscover === true ? undefined : this.#cache.get(cacheKey);
      if (cached !== undefined) {
        // The entry remembers an endpoint, not where it was advertised, so the
        // provenance of a cached answer is simply that it is cached.
        found = cached.endpoint === undefined ? undefined : { endpoint: cached.endpoint, source: 'cache' };
        ctx.logger.debug('reused a cached endpoint', { target: request.target, endpoint: cached.endpoint });
      } else {
        found = await this.#discover(request, ctx, deadline, cacheKey);
      }
    } catch (error) {
      return this.#describeFailure(error, ctx, request, deadline, undefined, cacheKey);
    }

    if (found === undefined) {
      ctx.logger.info('no endpoint advertised', { target: request.target });
      return { kind: 'skipped', reason: 'no-endpoint' };
    }

    try {
      return await this.#notify(found.endpoint, request, ctx, deadline);
    } catch (error) {
      return this.#describeFailure(error, ctx, request, deadline, found.endpoint, cacheKey);
    }
  }

  async #discover(
    request: DeliveryRequest,
    ctx: DeliveryContext,
    deadline: AbortSignal,
    cacheKey: string,
  ): Promise<DiscoveredEndpoint | undefined> {
    const outcome = await this.#discovery.discover({
      target: request.target,
      signal: deadline,
      sizeLimitBytes: this.#discoverySizeLimitBytes,
    });

    // A malformed advertisement is treated as no advertisement: the destination
    // answered, and what it answered is not an endpoint.
    const advertised = outcome.found;
    const found =
      advertised !== undefined && resolve(advertised.endpoint, request.target) !== undefined
        ? advertised
        : undefined;

    if (advertised !== undefined && found === undefined) {
      ctx.logger.warn('the advertised endpoint is not an HTTP URL', {
        target: request.target,
        endpoint: advertised.endpoint,
      });
    }

    // A miss is cached as thoroughly as a hit: a page that advertises nothing is
    // not worth asking about again either. A page that could not be read is not
    // cached at all, so a receiver's bad minute does not become its answer for
    // the next two hours.
    if (outcome.status >= 200 && outcome.status < 300) {
      this.#cache.set({
        cacheKey,
        endpoint: found?.endpoint,
        ttlMs: cacheTtlMs(outcome.headers, this.#endpointTtlMs, this.#clock.now()),
      });
    }

    ctx.logger.debug('discovered an endpoint', {
      target: request.target,
      endpoint: found?.endpoint,
      source: found?.source,
    });

    // A page that could not be read has not said "no endpoint": it has said
    // nothing, and the difference is what the delivery view reports.
    if (found === undefined && (outcome.status < 200 || outcome.status >= 300)) {
      throw new TargetUnreadableError(request.target, outcome.status);
    }
    return found;
  }

  async #notify(
    endpoint: string,
    request: DeliveryRequest,
    ctx: DeliveryContext,
    deadline: AbortSignal,
  ): Promise<DeliveryOutcome> {
    const response = await this.#fetch.postForm(
      endpoint,
      { source: request.source, target: request.target },
      { signal: deadline, sizeLimitBytes: this.#responseSizeLimitBytes },
    );

    // A receiver may answer with a relative `Location`. It means a URL, and the
    // record says which one, so a reader does not have to know what it was
    // relative to.
    const location = response.headers['location'];
    const resolvedLocation = location === undefined ? undefined : resolve(location, endpoint);
    const retryAfterMs = retryAfterMsFrom(response.headers['retry-after'], this.#clock.now());

    if (response.status >= 200 && response.status < 300) {
      ctx.logger.info('webmention accepted', { endpoint, statusCode: response.status });
      return { kind: 'sent', endpoint, statusCode: response.status, statusUrl: resolvedLocation };
    }

    const refused = classifyStatus(response.status);
    ctx.logger.warn('the endpoint refused the mention', {
      endpoint,
      statusCode: response.status,
      reason: refused.reason,
    });

    if (refused.kind === 'error') {
      return {
        kind: 'error',
        reason: refused.reason,
        endpoint,
        statusCode: response.status,
        error: `the endpoint answered ${response.status}`,
        retryAfterMs,
      };
    }

    return {
      kind: 'failed',
      reason: refused.reason,
      endpoint,
      statusCode: response.status,
      error:
        response.status >= 300 && response.status < 400
          ? `the endpoint redirected to ${resolvedLocation ?? 'a URL it did not name'}; a POST is not followed`
          : `the endpoint answered ${response.status}`,
    };
  }

  /**
   * One deadline per delivery, composed with the caller's shutdown signal.
   *
   * A target that hangs is a target that must not hold the delivery loop open, so
   * the timeout is the transport's rather than each socket's. A socket aborted by
   * it reports an abort rather than a timeout, so the signal itself is what
   * decides which of the two happened.
   */
  #requestSignal(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([signal, AbortSignal.timeout(this.#requestTimeoutMs)]);
  }

  #describeFailure(
    error: unknown,
    ctx: DeliveryContext,
    request: DeliveryRequest,
    deadline: AbortSignal,
    endpoint: string | undefined,
    cacheKey: string,
  ): DeliveryOutcome {
    const described = describeError(error, deadline);

    ctx.logger.warn('delivery attempt did not complete', {
      target: request.target,
      endpoint,
      reason: described.outcome.kind === 'sent' ? 'sent' : described.outcome.reason,
      error: 'error' in described.outcome ? described.outcome.error : undefined,
    });

    if (described.forgetCachedEndpoint) this.#cache.forget(cacheKey);

    return described.outcome;
  }
}

/**
 * The target document could not be read, so discovery has no answer.
 *
 * Distinct from "the page advertises nothing": the delivery view shows a receiver
 * that answers 404 differently from one that answers 200 with no mention of
 * Webmentions, because the first is a mistake on the site and the second is a
 * site that does not accept mentions.
 */
class TargetUnreadableError extends Error {
  readonly statusCode: number;

  constructor(target: string, statusCode: number) {
    super(`${target} answered ${statusCode}`);
    this.name = 'TargetUnreadableError';
    this.statusCode = statusCode;
  }
}

/**
 * The cache key: the receiver, not the page.
 *
 * A receiver advertises one endpoint for its site, so every target on its domain
 * shares the entry — which is what `core-state-machine.md` settles and what makes
 * a hundred posts cost one discovery. A site's home page is its own key, because
 * a site may advertise differently at `/` than under it.
 */
export function endpointCacheKey(target: string): string | undefined {
  const href = eligibleUrl(target);
  if (href === undefined) return undefined;

  const url = new URL(href);
  const origin = `${url.protocol}//${url.host}`;
  return url.pathname === '/' || url.pathname === '' ? `${origin}/` : origin;
}

interface DescribedError {
  readonly outcome: DeliveryOutcome;
  /** Whether the endpoint the cache holds stops being worth trying. */
  readonly forgetCachedEndpoint: boolean;
}

/**
 * What one thrown error means for the target.
 *
 * A refusal is settled, so it is recorded as failed and needs a human; a network
 * condition is transient, so it is recorded as error and retried. The outcome
 * carries the reason and the message, so nothing restates them here.
 */
function describeError(error: unknown, deadline: AbortSignal): DescribedError {
  if (error instanceof TargetUnreadableError) {
    const refused = classifyStatus(error.statusCode);
    const outcome: DeliveryOutcome =
      refused.kind === 'error'
        ? { kind: 'error', reason: refused.reason, statusCode: error.statusCode, error: error.message }
        : { kind: 'failed', reason: refused.reason, statusCode: error.statusCode, error: error.message };
    // The answer is not an answer, so nothing about this target is remembered.
    return { outcome, forgetCachedEndpoint: false };
  }

  if (error instanceof DiscoveryTooLargeError) {
    return {
      outcome: { kind: 'failed', reason: 'oversized-response', error: error.message },
      forgetCachedEndpoint: false,
    };
  }

  if (error instanceof RequestRefusedError) {
    // `malformed-url` is the vocabulary's word for "there is no URL here to
    // send to", which covers a scheme that is not HTTP or HTTPS.
    const outcome: DeliveryOutcome =
      error.reason === 'scheme'
        ? { kind: 'skipped', reason: 'malformed-url' }
        : { kind: 'failed', reason: 'ineligible-address', error: error.message };
    // An address that may not be reached is a settled fact, so a remembered
    // endpoint there is not worth keeping.
    return { outcome, forgetCachedEndpoint: error.reason === 'address' };
  }

  if (error instanceof DnsError) {
    // A name that did not resolve this minute says nothing about the endpoint
    // that was discovered from it earlier.
    return {
      outcome: { kind: 'failed', reason: 'dns', error: error.message },
      forgetCachedEndpoint: false,
    };
  }

  const reason = reasonFromErrorCode(errorCodeOf(error), deadline);
  return {
    outcome: { kind: 'error', reason, error: errorMessage(error) },
    forgetCachedEndpoint: false,
  };
}

/**
 * What an HTTP status means for the target.
 *
 * The five delivery states are the core's, so this answers with the two that are
 * not a success: a client error is settled and needs a human, and a server error,
 * a timeout, and a rate limit are worth retrying.
 */
type Refusal =
  | { readonly kind: 'failed'; readonly reason: FailureReason }
  | { readonly kind: 'error'; readonly reason: ErrorReason };

function classifyStatus(status: number): Refusal {
  if (status === 429) return { kind: 'error', reason: 'rate-limited' };
  if (status === 408) return { kind: 'error', reason: 'timeout' };
  if (status >= 500) return { kind: 'error', reason: 'server-error' };
  return { kind: 'failed', reason: 'client-error' };
}

function reasonFromErrorCode(code: string | undefined, deadline: AbortSignal): ErrorReason {
  switch (code) {
    case 'ETIMEDOUT':
      return 'timeout';
    case 'ABORT_ERR':
      // The socket reports an abort either way, so the signal says which: our own
      // deadline, or the caller shutting the process down.
      return isTimeout(deadline.reason) ? 'timeout' : 'server-error';
    default:
      // Everything else that got this far is a socket or connection failure,
      // which is worth retrying rather than reporting as a settled refusal.
      return 'server-error';
  }
}

function isTimeout(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError';
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    const name = (error as { name?: unknown }).name;
    // A socket Node aborts reports `AbortError`; a stream that ran out of its own
    // deadline reports `TimeoutError`.
    if (name === 'TimeoutError') return 'ETIMEDOUT';
    if (name === 'AbortError') return 'ABORT_ERR';
  }
  return undefined;
}

/** `Retry-After` in either of its two forms, as a delay from now. */
export function retryAfterMsFrom(header: string | undefined, now: Date): number | undefined {
  if (header === undefined) return undefined;

  const seconds = Number(header.trim());
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);

  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now.getTime());
}
