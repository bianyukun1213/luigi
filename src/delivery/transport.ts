import type { Logger } from '../core/logger.ts';

/**
 * Delivery of one Webmention.
 *
 * The transport owns endpoint discovery, the POST, and the safe-transport rules.
 * The core owns what the outcome means for a target's delivery state, so a
 * second transport cannot invent a sixth state.
 */

export interface DeliveryRequest {
  /** The URL `luigi` serves, and the Webmention's `source`. */
  readonly source: string;
  /** A URL on one of the user's configured own sites, and the Webmention's `target`. */
  readonly target: string;
}

export interface DeliveryContext {
  readonly signal: AbortSignal;
  readonly logger: Logger;
  /**
   * True when this attempt is a re-notification. A transport must then
   * rediscover the endpoint rather than reuse an endpoint cached for the
   * receiver.
   */
  readonly rediscover?: boolean;
}

/** Why an attempt did not deliver, in the vocabulary the delivery view speaks. */
export type SkipReason = 'no-endpoint' | 'malformed-url' | 'delivery-disabled';
/** A settled failure: it needs a human, because retrying it changes nothing. */
export type FailureReason =
  | 'client-error'
  | 'dns'
  /** The checked address is not one this service may reach. */
  | 'ineligible-address'
  /** The response exceeded the transport's byte ceiling. */
  | 'oversized-response';
export type ErrorReason = 'server-error' | 'timeout' | 'rate-limited';

export type DeliveryOutcome =
  /** Any 2xx. */
  | {
      readonly kind: 'sent';
      readonly endpoint: string;
      readonly statusCode: number;
      /** The `Location` a receiver answers a 201 with. */
      readonly statusUrl?: string;
    }
  /** The destination advertises no endpoint, or delivery is off. */
  | { readonly kind: 'skipped'; readonly reason: SkipReason }
  /** The destination answered with a client error, or the host does not resolve. */
  | {
      readonly kind: 'failed';
      readonly reason: FailureReason;
      readonly error: string;
      readonly statusCode?: number;
      readonly endpoint?: string;
    }
  /** Worth retrying: a server error, a timeout, or a rate limit. */
  | {
      readonly kind: 'error';
      readonly reason: ErrorReason;
      readonly error: string;
      readonly statusCode?: number;
      readonly endpoint?: string;
      readonly retryAfterMs?: number;
    };

export interface DeliveryTransport {
  deliver(request: DeliveryRequest, ctx: DeliveryContext): Promise<DeliveryOutcome>;
}
