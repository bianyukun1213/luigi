/**
 * The single lane every write goes down (ADR-0004).
 *
 * SQLite allows one writer at a time. Inside this process every write is queued
 * here and runs one at a time in the order it was submitted, so two repository
 * methods can never find themselves mid-transaction together. The only other
 * writer that can appear is a second process — an operator's shell, a backup
 * tool — and the connection's busy timeout, set once when the database is
 * opened, waits that one out. Busy handling therefore lives in exactly those two
 * places.
 *
 * A failed write settles its own promise and leaves the lane open: the next
 * queued write runs, unaffected by the previous one's error.
 */
export class WriteChannel {
  #tail: Promise<void> = Promise.resolve();
  #closed = false;

  /**
   * Queue one write. The returned promise settles with the operation's own
   * result or error; the lane itself never carries an error forward.
   */
  run<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new Error('the write channel is closed'));
    }
    const settled = this.#tail.then(() => operation());
    this.#tail = settled.then(ignore, ignore);
    return settled;
  }

  /** Resolves when every write submitted so far has settled. Writes submitted after the call are its own. */
  async drain(): Promise<void> {
    await this.#tail;
  }

  /**
   * Refuse new writes, letting queued ones finish. Callers still await `drain()`
   * before releasing what the writes go to.
   */
  close(): void {
    this.#closed = true;
  }
}

function ignore(): void {
  // A lane carries ordering, not errors.
}
