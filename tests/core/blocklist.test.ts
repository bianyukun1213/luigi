import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CollectingLogger, FakeClock } from '../support/doubles/test-doubles.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import {
  BlocklistService,
  BlocklistValidationError,
  formatChannelScope,
  parseChannelScope,
  resolveChannelScope,
} from '../../src/core/blocklist.ts';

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

function extensionWideBlocklistService(): {
  service: BlocklistService;
  logger: CollectingLogger;
} {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const logger = new CollectingLogger();
  const repo = new InMemoryRepository({ clock });
  return {
    service: new BlocklistService({
      repo,
      logger,
      supportsExtensionWideScope: (extensionId) => extensionId === 'chat',
    }),
    logger,
  };
}

test('the blocklist service parses the extension-wide spelling and refuses a matching author in every channel of that extension', async () => {
  assert.deepEqual(parseChannelScope('chat:*'), {
    extensionId: 'chat',
    channelKey: '*',
  });
  const { service, logger } = extensionWideBlocklistService();
  const added = await service.add({
    scope: 'chat:*',
    authorIdentity: '  chat:501  ',
  });
  assert.deepEqual(added, {
    scope: { extensionId: 'chat', channelKey: '*' },
    authorIdentity: 'chat:501',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  assert.deepEqual(logger.entries[0]?.data, {
    channelScope: 'chat:*',
    extensionId: 'chat',
    channelKey: '*',
    authorIdentity: 'chat:501',
  });

  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1001111', 'chat:501')),
    true,
    'the first channel is refused through the extension-wide entry',
  );
  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1005555', 'chat:501')),
    true,
    'another channel of the same extension is refused too',
  );
  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1001111', 'chat:502')),
    false,
    'another author is unaffected',
  );
  assert.equal(
    await service.isBlocked(key('chat-work', 'channel:-1001111', 'chat:501')),
    false,
    'an alias extension id is a different extension',
  );
  assert.deepEqual(
    (await service.list('chat:*')).map((entry) => entry.authorIdentity),
    ['chat:501'],
    'the canonical wildcard scope filters through the existing list shape',
  );
  assert.deepEqual(
    (await service.list('chat:channel:-1001111')).map((entry) => entry.authorIdentity),
    [],
    'the wildcard entry is not stored under any per-channel scope',
  );

  // A per-channel entry keeps its exact, single-channel meaning alongside the
  // extension-wide entry for a different author.
  await service.add({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:502' });
  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1001111', 'chat:502')),
    true,
  );
  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1005555', 'chat:502')),
    false,
    'the per-channel entry covers only its own channel',
  );
  assert.equal(
    await service.isBlocked(key('fake', 'channel:-1001111', 'chat:501')),
    false,
    'an extension-wide entry never matches another extension',
  );

  // Removing only the extension-wide entry leaves the per-channel row intact.
  assert.equal(
    await service.remove({ scope: 'chat:*', authorIdentity: 'chat:501' }),
    true,
  );
  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1001111', 'chat:501')),
    false,
  );
  assert.equal(
    await service.isBlocked(key('chat', 'channel:-1001111', 'chat:502')),
    true,
  );
  assert.deepEqual(
    (await service.list()).map((entry) => `${formatChannelScope(entry.scope)} ${entry.authorIdentity}`),
    ['chat:channel:-1001111 chat:502'],
  );
});

test('wildcard add, remove and list management rejects an extension that does not declare extension-wide support without writing', async () => {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock });
  const service = new BlocklistService({
    repo,
    supportsExtensionWideScope: (extensionId) => extensionId === 'chat',
  });

  const isWildcardRejection = (error: unknown, extensionId: string): boolean => {
    assert.ok(error instanceof BlocklistValidationError);
    assert.match(error.message, /extension-wide/i);
    assert.ok(error.message.includes(extensionId), 'the error names the extension');
    assert.ok(error.message.includes('*'), 'the error names the rejected scope');
    return true;
  };
  for (const extensionId of ['social', 'other-work']) {
    const scope = `${extensionId}:*`;
    await assert.rejects(
      () => service.add({ scope, authorIdentity: 'user:1' }),
      (error) => isWildcardRejection(error, extensionId),
    );
    await assert.rejects(
      () => service.add({ scope, authorIdentity: 'user:1' }, { validateScope: () => {} }),
      (error) => isWildcardRejection(error, extensionId),
      'the rejection holds even when the caller adds its own scope validation',
    );
    await assert.rejects(
      () => service.remove({ scope, authorIdentity: 'user:1' }),
      (error) => isWildcardRejection(error, extensionId),
    );
    await assert.rejects(
      () => service.list(scope),
      (error) => isWildcardRejection(error, extensionId),
    );
  }
  assert.deepEqual(await service.list(), [], 'no rejected wildcard input performed a write');

  // A BlocklistService without a supporting extension accepts no wildcard at all.
  const plain = new BlocklistService({ repo });
  await assert.rejects(
    () => plain.add({ scope: 'chat:*', authorIdentity: 'chat:501' }),
    BlocklistValidationError,
  );
  await assert.rejects(
    () => plain.list('chat:*'),
    BlocklistValidationError,
  );
  assert.deepEqual(await service.list(), []);

  // Exact scopes on those same extensions keep working unchanged.
  await service.add({ scope: 'social:@alice@instance', authorIdentity: '@bob@example.social' });
  assert.deepEqual(
    (await service.list('social:@alice@instance')).map((entry) => entry.authorIdentity),
    ['@bob@example.social'],
  );
  assert.equal(
    await service.remove({ scope: 'social:@alice@instance', authorIdentity: '@bob@example.social' }),
    true,
  );
});

