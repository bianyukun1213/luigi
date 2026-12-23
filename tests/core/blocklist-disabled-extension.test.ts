import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BlocklistService,
  BlocklistValidationError,
} from '../../src/core/blocklist.ts';
import { FakeClock } from '../support/doubles/test-doubles.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';

/**
 * Ticket 89: existing blocklist entries of a disabled (unregistered) extension
 * stay listed, removable and effective for existing data. Adding a new entry
 * under that scope stays refused by the existing registered-extension and
 * extension-wide-support validation.
 */

test('existing extension-wide entries stay listed and removable after the extension leaves the registry', async () => {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock });
  let registered = true;
  const service = new BlocklistService({
    repo,
    supportsExtensionWideScope: (extensionId) => registered && extensionId === 'telegram',
  });
  await service.add({ scope: 'telegram:*', authorIdentity: 'telegram:private:501' });
  await service.add({ scope: 'telegram:*', authorIdentity: 'telegram:private:502' });
  await service.add({
    scope: 'telegram:channel:-1001111',
    authorIdentity: 'telegram:private:501',
  });

  registered = false;

  assert.deepEqual(
    (await service.list('telegram:*')).map((entry) => entry.authorIdentity),
    ['telegram:private:501', 'telegram:private:502'],
    'existing wildcard entries remain listed while the extension is disabled',
  );
  assert.deepEqual(
    (await service.list('telegram:channel:-1001111')).map((entry) => entry.authorIdentity),
    ['telegram:private:501'],
    'existing per-channel entries remain listed',
  );
  assert.equal(
    await service.isBlocked({
      scope: { extensionId: 'telegram', channelKey: 'channel:new' },
      authorIdentity: 'telegram:private:502',
    }),
    true,
    'an existing extension-wide entry stays effective for existing data',
  );

  assert.equal(
    await service.remove({ scope: 'telegram:*', authorIdentity: 'telegram:private:501' }),
    true,
    'an existing wildcard entry stays removable',
  );
  assert.deepEqual(
    (await service.list('telegram:*')).map((entry) => entry.authorIdentity),
    ['telegram:private:502'],
  );
  assert.equal(
    await service.remove({
      scope: 'telegram:channel:-1001111',
      authorIdentity: 'telegram:private:501',
    }),
    true,
  );

  assert.equal(
    await service.remove({ scope: 'telegram:*', authorIdentity: 'telegram:private:999' }),
    false,
    'managing a wildcard scope that still has stored entries reports an absent tuple as not removed',
  );
  await assert.rejects(
    () => service.list('other:*'),
    (error: unknown) =>
      error instanceof BlocklistValidationError && /extension-wide/i.test(error.message),
  );
  await assert.rejects(
    () => service.remove({ scope: 'other:*', authorIdentity: 'other:1' }),
    (error: unknown) =>
      error instanceof BlocklistValidationError && /extension-wide/i.test(error.message),
    'a wildcard scope of an extension that declares no support and has no entries stays rejected',
  );
  await assert.rejects(
    () => service.add({ scope: 'telegram:*', authorIdentity: 'telegram:private:503' }),
    (error: unknown) =>
      error instanceof BlocklistValidationError && /extension-wide/i.test(error.message),
    'adding a new entry under a disabled extension scope stays refused',
  );
  await assert.rejects(
    () =>
      service.add(
        { scope: 'telegram:channel:-1001111', authorIdentity: 'telegram:private:503' },
        {
          validateScope: (scope) => {
            throw new BlocklistValidationError(`no extension registered: ${scope.extensionId}`);
          },
        },
      ),
    /no extension registered: telegram/,
    'the admin registered-extension validation refuses every new entry for a disabled extension',
  );
});
