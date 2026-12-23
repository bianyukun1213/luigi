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

function assertLockHeldByAnotherProcess(dataDirectory: string): void {
  let unexpected: DataDirectoryLock | undefined;
  let failure: unknown;
  try {
    unexpected = DataDirectoryLock.acquire(dataDirectory);
  } catch (error) {
    failure = error;
  }
  // Release an unexpected acquisition so a failed assertion cannot block the
  // scratch-directory cleanup on Windows.
  if (unexpected !== undefined) unexpected.release();
  assert.ok(
    failure instanceof DataDirectoryInUseError && /in use/i.test(failure.message),
    `expected DataDirectoryInUseError mentioning "in use", got ${failure instanceof Error ? failure.message : String(failure)}`,
  );
}

test('a data directory has one holder at a time, and release allows the next', (t) => {
  const dataDirectory = join(scratch(t), 'data');
  const first = DataDirectoryLock.acquire(dataDirectory);
  try {
    assert.ok(first.lockFile.endsWith(DATA_DIRECTORY_LOCK_FILE));
    assertLockHeldByAnotherProcess(dataDirectory);
  } finally {
    first.release();
  }

  const second = DataDirectoryLock.acquire(dataDirectory);
  second.release();
  // Releasing twice is harmless, as shutdown paths need.
  second.release();
});

test('killing the holder releases the lock with its process', async (t) => {
  const dataDirectoryParent = mkdtempSync(join(tmpdir(), 'luigi-lock-'));
  const dataDirectory = join(dataDirectoryParent, 'data');
  const directory = mkdtempSync(join(tmpdir(), 'luigi-lock-'));
  let stopHolder = async (): Promise<void> => {};
  // Stop the child before removing scratch directories; t.after hooks run FIFO.
  t.after(async () => {
    await stopHolder();
    await removeScratchDirectory(dataDirectoryParent);
    await removeScratchDirectory(directory);
  });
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
      // The interval callback retains the lock connection across garbage collection.
      'setInterval(() => { void lock; }, 1000);',
    ].join('\n'),
    'utf8',
  );

  const child = spawn(process.execPath, [script, dataDirectory], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  stopHolder = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  };

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => (stdout += chunk));
  child.stderr.on('data', (chunk: string) => (stderr += chunk));
  const deadline = Date.now() + 8_000;
  while (!stdout.includes('locked\n')) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`lock holder exited before reporting readiness: ${stderr}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`lock holder did not report readiness: ${stderr || stdout}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  await new Promise((resolve) => setTimeout(resolve, 50));

  assertLockHeldByAnotherProcess(dataDirectory);

  child.kill('SIGKILL');
  await exited;

  const next = DataDirectoryLock.acquire(dataDirectory);
  next.release();
});
