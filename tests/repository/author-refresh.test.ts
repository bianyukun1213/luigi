import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { countingIds } from '../support/harness/harness.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { NoSuchRecordError } from '../../src/repository/errors.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * Ticket 05's refresh bookkeeping on the author record at the repository seam:
 * the last attempt, last success, next due time, consecutive failures and last
 * error, and the permanent-unavailable mark. Both repositories agree, and
 * SQLite keeps the state across a close and reopen.
 */

interface Backend {
  readonly name: string;
  readonly repo: Repository;
  readonly clock: FakeClock;
}

function backends(t: TestContext): Backend[] {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-author-refresh-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const sqliteClock = new FakeClock('2026-01-01T00:00:00.000Z');
  const memoryClock = new FakeClock('2026-01-01T00:00:00.000Z');
  const sqlite = new SqliteRepository({
    dataDirectory: join(directory, 'data'),
    clock: sqliteClock,
    newId: countingIds('rec'),
  });
  opened.push(sqlite);
  return [
    { name: 'sqlite', repo: sqlite, clock: sqliteClock },
    {
      name: 'memory',
      repo: new InMemoryRepository({ clock: memoryClock, newId: countingIds('rec') }),
      clock: memoryClock,
    },
  ];
}

const NATIVE = 'instance.example:2';

function authorFields(overrides: Record<string, unknown> = {}) {
  return {
    extensionId: 'social',
    authorNativeId: NATIVE,
    authorIdentity: `social:${NATIVE}`,
    displayName: 'Bob B.',
    handle: '@bob@instance.example',
    profileUrl: 'https://instance.example/@bob',
    ...overrides,
  };
}

