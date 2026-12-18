import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FakeClock } from '../fixtures/test-doubles.ts';
import type { Repository } from './interface.ts';
import { InMemoryRepository } from './memory.ts';
import { SqliteRepository } from './sqlite.ts';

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
    rmSync(directory, { recursive: true, force: true });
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

const chat_CHANNEL = {
  extensionId: 'chat',
  channelKey: 'channel:-1001111',
};
const OTHER_CHANNEL = {
  extensionId: 'chat',
  channelKey: 'channel:-1002222',
};

test('adding an entry stores the scope and author with a creation timestamp, and membership is exact', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock, name } = backend;
    assert.equal(
      await repo.isBlocklisted('chat', 'channel:-1001111', 'chat:520334623'),
      false,
      `${name}: the blocklist starts empty`,
    );

    clock.set('2026-02-03T04:05:06.000Z');
    const saved = await repo.addBlocklistEntry({
      ...chat_CHANNEL,
      authorIdentity: 'chat:520334623',
    });
    assert.deepEqual(saved, {
      extensionId: 'chat',
      channelKey: 'channel:-1001111',
      authorIdentity: 'chat:520334623',
      createdAt: new Date('2026-02-03T04:05:06.000Z'),
    }, name);

    assert.equal(
      await repo.isBlocklisted('chat', 'channel:-1001111', 'chat:520334623'),
      true,
      name,
    );
    // Exact, case-sensitive matching on the canonical identity; another channel
    // and another extension are different scopes.
    assert.equal(
      await repo.isBlocklisted('chat', 'channel:-1001111', 'Chat:520334623'),
      false,
      `${name}: matching is case-sensitive`,
    );
    assert.equal(
      await repo.isBlocklisted('chat', 'channel:-1002222', 'chat:520334623'),
      false,
      `${name}: another channel is another scope`,
    );
    assert.equal(
      await repo.isBlocklisted('chat-work', 'channel:-1001111', 'chat:520334623'),
      false,
      `${name}: another extension id is another scope`,
    );
    assert.deepEqual(await repo.listBlocklistEntries(), [saved], name);
  }
});

test('adding the same tuple twice is idempotent and returns the existing row with its original timestamp', async (t) => {
  for (const backend of backends(t)) {
    const { repo, clock, name } = backend;
    clock.set('2026-01-01T00:00:00.000Z');
    const first = await repo.addBlocklistEntry({
      extensionId: 'social',
      channelKey: '@alice@instance',
      authorIdentity: '@bob@example.social',
    });
    clock.set('2026-01-02T00:00:00.000Z');
    const second = await repo.addBlocklistEntry({
      extensionId: 'social',
      channelKey: '@alice@instance',
      authorIdentity: '@bob@example.social',
    });
    assert.deepEqual(second, first, name);
    assert.deepEqual(await repo.listBlocklistEntries(), [first], name);
  }
});

test('listing is ordered by extension id, channel key, then author identity and filters by extension and channel', async (t) => {
  for (const backend of backends(t)) {
    const { repo, name } = backend;
    const entries = [
      { extensionId: 'chat', channelKey: 'channel:-1002222', authorIdentity: 'chat:1' },
      { extensionId: 'chat', channelKey: 'channel:-1001111', authorIdentity: 'chat:9' },
      { extensionId: 'chat', channelKey: 'channel:-1001111', authorIdentity: 'chat:2' },
      { extensionId: 'social', channelKey: '@alice@instance', authorIdentity: '@bob@example.social' },
      { extensionId: 'social-work', channelKey: '@alice@instance', authorIdentity: '@bob@example.social' },
    ];
    for (const entry of entries) await repo.addBlocklistEntry(entry);

    const listed = await repo.listBlocklistEntries();
    assert.deepEqual(
      listed.map((entry) => `${entry.extensionId}:${entry.channelKey}#${entry.authorIdentity}`),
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
        (entry) => entry.extensionId,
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
    await repo.addBlocklistEntry({
      extensionId: 'chat',
      channelKey: 'channel:-1001111',
      authorIdentity: 'chat:520334623',
    });
    await repo.addBlocklistEntry({
      ...OTHER_CHANNEL,
      authorIdentity: 'chat:520334623',
    });

    assert.equal(
      await repo.removeBlocklistEntry('chat', 'channel:-1001111', 'chat:520334623'),
      true,
      name,
    );
    assert.equal(
      await repo.removeBlocklistEntry('chat', 'channel:-1001111', 'chat:520334623'),
      false,
      `${name}: a repeated removal reports that no row existed`,
    );
    assert.equal(
      await repo.isBlocklisted('chat', 'channel:-1001111', 'chat:520334623'),
      false,
      name,
    );
    // The other channel's entry is untouched.
    assert.deepEqual(
      (await repo.listBlocklistEntries()).map((entry) => entry.channelKey),
      ['channel:-1002222'],
      name,
    );
  }
});

test('blocklist entries persist across closing and reopening SQLite', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-03-04T05:06:07.000Z');
  const first = storage.open(clock);
  const saved = await first.addBlocklistEntry({
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
  await first.close();

  const reopened = storage.open(clock);
  assert.deepEqual(await reopened.listBlocklistEntries(), [saved]);
  assert.equal(
    await reopened.isBlocklisted('chat', 'channel:-1001111', 'chat:520334623'),
    true,
  );
  // A removal after the reopen is durable too.
  assert.equal(
    await reopened.removeBlocklistEntry('chat', 'channel:-1001111', 'chat:520334623'),
    true,
  );
  await reopened.close();

  const again = storage.open(clock);
  assert.deepEqual(await again.listBlocklistEntries(), []);
});

test('an entry needs no silo account to exist and survives changes to the account tables', async (t) => {
  const storage = sqliteStorage(t);
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = storage.open(clock);
  const entry = await repo.addBlocklistEntry({
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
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
