import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeClock } from '../support/doubles/test-doubles.ts';
import type { Repository } from '../../src/repository/interface.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';

/**
 * The account blocklist is persisted policy: an extension id, a native channel
 * key, and an exact author identity, unique per tuple. Every assertion here is
 * on the repository's public behaviour; the same contract runs against both
 * implementations and across a SQLite reopen.
 */

function sqliteStorage(t: TestContext): {
  open(clock?: FakeClock): SqliteRepository;
  readonly directory: string;
} {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-blocklist-'));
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

function keyFor(extensionId: string, channelKey: string, authorIdentity: string) {
  return { scope: { extensionId, channelKey }, authorIdentity };
}

test('adding an entry stores the scope and author with a creation timestamp, and membership is exact', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock, name } = backend;
    const chatKey = keyFor('chat', 'channel:-1001111', 'chat:520334623');
    assert.equal(
      await repo.isBlocklisted(chatKey),
      false,
      `${name}: the blocklist starts empty`,
    );

    clock.set('2026-02-03T04:05:06.000Z');
    const added = await repo.addBlocklistEntry(chatKey);
    assert.equal(added.created, true, name);
    const saved = added.entry;
    assert.deepEqual(saved, {
      scope: {
        extensionId: 'chat',
        channelKey: 'channel:-1001111',
      },
      authorIdentity: 'chat:520334623',
      createdAt: new Date('2026-02-03T04:05:06.000Z'),
    }, name);

    assert.equal(await repo.isBlocklisted(chatKey), true, name);
    // Exact, case-sensitive matching on the canonical identity; another channel
    // and another extension are different scopes.
    assert.equal(
      await repo.isBlocklisted(keyFor('chat', 'channel:-1001111', 'Chat:520334623')),
      false,
      `${name}: matching is case-sensitive`,
    );
    assert.equal(
      await repo.isBlocklisted(keyFor('chat', 'channel:-1002222', 'chat:520334623')),
      false,
      `${name}: another channel is another scope`,
    );
    assert.equal(
      await repo.isBlocklisted(keyFor('chat-work', 'channel:-1001111', 'chat:520334623')),
      false,
      `${name}: another extension id is another scope`,
    );
    assert.deepEqual(await repo.listBlocklistEntries(), [saved], name);
  }
});

test('adding the same tuple twice is idempotent and returns the existing row with its original timestamp', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock, name } = backend;
    const key = keyFor('social', '@alice@instance', '@bob@example.social');
    clock.set('2026-01-01T00:00:00.000Z');
    const first = await repo.addBlocklistEntry(key);
    assert.equal(first.created, true, name);
    clock.set('2026-01-02T00:00:00.000Z');
    const second = await repo.addBlocklistEntry(key);
    assert.equal(second.created, false, name);
    assert.deepEqual(second.entry, first.entry, name);
    assert.deepEqual(await repo.listBlocklistEntries(), [first.entry], name);
  }
});

test('addBlocklistEntry atomically reports a fresh extension-wide insert, then preserves the existing row without rewriting it', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock, name } = backend;
    const wildcard = keyFor('social', '*', 'social:501');
    const exact = keyFor('social', 'channel:-1001111', 'social:501');
    clock.set('2026-01-01T00:00:00.000Z');
    const addedExact = await repo.addBlocklistEntry(exact);
    assert.equal(addedExact.created, true, name);
    const first = await repo.addBlocklistEntry(wildcard);
    assert.equal(first.created, true, `${name}: a per-channel row does not count as globally disabled`);
    assert.equal(first.entry.scope.channelKey, '*', name);
    assert.equal(first.entry.createdAt.toISOString(), '2026-01-01T00:00:00.000Z', name);

    clock.set('2026-01-02T00:00:00.000Z');
    const second = await repo.addBlocklistEntry(wildcard);
    assert.equal(second.created, false, `${name}: an existing wildcard row is already present`);
    assert.deepEqual(second.entry, first.entry, `${name}: the creation time is preserved`);
    assert.equal(
      (await repo.listBlocklistEntries({ extensionId: 'social', channelKey: '*' })).length,
      1,
      name,
    );
    assert.equal(await repo.isBlocklisted(wildcard), true, name);
    assert.equal(await repo.isBlocklisted(keyFor('social', '*', 'social:502')), false, name);
    assert.equal(await repo.isBlocklisted(keyFor('chat', '*', 'social:501')), false, name);
  }
});

