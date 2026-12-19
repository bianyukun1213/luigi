import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CollectingLogger, FakeClock } from '../fixtures/test-doubles.ts';
import { InMemoryRepository } from '../repository/memory.ts';
import {
  BlocklistService,
  BlocklistValidationError,
  formatChannelScope,
  parseChannelScope,
  resolveChannelScope,
} from './blocklist.ts';

function key(extensionId: string, channelKey: string, authorIdentity: string) {
  return {
    scope: { extensionId, channelKey },
    authorIdentity,
  };
}

/**
 * Ticket 01: the channel scope is the pair of extension id and native channel
 * key. These are the canonical spellings operators write and the core derives.
 */

test('the canonical channel scope is the extension id plus the native channel key, falling back to the account identity', () => {
  assert.equal(
    formatChannelScope(resolveChannelScope('chat', 'chat:900', 'channel:-1001111')),
    'chat:channel:-1001111',
  );
  assert.equal(
    formatChannelScope(resolveChannelScope('social', '@alice@instance', undefined)),
    'social:@alice@instance',
  );
  // An extension alias is a different extension id and therefore a different scope.
  assert.equal(
    formatChannelScope(resolveChannelScope('social-work', '@alice@instance', undefined)),
    'social-work:@alice@instance',
  );
  // Only an omitted key falls back to the account identity; a supplied key must
  // be a non-empty opaque string.
  for (const blank of ['', '   ']) {
    assert.throws(
      () => resolveChannelScope('social', '@alice@instance', blank),
      (error: unknown) => {
        assert.ok(error instanceof BlocklistValidationError, JSON.stringify(blank));
        assert.match(error.message, /channel key/i);
        return true;
      },
      `${JSON.stringify(blank)} is a supplied blank native key`,
    );
  }
  assert.deepEqual(resolveChannelScope('chat', 'chat:900', 'channel:-1001111'), {
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
  });
});

test('parsing the canonical spelling splits at the first colon and keeps later colons in the native key', () => {
  assert.deepEqual(parseChannelScope('chat:channel:-1001111'), {
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
  });
  assert.deepEqual(parseChannelScope('social:@alice@instance'), {
    extensionId: 'social',
    channelKey: '@alice@instance',
  });
  assert.deepEqual(parseChannelScope('social-work:@alice@instance:extra'), {
    extensionId: 'social-work',
    channelKey: '@alice@instance:extra',
  });
  assert.deepEqual(parseChannelScope('chat:@own_channel:10'), {
    extensionId: 'chat',
    channelKey: '@own_channel:10',
  });
});

test('a malformed scope is rejected with a message naming the problem', () => {
  for (const malformed of [
    '',
    'chat',
    ':channel:-1001111',
    'chat:',
    'chat:   ',
    ' :channel',
    ' chat:channel:-1001111',
  ]) {
    assert.throws(
      () => parseChannelScope(malformed),
      (error: unknown) => {
        assert.ok(error instanceof BlocklistValidationError, `${JSON.stringify(malformed)}`);
        assert.match(error.message, /scope/i);
        return true;
      },
      `${JSON.stringify(malformed)} is not a channel scope`,
    );
  }
});

function blocklistService(): {
  service: BlocklistService;
  logger: CollectingLogger;
  clock: FakeClock;
} {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const logger = new CollectingLogger();
  const repo = new InMemoryRepository({ clock });
  return { service: new BlocklistService({ repo, logger }), logger, clock };
}

test('the blocklist service adds a trimmed canonical identity, checks exact membership, and lists with a scope filter', async () => {
  const { service } = blocklistService();
  const added = await service.add({
    scope: 'chat:channel:-1001111',
    authorIdentity: '  chat:520334623  ',
  });
  assert.deepEqual(added, {
    scope: {
      extensionId: 'chat',
      channelKey: 'channel:-1001111',
    },
    authorIdentity: 'chat:520334623',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  await service.add({
    scope: 'chat:channel:-1002222',
    authorIdentity: 'chat:520334623',
  });
  await service.add({
    scope: 'social:@alice@instance',
    authorIdentity: '@bob@example.social',
  });

  assert.equal(await service.isBlocked(key('chat', 'channel:-1001111', 'chat:520334623')), true);
  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1001111', 'Chat:520334623')),
    false,
    'matching is exact and case-sensitive',
  );
  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1001111', 'chat:520334624')),
    false,
  );
  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1002222', 'chat:520334623')),
    true,
    'each channel scope has its own list',
  );

  assert.deepEqual(
    (await service.list()).map(
      (entry) => `${formatChannelScope(entry.scope)} ${entry.authorIdentity}`,
    ),
    [
      'chat:channel:-1001111 chat:520334623',
      'chat:channel:-1002222 chat:520334623',
      'social:@alice@instance @bob@example.social',
    ],
    'listing is deterministic in repository order',
  );
  assert.deepEqual(
    (await service.list('chat:channel:-1001111')).map((entry) => entry.authorIdentity),
    ['chat:520334623'],
    'a scope filter returns only that channel list',
  );
  assert.deepEqual(await service.list('chat:channel:-9999999'), []);
});

