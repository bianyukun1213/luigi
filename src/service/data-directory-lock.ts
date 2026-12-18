import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { errorMessage } from '../core/errors.ts';

/**
 * The exclusive hold on a data directory (ADR-0012).
 *
 * The lock is an open SQLite connection holding an exclusive transaction on a
 * tiny lock database in the directory. SQLite's locks belong to the operating
 * system's file handles, so a killed process releases the lock with its
 * handles: there is no stale lock file for an operator to clear. The file
 * itself is left behind and is harmless; a new holder reopens it.
 */

export const DATA_DIRECTORY_LOCK_FILE = 'luigi.lock';

/** Another live process already holds this data directory. */
export class DataDirectoryInUseError extends Error {
  readonly dataDirectory: string;

  constructor(dataDirectory: string) {
    super(`data directory ${dataDirectory} is already in use by another luigi process`);
    this.name = 'DataDirectoryInUseError';
    this.dataDirectory = dataDirectory;
  }
}

export class DataDirectoryLock {
  readonly dataDirectory: string;
  readonly lockFile: string;
  #db: DatabaseSync | undefined;

  private constructor(dataDirectory: string, lockFile: string, db: DatabaseSync) {
    this.dataDirectory = dataDirectory;
    this.lockFile = lockFile;
    this.#db = db;
  }

  /**
   * Take the lock, or fail immediately with "in use". The data directory is
   * created if it does not exist; that is safe before the lock because it
   * creates nothing another holder depends on.
   */
  static acquire(dataDirectory: string): DataDirectoryLock {
    mkdirSync(dataDirectory, { recursive: true });
    const lockFile = join(dataDirectory, DATA_DIRECTORY_LOCK_FILE);
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(lockFile, { timeout: 0 });
    } catch (error) {
      throw new Error(`cannot open data directory lock ${lockFile}: ${errorMessage(error)}`, {
        cause: error,
      });
    }

    try {
      // Keep the lock for the life of the connection rather than releasing it
      // at the end of each transaction; the open exclusive transaction below is
      // what the OS holds until this process exits or `release` runs.
      db.exec('PRAGMA locking_mode = EXCLUSIVE');
      db.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      try {
        db.close();
      } catch {
        // The close failed only because the open/transaction failed; the
        // useful error is the one being raised.
      }
      if (isLockedByAnotherProcess(error)) {
        throw new DataDirectoryInUseError(dataDirectory);
      }
      throw new Error(`cannot lock data directory ${dataDirectory}: ${errorMessage(error)}`, {
        cause: error,
      });
    }

    return new DataDirectoryLock(dataDirectory, lockFile, db);
  }

  /** Release the OS hold. Calling release twice is harmless. */
  release(): void {
    const db = this.#db;
    if (db === undefined) return;
    this.#db = undefined;
    try {
      db.exec('ROLLBACK');
    } catch {
      // A connection that is already closed has released the lock too.
    }
    try {
      db.close();
    } catch {
      // Closing an already-closed connection is harmless on the way out.
    }
  }
}

function isLockedByAnotherProcess(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { errcode?: unknown }).errcode;
  // SQLITE_BUSY (5) or SQLITE_LOCKED (6), including their extended codes.
  if (typeof code === 'number' && ((code & 0xff) === 5 || (code & 0xff) === 6)) {
    return true;
  }
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(error.message);
}