test('enableAccount removes the wildcard and every per-channel row of one exact author, reports what it removed, and rejects malformed input without writing', async () => {
  const { service, logger } = extensionWideBlocklistService();
  await service.add({ scope: 'chat:*', authorIdentity: 'chat:501' });
  await service.add({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:501' });
  await service.add({ scope: 'chat:channel:-1005555', authorIdentity: 'chat:501' });
  await service.add({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:502' });
  await service.add({ scope: 'social:@alice@instance', authorIdentity: 'chat:501' });
  await service.add({ scope: 'chat:channel:-1001111', authorIdentity: 'Chat:501' });

  const enabled = await service.enableAccount('chat', '  chat:501  ');
  assert.equal(enabled.outcome, 'newlyEnabled');
  assert.deepEqual(
    enabled.removed.map(
      (entry) => `${formatChannelScope(entry.scope)}#${entry.authorIdentity}`,
    ),
    [
      'chat:*#chat:501',
      'chat:channel:-1001111#chat:501',
      'chat:channel:-1005555#chat:501',
    ],
  );
  assert.deepEqual(
    (await service.list()).map(
      (entry) => `${formatChannelScope(entry.scope)}#${entry.authorIdentity}`,
    ),
    [
      'chat:channel:-1001111#Chat:501',
      'chat:channel:-1001111#chat:502',
      'social:@alice@instance#chat:501',
    ],
  );
  const controlLog = logger.entries.find(
    (entry) => entry.message === 'account blocklist control applied',
  );
  assert.ok(controlLog !== undefined);
  const controlFields = controlLog.data as Record<string, unknown>;
  assert.equal(controlFields['intent'], 'enable');
  assert.equal(controlFields['outcome'], 'newlyEnabled');
  assert.equal(controlFields['channelScope'], 'chat:*');
  assert.equal(controlFields['authorIdentity'], 'chat:501');
  assert.equal((controlFields['removed'] as unknown[]).length, 3);

  const again = await service.enableAccount('chat', 'chat:501');
  assert.equal(again.outcome, 'alreadyEnabled');
  assert.deepEqual(again.removed, []);
  assert.equal(
    (await service.list()).length,
    3,
    'an already-enabled author has nothing removed or rewritten',
  );

  await assert.rejects(() => service.enableAccount('bad id', 'chat:501'), BlocklistValidationError);
  await assert.rejects(() => service.enableAccount('chat', '   '), BlocklistValidationError);
  assert.equal(
    (await service.list()).length,
    3,
    'rejected enable input deletes nothing',
  );
});

test('account-control transitions apply for a generic extension without wildcard management capability while new wildcard additions stay rejected and existing entries remain manageable', async () => {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock });
  const service = new BlocklistService({
    repo,
    supportsExtensionWideScope: (extensionId) => extensionId === 'chat',
  });
  const author = 'social:user:501';

  // `social` does not declare extension-wide management support, yet the core
  // applies its generic account-control transitions.
  const disabled = await service.disableAccount('social', author);
  assert.equal(disabled.outcome, 'newlyDisabled');
  assert.deepEqual(disabled.entry.scope, { extensionId: 'social', channelKey: '*' });
  assert.equal(disabled.entry.authorIdentity, author);
  assert.equal(await service.isBlocked(key('social', 'channel:-1001111', author)), true);

  const againDisabled = await service.disableAccount('social', `  ${author}  `);
  assert.equal(againDisabled.outcome, 'alreadyDisabled');
  assert.deepEqual(againDisabled.entry, disabled.entry);

  // A per-channel row of the same author is an ordinary row enable removes too.
  await service.add({ scope: 'social:@alice@instance', authorIdentity: author });

  // New management wildcard additions for that extension stay rejected.
  await assert.rejects(
    () => service.add({ scope: 'social:*', authorIdentity: author }),
    (error: unknown) => {
      assert.ok(error instanceof BlocklistValidationError);
      assert.match(error.message, /extension-wide/i);
      assert.ok(error.message.includes('social:*'));
      return true;
    },
  );
  // Existing wildcard entries stay listed, removable and effective while the
  // extension declares no management support (a disabled extension behaves the
  // same way through the registry membership check).
  assert.deepEqual(
    (await service.list('social:*')).map((entry) => entry.authorIdentity),
    [author],
  );
  assert.equal(await service.remove({ scope: 'social:*', authorIdentity: author }), true);
  assert.equal(
    (await service.list()).some(
      (entry) => entry.scope.extensionId === 'social' && entry.scope.channelKey === '*',
    ),
    false,
  );
  const redisabled = await service.disableAccount('social', author);
  assert.equal(redisabled.outcome, 'newlyDisabled');
  assert.deepEqual(redisabled.entry, disabled.entry);

  const enabled = await service.enableAccount('social', author);
  assert.equal(enabled.outcome, 'newlyEnabled');
  assert.deepEqual(
    enabled.removed
      .map((entry) => `${formatChannelScope(entry.scope)}#${entry.authorIdentity}`)
      .sort(),
    ['social:*#social:user:501', 'social:@alice@instance#social:user:501'],
  );
  assert.equal(await service.isBlocked(key('social', 'channel:-1001111', author)), false);
  const againEnabled = await service.enableAccount('social', author);
  assert.equal(againEnabled.outcome, 'alreadyEnabled');
  assert.deepEqual(againEnabled.removed, []);

  await assert.rejects(() => service.disableAccount('bad id', author), BlocklistValidationError);
  await assert.rejects(() => service.disableAccount('social', '   '), BlocklistValidationError);

  // A service with no extension-wide management support at all applies the
  // same generic transitions while its own wildcard management stays rejected.
  const plain = new BlocklistService({ repo });
  const plainAuthor = 'social:user:502';
  const plainDisabled = await plain.disableAccount('social', plainAuthor);
  assert.equal(plainDisabled.outcome, 'newlyDisabled');
  assert.equal(await plain.isBlocked(key('social', 'channel:-1001111', plainAuthor)), true);
  await assert.rejects(
    () => plain.add({ scope: 'social:*', authorIdentity: plainAuthor }),
    BlocklistValidationError,
  );
  assert.deepEqual(
    (await plain.list('social:*')).map((entry) => entry.authorIdentity),
    [plainAuthor],
  );
  assert.equal(await plain.remove({ scope: 'social:*', authorIdentity: plainAuthor }), true);
  assert.equal(
    (await plain.list()).some(
      (entry) => entry.scope.extensionId === 'social' && entry.scope.channelKey === '*',
    ),
    false,
  );
  const plainRedisabled = await plain.disableAccount('social', plainAuthor);
  assert.equal(plainRedisabled.outcome, 'newlyDisabled');
  assert.deepEqual(plainRedisabled.entry, plainDisabled.entry);
  const plainEnabled = await plain.enableAccount('social', plainAuthor);
  assert.equal(plainEnabled.outcome, 'newlyEnabled');
  assert.equal(await plain.isBlocked(key('social', 'channel:-1001111', plainAuthor)), false);
});

test('isAccountDisabled reports disabled only for the exact extension-wide entry of one author and never writes', async () => {
  const { service } = extensionWideBlocklistService();
  assert.equal(await service.isAccountDisabled('chat', 'chat:501'), false);
  await service.add({ scope: 'chat:channel:-1001111', authorIdentity: 'chat:501' });
  assert.equal(
    await service.isAccountDisabled('chat', 'chat:501'),
    false,
    'a per-channel row never makes the account-wide state disabled',
  );
  await service.add({ scope: 'chat:*', authorIdentity: 'chat:501' });
  assert.equal(await service.isAccountDisabled('chat', 'chat:501'), true);
  assert.equal(await service.isAccountDisabled('chat', '  chat:501  '), true);
  assert.equal(await service.isAccountDisabled('chat', 'chat:502'), false);
  assert.equal(await service.isAccountDisabled('social', 'chat:501'), false);
  assert.equal(await service.isAccountDisabled('chat', 'Chat:501'), false);
  const entriesBefore = await service.list();
  assert.equal((await service.isAccountDisabled('chat', 'chat:501')), true);
  assert.deepEqual(await service.list(), entriesBefore, 'reading status writes no entry');

  assert.equal(
    await service.remove({ scope: 'chat:*', authorIdentity: 'chat:501' }),
    true,
  );
  assert.equal(
    await service.isAccountDisabled('chat', 'chat:501'),
    false,
    'removing the wildcard reports enabled even while a per-channel row remains',
  );
  await assert.rejects(
    () => service.isAccountDisabled('bad id', 'chat:501'),
    BlocklistValidationError,
  );
  await assert.rejects(
    () => service.isAccountDisabled('chat', '   '),
    BlocklistValidationError,
  );
});