test('refresh bookkeeping round-trips and changes only its own fields in both repositories', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock } = backend;
    const firstDue = new Date('2026-01-02T00:00:00.000Z');
    const created = await repo.createAuthor(
      authorFields({ refresh: { nextDueAt: firstDue } }),
    );
    assert.deepEqual(created.refresh, {
      nextDueAt: firstDue,
      consecutiveFailures: 0,
    }, backend.name);

    // A plain author with no supplied refresh state starts unscheduled with a
    // zero failure count.
    const plain = await repo.createAuthor(
      authorFields({ authorNativeId: 'instance.example:3', authorIdentity: 'social:instance.example:3' }),
    );
    assert.deepEqual(plain.refresh, { consecutiveFailures: 0 }, backend.name);
    assert.equal(plain.refresh.nextDueAt, undefined, backend.name);

    // A successful refresh: last attempt and success, jittered next due, the
    // backoff reset and the unavailable mark cleared.
    const attemptedAt = new Date('2026-01-03T00:00:00.000Z');
    const successAt = new Date('2026-01-03T00:00:05.000Z');
    const nextDue = new Date('2026-01-04T01:00:00.000Z');
    clock.set('2026-01-03T00:00:05.000Z');
    const beforeUpdate = await repo.getAuthor(created.id);
    assert.ok(beforeUpdate !== undefined);
    const succeeded = await repo.setAuthorRefreshState(created.id, {
      lastAttemptAt: attemptedAt,
      lastSuccessAt: successAt,
      nextDueAt: nextDue,
      consecutiveFailures: 0,
      unavailableAt: new Date('2026-01-02T12:00:00.000Z'),
      lastError: 'stale error',
    });
    assert.deepEqual(succeeded.refresh, {
      lastAttemptAt: attemptedAt,
      lastSuccessAt: successAt,
      nextDueAt: nextDue,
      consecutiveFailures: 0,
      lastError: 'stale error',
      unavailableAt: new Date('2026-01-02T12:00:00.000Z'),
    }, `${backend.name}: the state is stored verbatim`);
    assert.equal(succeeded.displayName, 'Bob B.', backend.name);
    assert.equal(succeeded.handle, '@bob@instance.example', backend.name);
    assert.equal(succeeded.profileUrl, 'https://instance.example/@bob', backend.name);
    assert.equal(
      succeeded.updatedAt.getTime(),
      beforeUpdate.updatedAt.getTime(),
      `${backend.name}: refresh bookkeeping does not move the profile timestamp`,
    );
    assert.deepEqual(await repo.getAuthor(created.id), succeeded, backend.name);

    // A temporary failure keeps the last success and increments the counter.
    clock.set('2026-01-03T00:10:00.000Z');
    const failed = await repo.setAuthorRefreshState(created.id, {
      lastAttemptAt: new Date('2026-01-03T00:10:00.000Z'),
      lastSuccessAt: successAt,
      nextDueAt: new Date('2026-01-03T00:11:00.000Z'),
      consecutiveFailures: 3,
      lastError: 'the silo answered 503',
    });
    assert.deepEqual(failed.refresh, {
      lastAttemptAt: new Date('2026-01-03T00:10:00.000Z'),
      lastSuccessAt: successAt,
      nextDueAt: new Date('2026-01-03T00:11:00.000Z'),
      consecutiveFailures: 3,
      lastError: 'the silo answered 503',
    }, `${backend.name}: absent optional values clear previous ones`);

    // Clearing absent fields is complete: an explicit undefined removes the
    // old unavailable mark and last error.
    const unavailable = await repo.setAuthorRefreshState(created.id, {
      lastAttemptAt: new Date('2026-01-03T00:20:00.000Z'),
      lastSuccessAt: successAt,
      consecutiveFailures: 0,
      unavailableAt: new Date('2026-01-03T00:20:00.000Z'),
    });
    assert.deepEqual(unavailable.refresh, {
      lastAttemptAt: new Date('2026-01-03T00:20:00.000Z'),
      lastSuccessAt: successAt,
      consecutiveFailures: 0,
      unavailableAt: new Date('2026-01-03T00:20:00.000Z'),
    }, `${backend.name}: next due and last error are cleared`);

    // clearAuthorUnavailable is a no-op on an author that is not marked.
    const plainBefore = await repo.getAuthor(plain.id);
    assert.ok(plainBefore !== undefined);
    const plainCleared = await repo.clearAuthorUnavailable(
      plain.id,
      new Date('2026-01-05T00:00:00.000Z'),
    );
    assert.deepEqual(plainCleared, plainBefore, `${backend.name}: an unmarked author is unchanged`);

    // On a marked author it clears the mark, resets the failure state and
    // resumes the schedule; the last attempt/success stay as history.
    clock.set('2026-01-04T00:00:00.000Z');
    const resumedDue = new Date('2026-01-05T00:00:00.000Z');
    await repo.setAuthorRefreshState(plain.id, {
      lastAttemptAt: new Date('2026-01-04T00:00:00.000Z'),
      consecutiveFailures: 2,
      lastError: 'account disabled',
      unavailableAt: new Date('2026-01-04T00:00:00.000Z'),
    });
    const cleared = await repo.clearAuthorUnavailable(plain.id, resumedDue);
    assert.deepEqual(cleared.refresh, {
      lastAttemptAt: new Date('2026-01-04T00:00:00.000Z'),
      nextDueAt: resumedDue,
      consecutiveFailures: 0,
    }, backend.name);

    // And on an author with both a mark and stale failure state.
    await repo.setAuthorRefreshState(created.id, {
      lastAttemptAt: new Date('2026-01-04T00:00:00.000Z'),
      lastSuccessAt: successAt,
      consecutiveFailures: 4,
      lastError: 'temporary outage',
      unavailableAt: new Date('2026-01-04T00:00:00.000Z'),
    });
    const recovered = await repo.clearAuthorUnavailable(created.id, resumedDue);
    assert.deepEqual(recovered.refresh, {
      lastAttemptAt: new Date('2026-01-04T00:00:00.000Z'),
      lastSuccessAt: successAt,
      nextDueAt: resumedDue,
      consecutiveFailures: 0,
    }, `${backend.name}: clearing the mark clears the failure state and schedules the next refresh`);

    await assert.rejects(
      () => repo.setAuthorRefreshState('no-such-author', { consecutiveFailures: 0 }),
      (error: unknown) => error instanceof NoSuchRecordError && error.what === 'author',
      backend.name,
    );
    await assert.rejects(
      () => repo.clearAuthorUnavailable('no-such-author', resumedDue),
      (error: unknown) => error instanceof NoSuchRecordError && error.what === 'author',
      backend.name,
    );
  }
});