test('listing is ordered by extension id, channel key, then author identity and filters by extension and channel', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const entries = [
      keyFor('chat', 'channel:-1002222', 'chat:1'),
      keyFor('chat', 'channel:-1001111', 'chat:9'),
      keyFor('chat', 'channel:-1001111', 'chat:2'),
      keyFor('social', '@alice@instance', '@bob@example.social'),
      keyFor('social-work', '@alice@instance', '@bob@example.social'),
    ];
    for (const entry of entries) await repo.addBlocklistEntry(entry);

    const listed = await repo.listBlocklistEntries();
    assert.deepEqual(
      listed.map(
        (entry) =>
          `${entry.scope.extensionId}:${entry.scope.channelKey}#${entry.authorIdentity}`,
      ),
      [
        'chat:channel:-1001111#chat:2',
        'chat:channel:-1001111#chat:9',
        'chat:channel:-1002222#chat:1',
        'social:@alice@instance#@bob@example.social',
        'social-work:@alice@instance#@bob@example.social',
      ],
      name,
    );

    assert.deepEqual(
      (await repo.listBlocklistEntries({ extensionId: 'chat' })).map(
        (entry) => entry.authorIdentity,
      ),
      ['chat:2', 'chat:9', 'chat:1'],
      `${name}: filter by extension id`,
    );
    assert.deepEqual(
      (await repo.listBlocklistEntries({ channelKey: '@alice@instance' })).map(
        (entry) => entry.scope.extensionId,
      ),
      ['social', 'social-work'],
      `${name}: filter by channel key`,
    );
    assert.deepEqual(
      await repo.listBlocklistEntries({
        extensionId: 'chat',
        channelKey: 'channel:-1002222',
      }),
      [listed[2]],
      `${name}: filter by both`,
    );
    assert.deepEqual(
      await repo.listBlocklistEntries({ extensionId: 'chat', channelKey: 'channel:missing' }),
      [],
      name,
    );
  }
});

test('removing an entry reports whether it existed and repeating the removal is a no-op', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const key = keyFor('chat', 'channel:-1001111', 'chat:520334623');
    await repo.addBlocklistEntry(key);
    await repo.addBlocklistEntry(keyFor('chat', 'channel:-1002222', 'chat:520334623'));

    assert.equal(
      await repo.removeBlocklistEntry(key),
      true,
      name,
    );
    assert.equal(
      await repo.removeBlocklistEntry(key),
      false,
      `${name}: a repeated removal reports that no row existed`,
    );
    assert.equal(
      await repo.isBlocklisted(key),
      false,
      name,
    );
    // The other channel's entry is untouched.
    assert.deepEqual(
      (await repo.listBlocklistEntries()).map((entry) => entry.scope.channelKey),
      ['channel:-1002222'],
      name,
    );
  }
});

test('blocklist entries persist across closing and reopening SQLite', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-03-04T05:06:07.000Z');
  const first = storage.open(clock);
  const key = keyFor('chat', 'channel:-1001111', 'chat:520334623');
  const saved = (await first.addBlocklistEntry(key)).entry;
  await first.close();

  const reopened = storage.open(clock);
  assert.deepEqual(await reopened.listBlocklistEntries(), [saved]);
  assert.equal(await reopened.isBlocklisted(key), true);
  // A removal after the reopen is durable too.
  assert.equal(await reopened.removeBlocklistEntry(key), true);
  await reopened.close();

  const again = storage.open(clock);
  assert.deepEqual(await again.listBlocklistEntries(), []);
});

