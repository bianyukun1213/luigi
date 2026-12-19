import type { Clock } from './clock.ts';
import type { Logger } from './logger.ts';
import type {
  AuthorRefreshService,
  AuthorRefreshTickOptions,
  AuthorRefreshTickReport,
} from './author-refresh.ts';
import type {
  ScheduledLoopStatus,
  ScheduledLoopWakeOptions,
  WaitUntil,
} from '../scheduling/scheduled-loop.ts';
import { ScheduledLoop } from '../scheduling/scheduled-loop.ts';

/**
 * The automatic author refresh loop. All policy — persisted due times,
 * eligibility, account choice, account and author concurrency, backoff,
 * retry-after hints and writes — belongs to AuthorRefreshService. This class
 * only supplies the reusable ScheduledLoop's wake timing: one pass now, then
 * the earlier of the earliest eligible persisted due time and the idle ceiling.
 */

/** The longest the author refresh loop waits between checks. Defaults to one minute. */
export const DEFAULT_AUTHOR_REFRESH_IDLE_MS = 60_000;

export interface AuthorRefreshSchedulerOptions {
  readonly authorRefresh: AuthorRefreshService;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly signal?: AbortSignal;
  /** How the loop waits. Defaults to the Croner one-shot timer. */
  readonly waitUntil?: WaitUntil;
  /** Idle ceiling between due-time checks. Defaults to {@link DEFAULT_AUTHOR_REFRESH_IDLE_MS}. */
  readonly idleSleepMs?: number;
}

export class AuthorRefreshScheduler {
  readonly #authorRefresh: AuthorRefreshService;
  readonly #loop: ScheduledLoop;

  constructor(options: AuthorRefreshSchedulerOptions) {
    this.#authorRefresh = options.authorRefresh;
    this.#loop = new ScheduledLoop({
      run: (context) => options.authorRefresh.tick(undefined, { force: context.force }),
      nextDueAt: () => options.authorRefresh.nextDueAt(),
      intervalMs: options.idleSleepMs ?? DEFAULT_AUTHOR_REFRESH_IDLE_MS,
      failureMessage: 'an author refresh pass failed',
      clock: options.clock,
      logger: options.logger,
      signal: options.signal,
      waitUntil: options.waitUntil,
    });
  }

  /** Start the loop. Starting a started loop does nothing. */
  start(): void {
    this.#loop.start();
  }

  /** Ask the loop to look at the due authors now instead of waiting out its wait. */
  wake(options?: ScheduledLoopWakeOptions): void {
    this.#loop.wake(options);
  }

  /** The loop's observable runtime state. */
  status(): ScheduledLoopStatus {
    return this.#loop.status();
  }

  /** Stop the loop and let any pass already under way finish. */
  async stop(): Promise<void> {
    await this.#loop.stop();
  }

  /** Run one automatic pass directly, for tests and deterministic callers. */
  tick(now?: Date, options?: AuthorRefreshTickOptions): Promise<AuthorRefreshTickReport> {
    return this.#authorRefresh.tick(now, options);
  }

  /** The earliest eligible persisted due time, for the loop's wake target. */
  nextDueAt(): Promise<Date | undefined> {
    return this.#authorRefresh.nextDueAt();
  }
}
