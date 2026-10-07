/**
 * The two ways a repository write can fail on the contract itself.
 *
 * Both implementations raise these, so a call site that handles a clash does not
 * have to know which storage it is talking to — and a test that passes against
 * the in-memory fake is not passing because the fake was more forgiving
 * (ADR-0004).
 */

/**
 * A write collided with a uniqueness constraint the interface declares.
 *
 * These are contract violations: the pipeline looks up
 * `(silo account, silo item id)` and `(source page, target url)` before it
 * writes, so reaching one of these means two writers disagreed about a key.
 * Silently accepting the second row is how a duplicate Webmention starts.
 */
export class UniqueViolationError extends Error {
  /** The uniqueness that was violated, e.g. `target`. */
  readonly constraint: string;
  /** The values that were already taken. */
  readonly detail: string;

  constructor(constraint: string, detail: string) {
    super(`${constraint} already recorded: ${detail}`);
    this.name = 'UniqueViolationError';
    this.constraint = constraint;
    this.detail = detail;
  }
}

/** An update named a record that is not there. A bug in the caller, not a clash. */
export class NoSuchRecordError extends Error {
  readonly what: string;
  readonly id: string;

  constructor(what: string, id: string) {
    super(`no such ${what}: ${id}`);
    this.name = 'NoSuchRecordError';
    this.what = what;
    this.id = id;
  }
}