test('an entry needs no silo account to exist and survives changes to the account tables', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = storage.open(clock);
  const key = keyFor('chat', 'channel:-1001111', 'chat:520334623');
  const { entry } = await repo.addBlocklistEntry(key);
  const account = await repo.createSiloAccount({
    extensionId: 'chat',
    identity: { accountId: 'chat:900', displayName: 'Bot' },
    credential: 'credential',
  });
  await repo.updateSiloAccount({
    ...account,
    credential: '',
    disabledAt: clock.now(),
    disabledReason: 'the account was disconnected from the CLI',
  });
  assert.deepEqual(await repo.listBlocklistEntries(), [entry]);
  // No foreign key ties the row to the account: the database itself accepts the
  // entry staying when every account row goes.
  await repo.close();

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(storage.directory, 'luigi.db'));
  try {
    db.exec('DELETE FROM silo_accounts');
  } finally {
    db.close();
  }
  const reopened = storage.open(clock);
  assert.deepEqual(await reopened.listBlocklistEntries(), [entry]);
});

test('admission membership matches an extension-wide entry in every channel of that extension while exact membership stays exact', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const wildcard = keyFor('chat', '*', 'chat:501');
    const saved = await repo.addBlocklistEntry(wildcard);
    assert.equal(saved.created, true, name);
    assert.deepEqual(
      saved.entry.scope,
      { extensionId: 'chat', channelKey: '*' },
      `${name}: the extension-wide entry keeps the ordinary row shape`,
    );

    // Exact membership still reports only the stored tuple itself.
    assert.equal(await repo.isBlocklisted(wildcard), true, name);
    const channelOne = keyFor('chat', 'channel:-1001111', 'chat:501');
    const channelTwo = keyFor('chat', 'channel:-1005555', 'chat:501');
    assert.equal(
      await repo.isBlocklisted(channelOne),
      false,
      `${name}: an exact lookup does not widen to the extension`,
    );

    // Admission membership consults the author's channel scope and the
    // extension-wide entry for the same extension.
    assert.equal(await repo.isBlocklistedIncludingExtensionWide(channelOne), true, name);
    assert.equal(await repo.isBlocklistedIncludingExtensionWide(channelTwo), true, name);
    assert.equal(
      await repo.isBlocklistedIncludingExtensionWide(
        keyFor('chat', 'channel:-1001111', 'chat:502'),
      ),
      false,
      `${name}: another author is unaffected`,
    );
    assert.equal(
      await repo.isBlocklistedIncludingExtensionWide(
        keyFor('fake', 'channel:-1001111', 'chat:501'),
      ),
      false,
      `${name}: another extension with the same author identity is unaffected`,
    );
    assert.equal(
      await repo.isBlocklistedIncludingExtensionWide(
        keyFor('chat', 'channel:-1001111', 'Chat:501'),
      ),
      false,
      `${name}: the author identity compare stays exact and case-sensitive`,
    );

    // A per-channel entry is matched through the admission lookup only in its
    // own channel and never in another channel or extension.
    const exact = keyFor('chat', 'channel:-1002222', 'chat:502');
    await repo.addBlocklistEntry(exact);
    assert.equal(await repo.isBlocklistedIncludingExtensionWide(exact), true, name);
    assert.equal(
      await repo.isBlocklistedIncludingExtensionWide(
        keyFor('chat', 'channel:-1001111', 'chat:502'),
      ),
      false,
      `${name}: a per-channel entry covers only its own channel`,
    );
    assert.equal(
      await repo.isBlocklistedIncludingExtensionWide(
        keyFor('chat-work', 'channel:-1002222', 'chat:502'),
      ),
      false,
      `${name}: an alias extension id is a different extension`,
    );
    assert.equal(
      await repo.isBlocklistedIncludingExtensionWide(
        keyFor('chat', '*', 'chat:502'),
      ),
      false,
      `${name}: a wildcard lookup does not match a per-channel entry`,
    );
  }
});

