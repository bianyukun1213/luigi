/**
 * In-memory queue behind request-triggered background source page refreshes.
 *
 * At most one refresh for an interaction is pending or running, and
 * concurrent requests for it coalesce. A finished refresh, whatever its
 * outcome, suppresses the next one for the interaction until the TTL has
 * passed. At most two refreshes for different interactions run at once; the
 * rest wait here in queue order. Nothing here is persisted or scheduled, and
 * stopping the service cancels all remaining work.
 */

/** How long after a refresh finishes the next request for the interaction may enqueue. */
export const SOURCE_PAGE_REFRESH_TTL_MS = 10 * 60 * 1_000;

/** How many refreshes for different interactions run at once across the process. */
export const SOURCE_PAGE_REFRESH_CONCURRENCY = 2;

export interface SourcePageRefreshWork {
  readonly interactionId: string;
  readonly opaqueId: string;
}

export interface SourcePageRefreshQueueOptions {
  /**
   * Runs one refresh. The interaction stays single-flight until this settles.
   * The signal aborts when the service stops or the refresh is cancelled.
   */
  readonly run: (work: SourcePageRefreshWork, signal: AbortSignal) => Promise<void>;
  /** The clock's current instant in milliseconds. */
  readonly now: () => number;
  /** The service shutdown signal. Aborting it cancels all pending and running work. */
  readonly signal?: AbortSignal;
}

export class SourcePageRefreshQueue {
  readonly #run: (work: SourcePageRefreshWork, signal: AbortSignal) => Promise<void>;
  readonly #now: () => number;
  /** Interactions with a pending or running refresh. */
  readonly #pending = new Set<string>();
  /** When each interaction's last refresh finished, in milliseconds. */
  readonly #lastFinished = new Map<string, number>();
  readonly #waiting: SourcePageRefreshWork[] = [];
  /** The cancellation signal of each running refresh, by interaction. */
  readonly #running = new Map<string, AbortController>();
  #drainScheduled = false;
  #cancelled = false;

  constructor(options: SourcePageRefreshQueueOptions) {
    this.#run = options.run;
    this.#now = options.now;
    const signal = options.signal;
    if (signal !== undefined) {
      if (signal.aborted) {
        this.#cancelled = true;
      } else {
        signal.addEventListener('abort', () => this.cancel(), { once: true });
      }
    }
  }

  /**
   * Enqueue one interaction unless a refresh for it is already pending or
   * running, or its last refresh finished less than the TTL ago. Returns
   * whether this call enqueued new work. The refresh starts on a microtask,
   * after the triggering request has its response determined.
   */
  enqueue(work: SourcePageRefreshWork): boolean {
    if (this.#cancelled) return false;
    if (this.#pending.has(work.interactionId)) return false;
    const now = this.#now();
    // Prune lazily as requests arrive so the map holds only interactions whose
    // TTL still suppresses a refresh.
    pruneExpiredLastFinished(this.#lastFinished, now);
    const finishedAt = this.#lastFinished.get(work.interactionId);
    if (finishedAt !== undefined && now - finishedAt < SOURCE_PAGE_REFRESH_TTL_MS) {
      return false;
    }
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

  /**
   * Cancel every waiting refresh and abort every running one. A cancelled
   * refresh records no finish time; its late settlement is ignored. After
   * cancellation this queue accepts no more work.
   */
  cancel(): void {
    if (this.#cancelled) return;
    this.#cancelled = true;
    this.#waiting.length = 0;
    this.#pending.clear();
    this.#lastFinished.clear();
    const running = [...this.#running.values()];
    this.#running.clear();
    for (const controller of running) controller.abort();
  }

  #drain(): void {
    if (this.#cancelled) return;
    while (this.#running.size < SOURCE_PAGE_REFRESH_CONCURRENCY && this.#waiting.length > 0) {
      const work = this.#waiting.shift();
      if (work === undefined) return;
      const controller = new AbortController();
      this.#running.set(work.interactionId, controller);
      void Promise.resolve()
        .then(() => this.#run(work, controller.signal))
        .catch(() => undefined)
        .finally(() => {
          // Cancellation already forgot this work. A late settlement writes no
          // finish time, frees no slot and starts nothing new.
          if (this.#cancelled) return;
          this.#running.delete(work.interactionId);
          this.#pending.delete(work.interactionId);
          // Every settled refresh starts the TTL, including unavailable and
          // thrown-error outcomes. Pruning on settle keeps the map bounded to
          // interactions some request could still be suppressed by.
          const finishedAt = this.#now();
          this.#lastFinished.set(work.interactionId, finishedAt);
          pruneExpiredLastFinished(this.#lastFinished, finishedAt);
          // A freed slot starts the next interaction waiting in queue order.
          this.#drain();
        });
    }
  }
}

/**
 * Drop last-finished entries that no longer suppress anything: an interaction
 * whose last refresh finished at least the TTL ago is eligible again. An entry
 * inside the TTL (even one millisecond before the boundary) stays, preserving
 * the exact boundary rule that exactly 10 minutes allows the next refresh.
 */
export function pruneExpiredLastFinished(
  lastFinished: Map<string, number>,
  now: number,
): void {
  for (const [interactionId, finishedAt] of lastFinished) {
    if (now - finishedAt >= SOURCE_PAGE_REFRESH_TTL_MS) {
      lastFinished.delete(interactionId);
    }
  }
}