test('refresh bookkeeping survives closing and reopening a real SQLite database', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-author-refresh-reopen-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const open = (): SqliteRepository => {
    const repo = new SqliteRepository({
      dataDirectory: directory,
      clock: new FakeClock('2026-01-01T00:00:00.000Z'),
      newId: countingIds('rec'),
    });
    opened.push(repo);
    return repo;
  };

  const first = open();
  const author = await first.createAuthor(
    authorFields({ refresh: { nextDueAt: new Date('2026-01-02T00:00:00.000Z') } }),
  );
  const state = {
    lastAttemptAt: new Date('2026-01-02T00:00:01.000Z'),
    lastSuccessAt: new Date('2026-01-02T00:00:02.000Z'),
    nextDueAt: new Date('2026-01-03T05:00:00.000Z'),
    consecutiveFailures: 0,
    unavailableAt: new Date('2026-01-02T00:00:03.000Z'),
    lastError: 'last failure',
  };
  await first.setAuthorRefreshState(author.id, state);
  const persisted = await first.getAuthor(author.id);
  assert.ok(persisted !== undefined);
  await first.close();

  const second = open();
  assert.deepEqual(await second.getAuthor(author.id), persisted);
  assert.deepEqual((await second.getAuthor(author.id))?.refresh, state);
  assert.deepEqual(await second.listAuthors(), [persisted]);
  await second.setAuthorRefreshState(author.id, { consecutiveFailures: 0 });
  const final = await second.getAuthor(author.id);
  assert.ok(final !== undefined);
  await second.close();

  const third = open();
  assert.deepEqual((await third.getAuthor(author.id))?.refresh, { consecutiveFailures: 0 });
  await third.close();
});

test('the account refresh retry-after cooldown round-trips in both repositories and survives a SQLite reopen', async (t) => {
  for (const backend of backends(t)) {
    const { repo } = backend;
    const account = await repo.createSiloAccount({
      extensionId: 'social',
      identity: { accountId: 'social:alice', displayName: 'Alice' },
      credential: 'encrypted-credential',
    });
    assert.equal(account.refreshRetryAfterAt, undefined, backend.name);
    const until = new Date('2026-01-02T00:05:00.000Z');
    await repo.updateSiloAccount({ ...account, refreshRetryAfterAt: until });
    assert.equal(
      (await repo.getSiloAccount(account.id))?.refreshRetryAfterAt?.getTime(),
      until.getTime(),
      `${backend.name}: the cooldown timestamp round-trips`,
    );
    await repo.updateSiloAccount({ ...account, refreshRetryAfterAt: undefined });
    assert.equal(
      (await repo.getSiloAccount(account.id))?.refreshRetryAfterAt,
      undefined,
      `${backend.name}: clearing the cooldown round-trips`,
    );
  }

  const directory = mkdtempSync(join(tmpdir(), 'luigi-account-cooldown-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const first = new SqliteRepository({
    dataDirectory: join(directory, 'data'),
    clock,
    newId: countingIds('cooldown'),
  });
  opened.push(first);
  const account = await first.createSiloAccount({
    extensionId: 'social',
    identity: { accountId: 'social:alice', displayName: 'Alice' },
    credential: 'encrypted-credential',
  });
  const until = new Date('2026-01-01T02:00:00.000Z');
  await first.updateSiloAccount({ ...account, refreshRetryAfterAt: until });
  await first.close();

  const second = new SqliteRepository({
    dataDirectory: join(directory, 'data'),
    clock,
    newId: countingIds('cooldown2'),
  });
  opened.push(second);
  assert.equal(
    (await second.getSiloAccount(account.id))?.refreshRetryAfterAt?.getTime(),
    until.getTime(),
    'the provider cooldown survives a restart',
  );
  await second.close();
});