test('adding an existing entry is idempotent and removing reports whether the entry existed', async () => {
  const { service, clock } = blocklistService();
  const first = await service.add({
    scope: 'social:@alice@instance',
    authorIdentity: '@bob@example.social',
  });
  clock.set('2026-02-01T00:00:00.000Z');
  const again = await service.add({
    scope: 'social:@alice@instance',
    authorIdentity: '@bob@example.social',
  });
  assert.deepEqual(again, first, 'the existing row and its creation time come back');
  assert.equal((await service.list()).length, 1);

  assert.equal(
    await service.remove({ scope: 'social:@alice@instance', authorIdentity: '@bob@example.social' }),
    true,
  );
  assert.equal(
    await service.remove({ scope: 'social:@alice@instance', authorIdentity: '@bob@example.social' }),
    false,
    'repeating the removal is harmless',
  );
  assert.equal(
    await service.isBlocked(key('social', '@alice@instance', '@bob@example.social')),
    false,
  );
  assert.deepEqual(await service.list(), []);
});

test('the blocklist service rejects blank author identities and malformed scopes without storing anything', async () => {
  const { service } = blocklistService();
  const invalid = [
    { scope: 'chat:channel:-1001111', authorIdentity: '' },
    { scope: 'chat:channel:-1001111', authorIdentity: '   ' },
    { scope: 'chat', authorIdentity: 'chat:520334623' },
    { scope: 'chat:', authorIdentity: 'chat:520334623' },
    { scope: 'chat:   ', authorIdentity: 'chat:520334623' },
    { scope: ':channel:-1001111', authorIdentity: 'chat:520334623' },
    { scope: '', authorIdentity: 'chat:520334623' },
  ];
  for (const input of invalid) {
    await assert.rejects(
      () => service.add(input),
      (error: unknown) => {
        assert.ok(error instanceof BlocklistValidationError, JSON.stringify(input));
        assert.ok(error.message.length > 0);
        return true;
      },
    );
    await assert.rejects(
      () => service.remove(input),
      (error: unknown) => error instanceof BlocklistValidationError,
      `remove ${JSON.stringify(input)}`,
    );
  }
  await assert.rejects(() => service.list('chat:'), BlocklistValidationError);
  assert.deepEqual(await service.list(), []);
});

test('add and remove write structured lifecycle logs with the channel scope and author identity', async () => {
  const { service, logger } = blocklistService();
  await service.add({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  const added = logger.entries.filter((entry) => entry.message === 'account blocklist entry added');
  assert.equal(added.length, 1);
  assert.equal(added[0]?.level, 'info');
  assert.deepEqual(added[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
  });

  // A duplicate add returns the existing entry without writing or logging.
  await service.add({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry added').length,
    1,
    'a duplicate add emits no lifecycle event',
  );

  await service.remove({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  const removed = logger.entries.filter((entry) => entry.message === 'account blocklist entry removed');
  assert.equal(removed.length, 1);
  assert.equal(removed[0]?.level, 'info');
  assert.deepEqual(removed[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
    removed: true,
  });

  // A repeated removal changes nothing and emits no lifecycle event.
  await service.remove({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  const repeated = logger.entries.filter((entry) => entry.message === 'account blocklist entry removed');
  assert.equal(repeated.length, 1, 'a no-op removal emits no lifecycle event');

  // Adding again after removal actually writes a new row, so it is logged.
  await service.add({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:520334623' });
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry added').length,
    2,
  );
});

test('addWithResult reports whether the call created the row while add keeps returning just the entry', async () => {
  const { service, logger, clock } = blocklistService();
  const first = await service.addWithResult({
    scope: 'chat:channel:-1001111',
    authorIdentity: '  chat:520334623  ',
  });
  assert.equal(first.created, true);
  assert.deepEqual(first.entry, {
    scope: { extensionId: 'chat', channelKey: 'channel:-1001111' },
    authorIdentity: 'chat:520334623',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  });

  clock.set('2026-02-01T00:00:00.000Z');
  const duplicate = await service.addWithResult({
    scope: 'chat:channel:-1001111',
    authorIdentity: 'chat:520334623',
  });
  assert.equal(duplicate.created, false, 'a duplicate add reports that this call created nothing');
  assert.deepEqual(duplicate.entry, first.entry, 'the existing row and creation time come back');
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry added').length,
    1,
    'only the creating call logs',
  );

  const throughAdd = await service.add({
    scope: 'social:@alice@instance',
    authorIdentity: '@bob@example.social',
  });
  assert.deepEqual(throughAdd, {
    scope: { extensionId: 'social', channelKey: '@alice@instance' },
    authorIdentity: '@bob@example.social',
    createdAt: new Date('2026-02-01T00:00:00.000Z'),
  });
});
