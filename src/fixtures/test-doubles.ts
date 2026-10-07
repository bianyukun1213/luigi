import type { Clock } from '../core/clock.ts';
import type { Logger } from '../core/logger.ts';
import type {
  DeliveryContext,
  DeliveryOutcome,
  DeliveryRequest,
  DeliveryTransport,
} from '../delivery/transport.ts';

/**
 * Test doubles that are not shipped behaviour: a clock a test moves by hand, a
 * transport that answers from a script, and a logger that keeps what it was told.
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
