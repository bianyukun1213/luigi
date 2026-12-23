import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

import {
  DATA_DIRECTORY_LOCK_FILE,
  DataDirectoryInUseError,
  DataDirectoryLock,
} from '../../src/service/data-directory-lock.ts';

/**
 * The exclusive hold is process-level behaviour: an in-process second acquire
 * says something about SQLite, and a killed child says what the operator gets.
 */

function scratch(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-lock-'));
  t.after(() => removeScratchDirectory(directory));
  return directory;
}

test('a data directory has one holder at a time, and release allows the next', (t) => {
  const dataDirectory = join(scratch(t), 'data');
  const first = DataDirectoryLock.acquire(dataDirectory);
  try {
    assert.ok(first.lockFile.endsWith(DATA_DIRECTORY_LOCK_FILE));
    assert.throws(
      () => DataDirectoryLock.acquire(dataDirectory),
      (error: unknown) =>
        error instanceof DataDirectoryInUseError && /in use/i.test(error.message),
    );
  } finally {
    first.release();
  }

  const second = DataDirectoryLock.acquire(dataDirectory);
  second.release();
  // Releasing twice is harmless, as shutdown paths need.
  second.release();
});

test('killing the holder releases the lock with its process', async (t) => {
  const dataDirectory = join(scratch(t), 'data');
  const directory = scratch(t);
  const script = join(directory, 'hold.mjs');
  const moduleUrl = pathToFileURL(
    join(import.meta.dirname, '..', '..', 'src', 'service', 'data-directory-lock.ts'),
  ).href;
  writeFileSync(
    script,
    [
      `import { DataDirectoryLock } from ${JSON.stringify(moduleUrl)};`,
      'const lock = DataDirectoryLock.acquire(process.argv[2]);',
      "process.stdout.write('locked\\n');",
      'setInterval(() => {}, 1000);',
      'void lock;',
    ].join('\n'),
    'utf8',
  );

  const child = spawn(process.execPath, [script, dataDirectory], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });

  await once(child.stdout, 'data');
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.throws(
    () => DataDirectoryLock.acquire(dataDirectory),
    (error: unknown) => error instanceof DataDirectoryInUseError,
  );

  child.kill('SIGKILL');
  await once(child, 'exit');

  const next = DataDirectoryLock.acquire(dataDirectory);
  next.release();
});
