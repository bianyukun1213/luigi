import { Cron } from 'croner';

import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import type { Logger } from '../core/logger.ts';
import { silentLogger } from '../core/logger.ts';

/**
 * Wait until an absolute instant or until the signal aborts, whichever comes first.
 * Aborting is a normal early return, never a rejection.
 *
 * A rejection is treated as a failed iteration while the loop is running: it is
 * logged with the configured failure message, and the loop runs another pass
 * straight away instead of waiting again. A rejection after `stop()` is ignored
 * and the loop exits.
 */
export type WaitUntil = (at: Date, signal: AbortSignal) => Promise<void>;

export interface ScheduledLoopOptions {
  /** One pass. Its resolved value is ignored. */
  readonly run: () => Promise<unknown>;
  /** The fixed post-pass wait, or the idle ceiling when due-driven. */
  readonly intervalMs: number;
  readonly failureMessage: string;
  /** Presence selects due-driven mode. */
  readonly nextDueAt?: () => Promise<Date | undefined>;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly signal?: AbortSignal;
  readonly waitUntil?: WaitUntil;
}

/**
 * Wait for one absolute instant using a single Croner one-shot date job.
 *
 * An already-aborted signal creates no job. Aborting a pending wait stops the
 * job, removes the listener and resolves normally; so does the timer firing.
 */
export const cronerWaitUntil: WaitUntil = (at, signal) => {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let job: Cron | undefined;
    let settled = false;

    const settle = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      const pending = job;
      job = undefined;
      if (pending !== undefined && !pending.isStopped()) {
        pending.stop();
      }
      resolve();
    };
    const onAbort = (): void => settle();

    signal.addEventListener('abort', onAbort, { once: true });
    try {
      job = new Cron(at, { allowPast: true }, () => settle());
    } catch (error) {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    }
  });
};

/**
 * A repeating pass, started immediately, that never overlaps itself. A failed
 * pass, due-time query or wait is logged with the configured failure message
 * and the loop keeps running.
 */
export class ScheduledLoop {
  readonly #run: () => Promise<unknown>;
  readonly #nextDueAt: (() => Promise<Date | undefined>) | undefined;
  readonly #intervalMs: number;
  readonly #failureMessage: string;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #waitUntil: WaitUntil;
  readonly #signal: AbortSignal | undefined;
  #running = false;
  #done: Promise<void> | undefined;
  #wakeRequested = false;
  #waitController: AbortController | undefined;

  constructor(options: ScheduledLoopOptions) {
    this.#run = options.run;
    this.#nextDueAt = options.nextDueAt;
    this.#intervalMs = options.intervalMs;
    this.#failureMessage = options.failureMessage;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#waitUntil = options.waitUntil ?? cronerWaitUntil;
    this.#signal = options.signal;
    options.signal?.addEventListener('abort', () => void this.stop(), { once: true });
  }

  /** Run the first pass immediately. Calling start while running does nothing. */
  start(): void {
    if (this.#running || this.#done !== undefined || this.#signal?.aborted === true) return;
    this.#running = true;
    this.#done = this.#loop();
  }

  /** Ask for an immediate pass instead of waiting out the current wait. */
  wake(): void {
    if (!this.#running) return;
    this.#wakeRequested = true;
    this.#waitController?.abort();
  }

  /** Stop the loop, cancel its wait, and wait for any in-flight work to settle. */
  async stop(): Promise<void> {
    this.#running = false;
    this.#waitController?.abort();
    const done = this.#done;
    if (done === undefined) return;
    try {
      await done;
    } finally {
      if (this.#done === done) this.#done = undefined;
    }
  }

  async #loop(): Promise<void> {
    while (this.#running) {
      this.#wakeRequested = false;
      let passed = false;
      try {
        await this.#run();
        passed = true;
      } catch (error) {
        this.#logFailure(error);
      }
      if (!this.#running) break;
      if (this.#wakeRequested) continue;

      let at: Date | undefined;
      if (passed) {
        try {
          at = await this.#nextTarget();
        } catch (error) {
          this.#logFailure(error);
          at = this.#idleTarget();
        }
      } else {
        at = this.#idleTarget();
      }
      if (!this.#running || at === undefined) break;
      if (this.#wakeRequested) continue;

      const wait = new AbortController();
      this.#waitController = wait;
      try {
        await this.#waitUntil(at, wait.signal);
      } catch (error) {
        // A rejected wait is a failed iteration, not the end of the loop: log
        // it like a failed pass and let the next iteration run a pass at once.
        // A rejection caused by stop() is left silent and the loop exits.
        if (this.#running) this.#logFailure(error);
      } finally {
        if (this.#waitController === wait) this.#waitController = undefined;
      }
    }
  }

  #logFailure(error: unknown): void {
    this.#logger.error(this.#failureMessage, { error: String(error) });
  }

  /** The idle wait measured from now: the fallback for failures and missing due times. */
  #idleTarget(): Date {
    return new Date(this.#clock.now().getTime() + this.#intervalMs);
  }

  /** When the next pass is due: fixed after the pass, or the capped due time. */
  async #nextTarget(): Promise<Date | undefined> {
    if (this.#nextDueAt === undefined) {
      return this.#idleTarget();
    }
    const due = await this.#nextDueAt();
    if (!this.#running) return undefined;
    const now = this.#clock.now().getTime();
    const ceiling = now + this.#intervalMs;
    if (due === undefined || due.getTime() <= now) return new Date(ceiling);
    return new Date(Math.min(due.getTime(), ceiling));
  }
}
