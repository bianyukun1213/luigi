import assert from 'node:assert/strict';

import type { AvatarUploader, AvatarUploadInput } from '../../../src/core/avatar-storage.ts';
import type { Clock } from '../../../src/core/clock.ts';
import type { Logger } from '../../../src/core/logger.ts';
import type {
  DeliveryContext,
  DeliveryOutcome,
  DeliveryRequest,
  DeliveryTransport,
} from '../../../src/delivery/transport.ts';
import type { WaitUntil } from '../../../src/scheduling/scheduled-loop.ts';

/**
 * Test doubles that are not shipped behaviour: a clock a test moves by hand, a
 * wait a test ends by hand, a transport that answers from a script, and a logger
 * that keeps what it was told.
 */

export class FakeClock implements Clock {
  #now: Date;

  constructor(start: Date | string = '2026-01-01T00:00:00.000Z') {
    this.#now = new Date(start);
  }

  now(): Date {
    return new Date(this.#now);
  }

  advance(ms: number): void {
    this.#now = new Date(this.#now.getTime() + ms);
  }

  set(instant: Date | string): void {
    this.#now = new Date(instant);
  }
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

/** A promise the test resolves when it chooses. */
export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** One call to a `WaitUntil`: its target, the loop's signal, and how to end it. */
export interface WaitCall {
  readonly at: Date;
  readonly signal: AbortSignal;
  readonly resolve: () => void;
}

/** A wait the test drives by hand, resolving early on abort like the real contract. */
export class ControllableWait {
  readonly calls: WaitCall[] = [];
  readonly waitUntil: WaitUntil = (at, signal) =>
    new Promise<void>((resolve) => {
      this.calls.push({ at, signal, resolve });
      signal.addEventListener('abort', () => resolve(), { once: true });
    });

  /** Let the date of the latest wait arrive. */
  async fire(clock: FakeClock, index = this.calls.length - 1): Promise<void> {
    const call = this.calls[index];
    assert.ok(call !== undefined, `there is a wait at index ${index}`);
    clock.set(call.at);
    call.resolve();
    await settle();
  }
}

/** Record every wait call; the test ends a wait by resolving its `WaitCall`. */
export function recordingWait(): { calls: WaitCall[]; waitUntil: WaitUntil } {
  const calls: WaitCall[] = [];
  const waitUntil: WaitUntil = (at, signal) =>
    new Promise<void>((resolve) => {
      calls.push({ at, signal, resolve });
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
  return { calls, waitUntil };
}

/** Let a loop's promise chain reach its next suspension point. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export type OutcomeScript = (request: DeliveryRequest, attempt: number) => DeliveryOutcome;

export function sentOutcome(statusCode = 200): DeliveryOutcome {
  return { kind: 'sent', endpoint: 'https://own.example/webmention', statusCode };
}

export function skippedOutcome(
  reason: 'no-endpoint' | 'malformed-url' | 'delivery-disabled' = 'no-endpoint',
): DeliveryOutcome {
  return { kind: 'skipped', reason };
}

export function failedOutcome(statusCode = 404): DeliveryOutcome {
  return {
    kind: 'failed',
    reason: 'client-error',
    error: `destination answered ${statusCode}`,
    statusCode,
  };
}

export function erroredOutcome(
  reason: 'server-error' | 'timeout' | 'rate-limited' = 'server-error',
  retryAfterMs?: number,
): DeliveryOutcome {
  return {
    kind: 'error',
    reason,
    error: `destination ${reason}`,
    statusCode: reason === 'rate-limited' ? 429 : 500,
    retryAfterMs,
  };
}

/** A transport that performs no I/O and records every request it was given. */
export class ScriptedTransport implements DeliveryTransport {
  readonly requests: DeliveryRequest[] = [];
  readonly #script: OutcomeScript;

  constructor(script: OutcomeScript = () => sentOutcome()) {
    this.#script = script;
  }

  async deliver(request: DeliveryRequest, _ctx: DeliveryContext): Promise<DeliveryOutcome> {
    this.requests.push({ ...request });
    return this.#script(request, this.requests.length);
  }
}

export interface LogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  readonly data: unknown;
}

/** The single log entry with `message`, failing when there are zero or several. */
export function one(entries: readonly LogEntry[], message: string): LogEntry {
  const found = entries.filter((entry) => entry.message === message);
  assert.equal(found.length, 1, `expected one "${message}" log, got ${found.length}`);
  return found[0] as LogEntry;
}

/** Every log entry with the exact message, in emission order. */
export function entriesFor(entries: readonly LogEntry[], message: string): LogEntry[] {
  return entries.filter((entry) => entry.message === message);
}

/** The structured fields of a log entry, failing when it carries none. */
export function fields(entry: LogEntry): Record<string, unknown> {
  assert.ok(
    typeof entry.data === 'object' && entry.data !== null && !Array.isArray(entry.data),
    `log "${entry.message}" carries structured fields`,
  );
  return entry.data as Record<string, unknown>;
}

export class CollectingLogger implements Logger {
  readonly entries: LogEntry[] = [];

  debug(message: string, data?: unknown): void {
    this.entries.push({ level: 'debug', message, data });
  }

  info(message: string, data?: unknown): void {
    this.entries.push({ level: 'info', message, data });
  }

  warn(message: string, data?: unknown): void {
    this.entries.push({ level: 'warn', message, data });
  }

  error(message: string, data?: unknown): void {
    this.entries.push({ level: 'error', message, data });
  }

  messages(): string[] {
    return this.entries.map((entry) => entry.message);
  }
}

/** A `fetch` that answers 200 with an empty body and records nothing. */
export function stubFetch(): typeof globalThis.fetch {
  return async () => new Response('', { status: 200 });
}

/** Avatar storage that records uploads and predicts their public URLs. */
export class FakeUploader implements AvatarUploader {
  readonly uploads: AvatarUploadInput[] = [];

  publicUrl(key: string): string {
    return `https://avatars.example/avatars/${key}`;
  }

  async upload(input: AvatarUploadInput): Promise<{ url: string }> {
    this.uploads.push({ ...input, bytes: Uint8Array.from(input.bytes) });
    return { url: this.publicUrl(input.key) };
  }
}
