import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { RegistrationLedgerKey, Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * The durable registration ledger remembers which external registrations the
 * core successfully applied for one stable silo identity, so a later
 * configuration can remove exactly those and nothing else. Every assertion here
 * is on the repository's public behaviour; the same contract runs against both
 * implementations and across a SQLite close/reopen.
 */

function sqliteStorage(t: TestContext): {
  open(clock?: FakeClock): SqliteRepository;
  readonly directory: string;
} {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-registration-ledger-'));
  const opened: SqliteRepository[] = [];
  t.after(async () => {
    for (const repo of opened) await repo.close();
    await removeScratchDirectory(directory);
  });
  return {
    directory,
    open(clock = new FakeClock('2026-01-01T00:00:00.000Z')): SqliteRepository {
      const repo = new SqliteRepository({ dataDirectory: directory, clock });
      opened.push(repo);
      return repo;
    },
  };
}

function backends(t: TestContext): { name: string; repo: Repository; clock: FakeClock }[] {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  return [
    { name: 'memory', repo: new InMemoryRepository({ clock }), clock },
    { name: 'sqlite', repo: storage.open(clock), clock },
  ];
}

function ledgerKey(
  extensionId: string,
  identityAccount: string,
  registrationKey: string,
): RegistrationLedgerKey {
  return { extensionId, identityAccount, registrationKey };
}

test('the ledger records a dedicated registration per extension, stable identity and key, and lists in stable order', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock, name } = backend;
    assert.deepEqual(await repo.listRegistrationLedgerEntries(), [], `${name}: starts empty`);

    const first = ledgerKey('botapp', 'botapp:900', 'zh');
    clock.set('2026-02-03T04:05:06.000Z');
    assert.deepEqual(await repo.addRegistrationLedgerEntry(first), {
      ...first,
      createdAt: new Date('2026-02-03T04:05:06.000Z'),
    }, name);
    assert.deepEqual(await repo.getRegistrationLedgerEntry(first), {
      ...first,
      createdAt: new Date('2026-02-03T04:05:06.000Z'),
    }, name);

    clock.set('2026-02-03T04:05:07.000Z');
    await repo.addRegistrationLedgerEntry(ledgerKey('botapp', 'botapp:900', 'en'));
    clock.set('2026-02-03T04:05:08.000Z');
    await repo.addRegistrationLedgerEntry(ledgerKey('botapp', 'botapp:901', 'zh'));
    clock.set('2026-02-03T04:05:09.000Z');
    await repo.addRegistrationLedgerEntry(ledgerKey('other', 'botapp:900', 'zh'));

    assert.deepEqual(
      (await repo.listRegistrationLedgerEntries()).map(
        (entry) =>
          `${entry.extensionId} ${entry.identityAccount} ${entry.registrationKey}`,
      ),
      [
        'botapp botapp:900 en',
        'botapp botapp:900 zh',
        'botapp botapp:901 zh',
        'other botapp:900 zh',
      ],
      `${name}: extension id, then identity, then key ascending`,
    );
    assert.deepEqual(
      (await repo.listRegistrationLedgerEntries({ extensionId: 'botapp' })).map(
        (entry) => `${entry.identityAccount} ${entry.registrationKey}`,
      ),
      ['botapp:900 en', 'botapp:900 zh', 'botapp:901 zh'],
      name,
    );
    assert.deepEqual(
      (await repo.listRegistrationLedgerEntries({
        extensionId: 'botapp',
        identityAccount: 'botapp:900',
      })).map((entry) => entry.registrationKey),
      ['en', 'zh'],
      name,
    );

    // Another key, identity or extension is not the recorded registration.
    assert.equal(
      await repo.getRegistrationLedgerEntry(ledgerKey('botapp', 'botapp:900', 'ru')),
      undefined,
      name,
    );
    assert.equal(
      await repo.getRegistrationLedgerEntry(ledgerKey('botapp', 'botapp:901', 'en')),
      undefined,
      name,
    );
    assert.equal(
      await repo.getRegistrationLedgerEntry(ledgerKey('other', 'botapp:900', 'en')),
      undefined,
      name,
    );
  }
});

test('adding the same ledger key twice is idempotent and keeps the original timestamp', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock, name } = backend;
    const key = ledgerKey('botapp', 'botapp:900', 'zh');
    clock.set('2026-01-01T00:00:00.000Z');
    const first = await repo.addRegistrationLedgerEntry(key);
    clock.set('2026-01-02T00:00:00.000Z');
    const second = await repo.addRegistrationLedgerEntry(key);
    assert.deepEqual(second, first, name);
    assert.deepEqual(await repo.listRegistrationLedgerEntries(), [first], name);
  }
});

test('removing a ledger key reports whether it existed, targets only that exact key, and is idempotent', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const key = ledgerKey('botapp', 'botapp:900', 'zh');
    const sibling = ledgerKey('botapp', 'botapp:900', 'en');
    assert.equal(await repo.removeRegistrationLedgerEntry(key), false, `${name}: nothing to remove`);
    await repo.addRegistrationLedgerEntry(key);
    await repo.addRegistrationLedgerEntry(sibling);
    await repo.addRegistrationLedgerEntry(ledgerKey('botapp', 'botapp:901', 'zh'));

    assert.equal(await repo.removeRegistrationLedgerEntry(key), true, name);
    assert.equal(await repo.removeRegistrationLedgerEntry(key), false, name);
    assert.equal(await repo.getRegistrationLedgerEntry(key), undefined, name);
    assert.deepEqual(
      (await repo.listRegistrationLedgerEntries({ extensionId: 'botapp' })).map(
        (entry) => `${entry.identityAccount} ${entry.registrationKey}`,
      ),
      ['botapp:900 en', 'botapp:901 zh'],
      `${name}: the exact key was removed and its siblings and other bots stayed`,
    );
  }
});

test('the ledger refuses the reserved fallback key and empty registration keys', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    await assert.rejects(
      () => repo.addRegistrationLedgerEntry(ledgerKey('botapp', 'botapp:900', 'default')),
      `${name}: default is never recorded for later removal`,
    );
    await assert.rejects(
      () => repo.addRegistrationLedgerEntry(ledgerKey('botapp', 'botapp:900', '')),
      `${name}: an empty registration key is not a registration`,
    );
    assert.deepEqual(await repo.listRegistrationLedgerEntries(), [], name);
    assert.equal(
      await repo.removeRegistrationLedgerEntry(ledgerKey('botapp', 'botapp:900', 'default')),
      false,
      name,
    );
  }
});

test('the ledger survives closing and reopening a real SQLite database', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-03-04T05:06:07.000Z');
  const first = storage.open(clock);
  const zh = ledgerKey('botapp', 'botapp:900', 'zh');
  const en = ledgerKey('botapp', 'botapp:901', 'en');
  await first.addRegistrationLedgerEntry(zh);
  await first.addRegistrationLedgerEntry(en);
  const before = await first.listRegistrationLedgerEntries();
  assert.equal(before.length, 2);
  await first.close();

  const second = storage.open(clock);
  assert.deepEqual(await second.listRegistrationLedgerEntries(), before);
  assert.deepEqual(await second.getRegistrationLedgerEntry(zh), before[0]);
  assert.equal(await second.removeRegistrationLedgerEntry(zh), true);
  await second.close();

  const third = storage.open(clock);
  assert.deepEqual(await third.listRegistrationLedgerEntries(), [before[1]]);
});
