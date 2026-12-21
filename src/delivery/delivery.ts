import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';
import { sourceUrlFor } from '../core/opaque-id.ts';
import type { CoreServices } from '../core/services.ts';
import type { Repository, TargetRecord } from '../repository/interface.ts';
import type { DeliveryOutcome, DeliveryTransport } from './transport.ts';

/**
 * Advancing a target's delivery state.
 *
 * Delivery states are `unsent`, `sent`, `skipped`, `failed`, `error`. A 2xx is
 * success; a missing endpoint and a malformed URL are skipped; a client error or
 * a DNS failure is failed, and needs a human; a server error, a timeout, or a
 * rate limit is error and is retried with back-off.
 */

export interface DeliveryBackoff {
  readonly baseMs: number;
  readonly maxMs: number;
}

export const defaultDeliveryBackoff: DeliveryBackoff = {
  baseMs: 60_000,
  maxMs: 6 * 60 * 60 * 1_000,
};

/** The delay before attempt number `attempts` (1-based) may be retried. */
export function backoffDelayMs(attempts: number, backoff: DeliveryBackoff): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(backoff.baseMs * 2 ** exponent, backoff.maxMs);
}

export interface DeliveryRunSummary {
  readonly attempted: number;
  readonly sent: number;
  readonly skipped: number;
  readonly failed: number;
  readonly errored: number;
}

/** Options for one delivery pass. A bare run is ordinary and respects `nextAttemptAt`. */
export interface DeliveryRunOptions {
  /** Attempt every `unsent` or `error` target regardless of its next attempt time. */
  readonly force?: boolean;
  /**
   * When present, select only these target rows from the ordinary/forced
   * candidate set. A targeted pass still honours the candidate rules, so an
   * id whose row is absent, terminal, or not yet due is never attempted.
   */
  readonly targetIds?: ReadonlySet<string>;
}

export interface DeliveryServiceOptions extends CoreServices {
  readonly transport: DeliveryTransport;
  /** The origin `luigi` is served from, e.g. `https://luigi.example`. */
  readonly baseUrl: string;
  readonly backoff?: DeliveryBackoff;
}

export class DeliveryService {
  readonly #repo: Repository;
  readonly #transport: DeliveryTransport;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #backoff: DeliveryBackoff;
  readonly #baseUrl: string;
  readonly #signal: AbortSignal;
  /** Targets whose next attempt is a re-notification and must rediscover. */
  readonly #rediscovering = new Set<string>();

  constructor(options: DeliveryServiceOptions) {
    this.#repo = options.repo;
    this.#transport = options.transport;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#backoff = options.backoff ?? defaultDeliveryBackoff;
    this.#baseUrl = options.baseUrl;
    this.#signal = options.signal ?? new AbortController().signal;
  }

  /**
   * Mark a target whose next attempt is a re-notification (an edit or a
   * deletion), so it asks the receiver again instead of reusing its cached
   * endpoint. Ordinary retries keep honouring the cache's time to live.
   */
  markForRediscovery(targetId: string): void {
    this.#rediscovering.add(targetId);
  }

  /**
   * Attempt every selected target in the order the repository returns them. An
   * ordinary run selects only targets awaiting delivery now; a forced run
   * selects every `unsent` and `error` target regardless of `nextAttemptAt`.
   * Terminal `sent`, `skipped` and `failed` targets are never selected.
   */
  async run(options: DeliveryRunOptions = {}): Promise<DeliveryRunSummary> {
    const candidates =
      options.force === true
        ? await this.#repo.listPendingDeliveryTargets()
        : await this.#repo.listTargetsAwaitingDelivery(this.#clock.now());
    const targets =
      options.targetIds === undefined
        ? candidates
        : candidates.filter((target) => options.targetIds?.has(target.id) === true);

    const summary = { attempted: 0, sent: 0, skipped: 0, failed: 0, errored: 0 };
    for (const target of targets) {
      const updated = await this.attempt(target);
      summary.attempted += 1;
      if (updated.state === 'sent') summary.sent += 1;
      if (updated.state === 'skipped') summary.skipped += 1;
      if (updated.state === 'failed') summary.failed += 1;
      if (updated.state === 'error') summary.errored += 1;
    }
    return summary;
  }

