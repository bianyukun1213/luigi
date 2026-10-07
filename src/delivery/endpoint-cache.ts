import type { Clock } from '../core/clock.ts';

/**
 * Discovered endpoints, kept per target so a receiver is not re-interrogated for
 * every mention.
 *
 * A receiver advertises one endpoint for its whole site, so the entry is shared
 * by every target on it. Both answers are cached: an endpoint, and the absence of
 * one, because a page that advertises nothing today will not advertise it in the
 * next minute either.
 */

export interface EndpointCacheEntry {
  /** The discovered endpoint, or `undefined` when the target advertised none. */
  readonly endpoint?: string;
  /** When the entry stops being an answer. */
  readonly expiresAt: Date;
}

export interface EndpointCache {
  get(cacheKey: string): EndpointCacheEntry | undefined;
  set(entry: { readonly cacheKey: string; readonly endpoint?: string; readonly ttlMs: number }): void;
  /** Drop what is known about a target, so the next delivery discovers it again. */
  forget(cacheKey: string): void;
}

export interface InMemoryEndpointCacheOptions {
  readonly clock?: Clock;
  /** An upper bound on entries, so a long-running process cannot grow without one. */
  readonly maxEntries?: number;
}

export class InMemoryEndpointCache implements EndpointCache {
  readonly #entries = new Map<string, EndpointCacheEntry>();
  readonly #clock: Clock;
  readonly #maxEntries: number;

  constructor(options: InMemoryEndpointCacheOptions = {}) {
    this.#clock = options.clock ?? { now: () => new Date() };
    this.#maxEntries = options.maxEntries ?? 1_000;
  }

  get(cacheKey: string): EndpointCacheEntry | undefined {
    const entry = this.#entries.get(cacheKey);
    if (entry === undefined) return undefined;
    if (entry.expiresAt.getTime() <= this.#clock.now().getTime()) {
      this.#entries.delete(cacheKey);
      return undefined;
    }
    return entry;
  }

  set(entry: { readonly cacheKey: string; readonly endpoint?: string; readonly ttlMs: number }): void {
    if (entry.ttlMs <= 0) {
      this.#entries.delete(entry.cacheKey);
      return;
    }
    // Insertion order is the eviction order, so the oldest answer goes first.
    this.#entries.delete(entry.cacheKey);
    this.#entries.set(entry.cacheKey, {
      endpoint: entry.endpoint,
      expiresAt: new Date(this.#clock.now().getTime() + entry.ttlMs),
    });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  forget(cacheKey: string): void {
    this.#entries.delete(cacheKey);
  }

  /** The live keys, for a test that needs to see what was remembered. */
  keys(): string[] {
    return [...this.#entries.keys()];
  }
}
