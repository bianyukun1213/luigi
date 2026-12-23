import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CREDENTIAL_REENTRY_REASON } from '../../src/core/credential-cipher.ts';
import { SiloAccountAccess } from '../../src/core/silo-account-access.ts';
import {
  isAccountConnected,
  siloAccountConnection,
} from '../../src/core/silo-account-state.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { CollectingLogger, FakeClock } from '../support/doubles/test-doubles.ts';
import { countingIds, testCredentialCipher } from '../support/harness/harness.ts';

const OTHER_KEY = 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100';

function identity(accountId: string) {
  return { accountId, displayName: accountId };
}

function fixture() {
  const clock = new FakeClock();
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'enabled' }));
  const cipher = testCredentialCipher();
  const logger = new CollectingLogger();
  return {
    clock,
    repo,
    registry,
    cipher,
    logger,
    access: new SiloAccountAccess({ repo, registry, credentialCipher: cipher, logger }),
  };
}

test('connection state is an account fact independent of extension registration', async () => {
  const { repo, cipher } = fixture();
  const connected = await repo.createSiloAccount({
    extensionId: 'absent',
    identity: identity('@connected@fake.example'),
    credential: cipher.encrypt('token'),
  });
  const disabled = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@disabled@fake.example'),
    credential: cipher.encrypt('token'),
    disabledAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  const missing = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@missing@fake.example'),
    credential: '',
  });
  const errored = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@errored@fake.example'),
    credential: cipher.encrypt('token'),
    credentialError: 'enter the credential again',
  });

  assert.equal(isAccountConnected(connected), true);
  assert.equal(siloAccountConnection(connected), 'connected');
  assert.equal(siloAccountConnection(disabled), 'disabled');
  assert.equal(siloAccountConnection(missing), 'missing-credential');
  assert.equal(siloAccountConnection(errored), 'credential-error');
});

test('eligible accounts preserve storage order and exclude disabled, missing and unregistered accounts without decrypting', async () => {
  const { repo, cipher, access } = fixture();
  const healthy = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@healthy@fake.example'),
    credential: cipher.encrypt('healthy-token'),
  });
  await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@disabled@fake.example'),
    credential: cipher.encrypt('disabled-token'),
    disabledAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  await repo.createSiloAccount({
    extensionId: 'absent',
    identity: identity('@absent@fake.example'),
    credential: cipher.encrypt('absent-token'),
  });
  await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@missing@fake.example'),
    credential: '',
  });
  await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@errored@fake.example'),
    credential: cipher.encrypt('errored-token'),
    credentialError: 'enter the credential again',
  });
  const stale = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@stale@fake.example'),
    credential: testCredentialCipher(OTHER_KEY).encrypt('stale-token'),
  });

  const eligible = await access.eligibleAccounts();

  assert.deepEqual(
    eligible.map(({ account, extension }) => [account.id, extension.id]),
    [
      [healthy.id, 'enabled'],
      [stale.id, 'enabled'],
    ],
  );
  assert.equal(
    (await repo.getSiloAccount(stale.id))?.credentialError,
    undefined,
    'choosing candidates reads stored state and leaves an unreadable credential unmarked',
  );
});

test('using a credential reads the latest account and refuses an account that is no longer connected before decrypting', async () => {
  const { repo, cipher, access } = fixture();
  const account = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@alice@fake.example'),
    credential: cipher.encrypt('alice-token'),
  });
  let decryptions = 0;
  const decrypt = cipher.decrypt.bind(cipher);
  cipher.decrypt = (stored: string): string => {
    decryptions += 1;
    return decrypt(stored);
  };

  const handed = await access.credentialFor(account.id);
  assert.equal(handed.kind, 'credential');
  if (handed.kind === 'credential') {
    assert.equal(handed.credential, 'alice-token');
    assert.equal(handed.account.id, account.id);
    assert.equal(handed.extension.id, 'enabled');
  }
  assert.equal(decryptions, 1);

  await repo.updateSiloAccount({
    ...account,
    disabledAt: new Date('2026-01-01T00:00:00.000Z'),
    disabledReason: 'disconnected by the operator',
  });
  const refused = await access.credentialFor(account.id);

  assert.deepEqual(refused, { kind: 'unavailable', reason: 'account-disabled' });
  assert.equal(decryptions, 1, 'a disconnected account is refused before decryption');
});

