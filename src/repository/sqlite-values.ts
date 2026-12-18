/**
 * The boundary between SQLite's four value types and the records the interface
 * promises.
 *
 * Reads decode defensively: the writer is this file's counterpart, so a value of
 * the wrong type means the database was written by something else or by an older
 * build, and silently coercing it (`Number(undefined)` is `NaN`) would turn that
 * into a corrupted record somewhere further up. Writes encode explicitly,
 * because SQLite binds a fixed set of types and `undefined` is not one of them:
 * an absent optional has to be named as `null`.
 */

export type Row = Record<string, unknown>;

function value(row: Row, column: string): unknown {
  if (!(column in row)) {
    throw new Error(`no column ${column} in the row (${Object.keys(row).join(', ')})`);
  }
  return row[column];
}

function describe(input: unknown): string {
  return input === null ? 'null' : typeof input;
}

export function textAt(row: Row, column: string): string {
  const held = value(row, column);
  if (typeof held !== 'string') {
    throw new Error(`column ${column} holds ${describe(held)}, not text`);
  }
  return held;
}

export function optionalTextAt(row: Row, column: string): string | undefined {
  const held = value(row, column);
  if (held === null || held === undefined) {
    return undefined;
  }
  if (typeof held !== 'string') {
    throw new Error(`column ${column} holds ${describe(held)}, not text`);
  }
  return held;
}

export function optionalBytesAt(row: Row, column: string): Uint8Array | undefined {
  const held = value(row, column);
  if (held === null || held === undefined) return undefined;
  if (held instanceof Uint8Array) return held;
  throw new Error(`column ${column} holds ${describe(held)}, not a blob`);
}

export function integerAt(row: Row, column: string): number {
  const held = integerOrUndefined(value(row, column), column);
  if (held === undefined) {
    throw new Error(`column ${column} is null, and this record requires it`);
  }
  return held;
}

export function optionalIntegerAt(row: Row, column: string): number | undefined {
  return integerOrUndefined(value(row, column), column);
}

/** A column holding SQLite's 0 or 1 as a JavaScript boolean. */
export function booleanAt(row: Row, column: string): boolean {
  const held = value(row, column);
  if (held === 0 || held === 1) {
    return held === 1;
  }
  throw new Error(`column ${column} holds ${describe(held)}, not a 0/1 boolean`);
}

function integerOrUndefined(held: unknown, column: string): number | undefined {
  if (held === null || held === undefined) {
    return undefined;
  }
  // SQLite hands back a bigint when a value does not fit a double; nothing this
  // schema stores does, so a bigint here means someone wrote one by hand.
  if (typeof held === 'number' && Number.isSafeInteger(held)) {
    return held;
  }
  throw new Error(`column ${column} holds ${describe(held)}, not a safe integer`);
}

export function instantAt(row: Row, column: string): Date {
  return new Date(integerAt(row, column));
}

export function optionalInstantAt(row: Row, column: string): Date | undefined {
  const millis = optionalIntegerAt(row, column);
  return millis === undefined ? undefined : new Date(millis);
}

export function jsonAt<T>(row: Row, column: string): T {
  const held = textAt(row, column);
  return JSON.parse(held) as T;
}

/** A column holding one of a closed vocabulary, checked against it on the way out. */
export function oneOfAt<T extends string>(row: Row, column: string, vocabulary: readonly T[]): T {
  const held = textAt(row, column);
  if (!(vocabulary as readonly string[]).includes(held)) {
    throw new Error(
      `column ${column} holds ${JSON.stringify(held)}, which is not one of: ${vocabulary.join(', ')}`,
    );
  }
  return held as T;
}

// -- encoding ---------------------------------------------------------------
//
// What a value becomes when it is supplied to SQLite, named `bind*` so it does
// not read like its decode counterpart above.

export function toEpoch(instant: Date): number {
  const millis = instant.getTime();
  if (!Number.isFinite(millis)) {
    throw new Error(`not a usable instant: ${String(instant)}`);
  }
  return millis;
}

export function bindText(held: string | undefined): string | null {
  return held ?? null;
}

export function bindInstant(held: Date | undefined): number | null {
  return held === undefined ? null : toEpoch(held);
}

export function bindInteger(held: number | undefined): number | null {
  return held ?? null;
}

export function bindBoolean(held: boolean): number {
  return held ? 1 : 0;
}

export function bindJson(held: unknown): string {
  return JSON.stringify(held);
}

export function bindBytes(held: Uint8Array | undefined): Uint8Array | null {
  return held === undefined ? null : Buffer.from(held);
}
