/**
 * A record of every value an extension was handed.
 *
 * The extension contract says an extension never sees a URL `luigi` serves
 * (ADR-0002, user story 59). A fixture that writes down everything it receives
 * turns that from an intention into an assertion: after a full walkthrough, no
 * recorded value is in `luigi`'s URL space.
 */

export interface RecordedCall {
  readonly method: string;
  readonly values: readonly (string | null)[];
}

export class RecordingLog {
  readonly #calls: RecordedCall[] = [];

  record(method: string, values: readonly (string | null | undefined)[] = []): void {
    this.#calls.push({ method, values: values.map((value) => value ?? null) });
  }

  get calls(): readonly RecordedCall[] {
    return this.#calls;
  }

  /** Every non-null string the extension was handed, in the order it saw them. */
  strings(): string[] {
    return this.#calls.flatMap((call) =>
      call.values.filter((value): value is string => value !== null),
    );
  }

  methods(): string[] {
    return this.#calls.map((call) => call.method);
  }
}

/**
 * Every string reachable inside a value, to a shallow depth.
 *
 * Used on the injected services: if the core ever handed an extension its own
 * base URL, or a source page URL in some new field, this is what notices. A
 * function's own properties are walked, so a URL parked on the injected `fetch`
 * is caught; class instances are not, because an `AbortSignal` or a logger's
 * internals are its own business rather than a value handed over.
 */
export function collectStrings(value: unknown, depth = 2): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  const isObject = typeof value === 'object' && value !== null;
  const isFunction = typeof value === 'function';
  if ((!isObject && !isFunction) || depth < 0) {
    return [];
  }
  if (value instanceof Date) {
    return [value.toISOString()];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => collectStrings(entry, depth - 1));
  }
  if (isObject) {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return [];
    }
  }

  return Object.values(value as Record<string, unknown>).flatMap((entry) =>
    collectStrings(entry, depth - 1),
  );
}