test('an extension-wide entry survives closing and reopening SQLite and still gates admission', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-03-04T05:06:07.000Z');
  const first = storage.open(clock);
  const wildcard = keyFor('chat', '*', 'chat:501');
  const saved = (await first.addBlocklistEntry(wildcard)).entry;
  await first.close();

  const reopened = storage.open(clock);
  assert.deepEqual(await reopened.listBlocklistEntries(), [saved]);
  assert.deepEqual(await reopened.listBlocklistEntries({ channelKey: '*' }), [saved]);
  assert.equal(
    await reopened.isBlocklistedIncludingExtensionWide(
      keyFor('chat', 'channel:-1001111', 'chat:501'),
    ),
    true,
  );
  await reopened.close();
});

test('removing all entries for one extension author deletes its wildcard and every per-channel row in one operation and leaves every other tuple untouched', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const removed = [
      keyFor('chat', '*', 'chat:501'),
      keyFor('chat', 'channel:-1001111', 'chat:501'),
      keyFor('chat', 'channel:-1005555', 'chat:501'),
      keyFor('chat', 'some:other:key', 'chat:501'),
    ];
    const untouched = [
      keyFor('chat', '*', 'chat:502'),
      keyFor('chat', '*', 'Chat:501'),
      keyFor('chat', 'channel:-1001111', 'chat:502'),
      keyFor('chat', 'channel:-1001111', 'chat:5010'),
      keyFor('social', '*', 'chat:501'),
      keyFor('social', 'channel:-1001111', 'chat:501'),
      keyFor('chat-work', '*', 'chat:501'),
    ];
    for (const key of [...removed, ...untouched]) await repo.addBlocklistEntry(key);

    const deleted = await repo.removeAllBlocklistEntriesForExtensionAuthor('chat', 'chat:501');
    assert.deepEqual(
      deleted.map(
        (entry) =>
          `${entry.scope.extensionId}:${entry.scope.channelKey}#${entry.authorIdentity}`,
      ),
      [
        'chat:*#chat:501',
        'chat:channel:-1001111#chat:501',
        'chat:channel:-1005555#chat:501',
        'chat:some:other:key#chat:501',
      ],
      `${name}: every matching row is returned in listing order`,
    );
    for (const entry of deleted) {
      assert.equal(
        await repo.isBlocklisted({
          scope: entry.scope,
          authorIdentity: entry.authorIdentity,
        }),
        false,
        `${name}: the removed tuple is gone`,
      );
    }
    assert.deepEqual(
      (await repo.listBlocklistEntries()).map(
        (entry) =>
          `${entry.scope.extensionId}:${entry.scope.channelKey}#${entry.authorIdentity}`,
      ),
      [
        'chat:*#Chat:501',
        'chat:*#chat:502',
        'chat:channel:-1001111#chat:5010',
        'chat:channel:-1001111#chat:502',
        'chat-work:*#chat:501',
        'social:*#chat:501',
        'social:channel:-1001111#chat:501',
      ],
      `${name}: other authors, identities, extensions and extensions' own wildcard stay`,
    );
    assert.deepEqual(
      await repo.removeAllBlocklistEntriesForExtensionAuthor('chat', 'chat:501'),
      [],
      `${name}: removing again is a no-op with no rows to report`,
    );
    assert.equal((await repo.listBlocklistEntries()).length, untouched.length, name);
  }
});

test('a bulk extension-author removal is durable across closing and reopening SQLite', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-03-04T05:06:07.000Z');
  const first = storage.open(clock);
  await first.addBlocklistEntry(keyFor('chat', '*', 'chat:501'));
  await first.addBlocklistEntry(keyFor('chat', 'channel:-1001111', 'chat:501'));
  await first.addBlocklistEntry(keyFor('chat', 'channel:-1001111', 'chat:502'));
  assert.equal(
    (await first.removeAllBlocklistEntriesForExtensionAuthor('chat', 'chat:501')).length,
    2,
  );
  await first.close();

  const reopened = storage.open(clock);
  assert.deepEqual(
    (await reopened.listBlocklistEntries()).map(
      (entry) =>
        `${entry.scope.extensionId}:${entry.scope.channelKey}#${entry.authorIdentity}`,
    ),
    ['chat:channel:-1001111#chat:502'],
  );
  await reopened.close();
});