test('an unreadable credential is recorded once and later checks use the recorded state', async () => {
  const { repo, cipher, logger, access } = fixture();
  const account = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@alice@fake.example'),
    credential: testCredentialCipher(OTHER_KEY).encrypt('stale-token'),
  });
  let decryptions = 0;
  const decrypt = cipher.decrypt.bind(cipher);
  cipher.decrypt = (stored: string): string => {
    decryptions += 1;
    return decrypt(stored);
  };

  const result = await access.credentialFor(account.id);

  assert.deepEqual(result, { kind: 'unavailable', reason: 'credential-unreadable' });
  const after = await repo.getSiloAccount(account.id);
  assert.equal(after?.credentialError, CREDENTIAL_REENTRY_REASON);
  assert.equal(after?.credential, account.credential);
  const warnings = () =>
    logger.entries.filter((entry) => entry.message === 'stored credential cannot be decrypted');
  assert.equal(warnings().length, 1);

  const later = await access.credentialFor(account.id);
  assert.deepEqual(later, { kind: 'unavailable', reason: 'credential-error' });
  assert.equal(decryptions, 1);
  assert.equal(warnings().length, 1);
});

test('a reconnect that replaces unreadable ciphertext is used by the same credential handoff', async () => {
  const { repo, cipher, access } = fixture();
  const stale = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@alice@fake.example'),
    credential: testCredentialCipher(OTHER_KEY).encrypt('old-token'),
  });
  const reconnect = {
    ...stale,
    credential: cipher.encrypt('new-token'),
    credentialError: undefined,
    disabledAt: undefined,
  };
  const decrypt = cipher.decrypt.bind(cipher);
  let replaced = false;
  cipher.decrypt = (stored: string): string => {
    if (!replaced) {
      replaced = true;
      void repo.updateSiloAccount(reconnect);
    }
    return decrypt(stored);
  };

  const result = await access.credentialFor(stale.id);

  assert.equal(result.kind, 'credential');
  if (result.kind === 'credential') assert.equal(result.credential, 'new-token');
  const after = await repo.getSiloAccount(stale.id);
  assert.equal(after?.credential, reconnect.credential);
  assert.equal(after?.credentialError, undefined);
});

test('a credential-error write never overwrites a ciphertext replaced while the write was pending', async () => {
  const { repo, cipher, registry, logger } = fixture();
  const stale = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@alice@fake.example'),
    credential: testCredentialCipher(OTHER_KEY).encrypt('old-token'),
  });
  const reconnect = { ...stale, credential: cipher.encrypt('new-token') };
  const originalMark = repo.markSiloAccountCredentialError.bind(repo);
  let replaced = false;
  repo.markSiloAccountCredentialError = async (id, credential, reason) => {
    if (!replaced) {
      replaced = true;
      await repo.updateSiloAccount(reconnect);
    }
    return originalMark(id, credential, reason);
  };
  const access = new SiloAccountAccess({ repo, registry, credentialCipher: cipher, logger });

  const result = await access.credentialFor(stale.id);

  assert.equal(result.kind, 'credential');
  if (result.kind === 'credential') assert.equal(result.credential, 'new-token');
  const after = await repo.getSiloAccount(stale.id);
  assert.equal(after?.credential, reconnect.credential);
  assert.equal(after?.credentialError, undefined);
});

test('a failed credential-error write still reports the credential unavailable', async () => {
  const { repo, cipher, registry, logger } = fixture();
  const stale = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@alice@fake.example'),
    credential: testCredentialCipher(OTHER_KEY).encrypt('old-token'),
  });
  repo.markSiloAccountCredentialError = async () => {
    throw new Error('the database is read-only');
  };
  const access = new SiloAccountAccess({ repo, registry, credentialCipher: cipher, logger });

  const result = await access.credentialFor(stale.id);

  assert.deepEqual(result, { kind: 'unavailable', reason: 'credential-unreadable' });
  assert.equal((await repo.getSiloAccount(stale.id))?.credentialError, undefined);
  assert.ok(
    logger.entries.some(
      (entry) =>
        entry.message === 'silo account credential error could not be recorded' &&
        (entry.data as { readonly error?: unknown } | undefined)?.error ===
          'the database is read-only',
    ),
  );
});

test('cancelling a credential handoff while the fault is being recorded rejects as cancellation', async () => {
  const { repo, cipher, registry, logger } = fixture();
  const stale = await repo.createSiloAccount({
    extensionId: 'enabled',
    identity: identity('@alice@fake.example'),
    credential: testCredentialCipher(OTHER_KEY).encrypt('old-token'),
  });
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let finishMark: (recorded: boolean) => void = () => {};
  repo.markSiloAccountCredentialError = () => {
    markStarted();
    return new Promise<boolean>((resolve) => {
      finishMark = resolve;
    });
  };
  const access = new SiloAccountAccess({ repo, registry, credentialCipher: cipher, logger });
  const controller = new AbortController();

  const handoff = access.credentialFor(stale.id, controller.signal);
  await started;
  controller.abort();
  finishMark(true);

  await assert.rejects(handoff, (error: unknown) => {
    assert.equal((error as Error).name, 'AbortError');
    return true;
  });
  assert.equal(
    logger.entries.some(
      (entry) => entry.message === 'silo account credential error could not be recorded',
    ),
    false,
  );
});
