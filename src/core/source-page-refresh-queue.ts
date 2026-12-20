/**
 * In-memory queue behind request-triggered background source page refreshes.
 *
 * Ticket 25 owns the trigger and per-interaction single-flight: at most one
 * refresh for an interaction is pending or running, and concurrent requests for
 * it coalesce. Different interactions may run concurrently. The follow-up
 * ticket layers the 10-minute TTL, the global concurrency cap and shutdown
 * cancellation onto this queue; nothing here is persisted or scheduled.
 */

export interface SourcePageRefreshWork {
  readonly interactionId: string;
  readonly opaqueId: string;
}

export interface SourcePageRefreshQueueOptions {
  /** Runs one refresh. The interaction stays single-flight until this settles. */
  readonly run: (work: SourcePageRefreshWork) => Promise<void>;
}

export class SourcePageRefreshQueue {
  readonly #run: (work: SourcePageRefreshWork) => Promise<void>;
  /** Interactions with a pending or running refresh. */
  readonly #pending = new Set<string>();
  readonly #waiting: SourcePageRefreshWork[] = [];
  #drainScheduled = false;

  constructor(options: SourcePageRefreshQueueOptions) {
    this.#run = options.run;
  }

  /**
   * Enqueue one interaction unless a refresh for it is already pending or
   * running. Returns whether this call enqueued new work. The refresh starts on
   * a microtask, after the triggering request has its response determined.
   */
  enqueue(work: SourcePageRefreshWork): boolean {
    if (this.#pending.has(work.interactionId)) return false;
    this.#pending.add(work.interactionId);
    this.#waiting.push(work);
    if (!this.#drainScheduled) {
      this.#drainScheduled = true;
      queueMicrotask(() => {
        this.#drainScheduled = false;
        this.#drain();
      });
    }
    return true;
  }

  #drain(): void {
    for (const work of this.#waiting.splice(0)) {
      void Promise.resolve()
        .then(() => this.#run(work))
        .catch(() => undefined)
        .finally(() => {
          this.#pending.delete(work.interactionId);
        });
    }
  }
}
