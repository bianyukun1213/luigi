import { Cron } from 'croner';

import type { Clock } from '../core/clock.ts';
import { systemClock } from '../core/clock.ts';
import { errorMessage } from '../core/errors.ts';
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

/**
 * What one pass is asked to do. A bare wake asks for an ordinary pass; a
 * forced wake asks the pass to set aside its own waiting and retry gates. The
 * callbacks that do not care about force keep accepting no argument.
 */
export interface ScheduledLoopPassContext {
  readonly force: boolean;
}

/** Options for one wake request. A bare wake is an ordinary pass. */
export interface ScheduledLoopWakeOptions {
  readonly force?: boolean;
}

/**
 * The loop's observable runtime state, read at one instant. Times come from
 * the injected clock. `nextCheckAt` is the exact target handed to the current
 * wait, and is absent while a pass is running or a wake is pending.
 */
export interface ScheduledLoopStatus {
  /** Whether a pass is executing right now. */
  readonly running: boolean;
  /** Whether another pass has been requested after the current one. */
  readonly pendingWake: boolean;
  /** Whether any request contributing to the pending wake asked for force. */
  readonly pendingForce: boolean;
  readonly nextCheckAt: Date | undefined;
  readonly lastStartedAt: Date | undefined;
  /** When the most recent pass finished, successfully or not. */
  readonly lastFinishedAt: Date | undefined;
  /** The resolved value of the most recent successful pass. */
  readonly lastOutcome: unknown;
  /** The failure of the most recent pass; cleared by the next success. */
  readonly lastError: string | undefined;
}

export interface ScheduledLoopOptions {
  /** One pass. Its resolved value becomes the last outcome when it succeeds. */
  readonly run: (context: ScheduledLoopPassContext) => Promise<unknown>;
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
  readonly #run: (context: ScheduledLoopPassContext) => Promise<unknown>;
  readonly #nextDueAt: (() => Promise<Date | undefined>) | undefined;
  readonly #intervalMs: number;
  readonly #failureMessage: string;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #waitUntil: WaitUntil;
  readonly #signal: AbortSignal | undefined;
  #active = false;
  #running = false;
  #done: Promise<void> | undefined;
  /** One coalesced wake requested while a pass is in flight; force is sticky. */
  #pendingWake: { readonly force: boolean } | undefined;
  #nextCheckAt: Date | undefined;
  #lastStartedAt: Date | undefined;
  #lastFinishedAt: Date | undefined;
  #lastOutcome: unknown;
  #lastError: string | undefined;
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
    if (this.#active || this.#done !== undefined || this.#signal?.aborted === true) return;
    this.#active = true;
    this.#done = this.#loop();
  }

  /**
   * Ask for an immediate pass instead of waiting out the current wait, or for
   * one follow-up pass after the pass already in flight. Repeated requests
   * coalesce; a forced request makes the pending pass forced.
   */
  wake(options: ScheduledLoopWakeOptions = {}): void {
    if (!this.#active) return;
    const force = options.force === true || this.#pendingWake?.force === true;
    this.#pendingWake = { force };
    this.#nextCheckAt = undefined;
    this.#waitController?.abort();
  }

  /** A snapshot of the loop's runtime state. */
  status(): ScheduledLoopStatus {
    return {
      running: this.#running,
      pendingWake: this.#pendingWake !== undefined,
      pendingForce: this.#pendingWake?.force ?? false,
      nextCheckAt: this.#nextCheckAt,
      lastStartedAt: this.#lastStartedAt,
      lastFinishedAt: this.#lastFinishedAt,
      lastOutcome: this.#lastOutcome,
      lastError: this.#lastError,
    };
  }

  /** Stop the loop, cancel its wait, and wait for any in-flight work to settle. */
  async stop(): Promise<void> {
    this.#active = false;
    this.#pendingWake = undefined;
    this.#nextCheckAt = undefined;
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
    let force = false;
    while (this.#active) {
      const passForce = force;
      force = false;
      this.#nextCheckAt = undefined;
      this.#running = true;
      this.#lastStartedAt = this.#clock.now();
      let passed = false;
      let outcome: unknown;
      try {
        outcome = await this.#run({ force: passForce });
        passed = true;
      } catch (error) {
        this.#logFailure(error);
        this.#lastError = errorMessage(error);
      } finally {
        this.#lastFinishedAt = this.#clock.now();
        this.#running = false;
      }
      if (passed) {
        this.#lastOutcome = outcome;
        this.#lastError = undefined;
      }
      if (!this.#active) break;
      const pendingAfterPass = this.#takePendingWake();
      if (pendingAfterPass !== undefined) {
        force = pendingAfterPass;
        continue;
      }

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
      if (!this.#active || at === undefined) break;
      const pendingBeforeWait = this.#takePendingWake();
      if (pendingBeforeWait !== undefined) {
        force = pendingBeforeWait;
        continue;
      }

      const wait = new AbortController();
      this.#waitController = wait;
      this.#nextCheckAt = at;
      try {
        await this.#waitUntil(at, wait.signal);
      } catch (error) {
        // A rejected wait is a failed iteration, not the end of the loop: log
        // it like a failed pass and let the next iteration run a pass at once.
        // A rejection caused by stop() is left silent and the loop exits.
        if (this.#active) this.#logFailure(error);
      } finally {
        if (this.#waitController === wait) this.#waitController = undefined;
        this.#nextCheckAt = undefined;
      }
      if (!this.#active) break;
      const pendingAfterWait = this.#takePendingWake();
      if (pendingAfterWait !== undefined) force = pendingAfterWait;
    }
  }

  /**
   * Consume a pending wake for the next pass. Returns the pass's force flag
   * when a pass was requested, or undefined when the loop should keep waiting.
   * Wake promotion lives here so coalescing and sticky force have one owner.
   */
  #takePendingWake(): boolean | undefined {
    const pending = this.#pendingWake;
    if (pending === undefined) return undefined;
    this.#pendingWake = undefined;
    return pending.force;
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
    if (!this.#active) return undefined;
    const now = this.#clock.now().getTime();
    const ceiling = now + this.#intervalMs;
    if (due === undefined || due.getTime() <= now) return new Date(ceiling);
    return new Date(Math.min(due.getTime(), ceiling));
  }
}
