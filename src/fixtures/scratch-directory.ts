import { chmodSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * A throwaway directory that one test owns.
 *
 * Windows can refuse a recursive delete with EPERM, EBUSY or ENOTEMPTY while
 * another process (a scanner, a just-closed database handle) still holds a
 * path inside it. The removal retries after yielding to the event loop, since
 * the pending close that releases the handle may itself need a turn; when
 * retrying is not enough it clears read-only attributes and tries again.
 */

const REMOVE_OPTIONS = { recursive: true, force: true } as const;
const REMOVE_ATTEMPTS = 12;

/** Remove a scratch directory, retrying the Windows ways a delete can fail. */
export async function removeScratchDirectory(path: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rmSync(path, REMOVE_OPTIONS);
      return;
    } catch (error) {
      if (!isRetryableRemoveError(error) || attempt >= REMOVE_ATTEMPTS) throw error;
      clearReadOnly(path);
      await delay(50 * attempt);
    }
  }
}

function isRetryableRemoveError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EBUSY' || code === 'EMFILE' || code === 'ENFILE' || code === 'ENOTEMPTY' || code === 'EPERM';
}

function clearReadOnly(path: string): void {
  if (!existsSync(path)) return;
  try {
    chmodSync(path, 0o777);
  } catch {
    // The path may disappear between the check and the call.
  }
  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      clearReadOnly(child);
    } else {
      try {
        chmodSync(child, 0o666);
      } catch {
        // The path may disappear between the check and the call.
      }
    }
  }
}