  /** One attempt, and the target record that results from it. */
  async attempt(target: TargetRecord): Promise<TargetRecord> {
    const page = await this.#repo.getSourcePage(target.sourcePageId);
    if (page === undefined) {
      throw new Error(`target ${target.id} has no source page`);
    }

    const source = sourceUrlFor(this.#baseUrl, page.opaqueId);
    const now = this.#clock.now();
    const rediscover = this.#rediscovering.delete(target.id);
    const outcome = await this.#transport.deliver(
      { source, target: target.targetUrl },
      {
        signal: this.#signal,
        logger: this.#logger,
        rediscover,
      },
    );

    const attempts = target.attempts + 1;
    const updated: TargetRecord = {
      ...target,
      attempts,
      lastAttemptAt: now,
      ...attemptOutcome(outcome, attempts, now, this.#backoff),
    };

    await this.#repo.updateTarget(updated);
    this.#logger.info('delivery attempt', {
      targetId: target.id,
      sourcePageId: page.id,
      sourcePageOpaqueId: page.opaqueId,
      sourceUrl: source,
      targetUrl: target.targetUrl,
      previousState: target.state,
      state: updated.state,
      attempts,
      endpoint: updated.endpoint,
      statusCode: updated.statusCode,
      statusUrl: updated.statusUrl,
      reason: updated.lastReason,
      error: updated.lastError,
      nextAttemptAt: updated.nextAttemptAt?.toISOString(),
      rediscover,
    });
    return updated;
  }
}

type AttemptFields = Pick<
  TargetRecord,
  'state' | 'endpoint' | 'statusCode' | 'statusUrl' | 'lastReason' | 'lastError' | 'nextAttemptAt'
>;

/**
 * The fields of a target with no leftover outcome from a previous attempt.
 * Shared by a fresh attempt's outcome and by a target staged for redelivery.
 */
export function clearedAttemptFields(): AttemptFields {
  return {
    state: 'unsent',
    endpoint: undefined,
    statusCode: undefined,
    statusUrl: undefined,
    lastReason: undefined,
    lastError: undefined,
    nextAttemptAt: undefined,
  };
}

/**
 * What one attempt records, describing that attempt alone: a later attempt that
 * found no endpoint does not inherit the previous attempt's status code.
 *
 * The destination's own retry hint wins when it asks for longer than our
 * back-off, so a rate limit is never answered sooner than it was told to wait.
 */
export function attemptOutcome(
  outcome: DeliveryOutcome,
  attempts: number,
  now: Date,
  backoff: DeliveryBackoff,
): AttemptFields {
  const bare = clearedAttemptFields();

  switch (outcome.kind) {
    case 'sent':
      return { ...bare, state: 'sent', endpoint: outcome.endpoint, statusCode: outcome.statusCode, statusUrl: outcome.statusUrl };
    case 'skipped':
      return { ...bare, state: 'skipped', lastReason: outcome.reason };
    case 'failed':
      return {
        ...bare,
        state: 'failed',
        endpoint: outcome.endpoint,
        statusCode: outcome.statusCode,
        lastReason: outcome.reason,
        lastError: outcome.error,
      };
    case 'error': {
      const delay = Math.max(backoffDelayMs(attempts, backoff), outcome.retryAfterMs ?? 0);
      return {
        ...bare,
        state: 'error',
        endpoint: outcome.endpoint,
        statusCode: outcome.statusCode,
        lastReason: outcome.reason,
        lastError: outcome.error,
        nextAttemptAt: new Date(now.getTime() + delay),
      };
    }
  }
}
