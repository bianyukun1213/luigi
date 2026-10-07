import type { DatabaseSync } from 'node:sqlite';

/**
 * One write, atomically.
 *
 * `BEGIN IMMEDIATE` takes the write lock up front, so a read transaction never
 * has to be upgraded halfway through — the shape that fails under contention.
 * A failed rollback is swallowed: the error worth reporting is the one that
 * caused it, not the cleanup's.
 */
export function inTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Nothing to roll back, or the rollback failed for its own reason.
    }
    throw error;
  }
}
