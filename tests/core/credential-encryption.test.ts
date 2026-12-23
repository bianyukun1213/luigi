import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import type { CredentialCipher } from '../../src/core/credential-cipher.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  CREDENTIAL_REENTRY_REASON,
  CredentialDecryptionError,
  CredentialCipher as Cipher,
  EncryptionKeyError,
  encryptionKeyFromEnv,
} from '../../src/core/credential-cipher.ts';
import { Pipeline } from '../../src/core/pipeline.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import type { FakeExtension } from '../support/doubles/fake-extension.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import {
  BASE_URL,
  DEFAULT_OWN_DOMAINS,
  TEST_ENCRYPTION_KEY,
  countingIds,
  item,
  link,
  testCredentialCipher,
  walkthrough,
} from '../support/harness/harness.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
  stubFetch,
} from '../support/doubles/test-doubles.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import type { Repository } from '../../src/repository/interface.ts';
import type { PollRunOutcome } from '../../src/scheduling/poll-scheduler.ts';
import { PollScheduler } from '../../src/scheduling/poll-scheduler.ts';

/**
 * Ticket 02: one key, AES-256-GCM, no key version and no keyring.
 *
 * The assertions go through the repository/pipeline seam and the SQLite file
 * itself, so they describe what an operator or a copied database can see.
 */

const OWN = 'https://own.example';
const OTHER_KEY = 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100';
const FAST = { minMs: 1_000, maxMs: 8_000 };

function pipelineFor(
  repo: Repository,
  registry: ExtensionRegistry,
  transport: ScriptedTransport,
  cipher: CredentialCipher,
  clock: FakeClock,
): Pipeline {
  return new Pipeline({
    repo,
    registry,
    transport,
    baseUrl: BASE_URL,
    ownSites: DEFAULT_OWN_DOMAINS,
    clock,
    logger: new CollectingLogger(),
    mintOpaqueId: countingIds('opaque'),
    fetch: stubFetch(),
    credentialCipher: cipher,
    sourcePageRenderer: renderSourcePageHtml,
  });
}

test('a credential stored through the pipeline is ciphertext, and the SQLite file holds no plaintext', async (t: TestContext) => {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'luigi-credential-'));
  const clock = new FakeClock();
  const repo = new SqliteRepository({
    dataDirectory,
    clock,
    newId: countingIds('rec'),
  });
  t.after(async () => {
    await repo.close();
    await removeScratchDirectory(dataDirectory);
  });

  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'fake' }));
  const cipher = testCredentialCipher();
  const pipeline = pipelineFor(repo, registry, new ScriptedTransport(), cipher, clock);
  const secret = 'ghp_luigiSecretCredential0123456789';
  const account = await pipeline.connectAccount({ extensionId: 'fake', credential: secret });

  assert.notEqual(account.credential, secret);
  assert.equal(account.credential.includes(secret), false);
  assert.equal(cipher.decrypt(account.credential), secret);

  // The account-level error state round-trips through SQLite as well.
  await repo.updateSiloAccount({ ...account, credentialError: 'entered again' });
  assert.equal((await repo.getSiloAccount(account.id))?.credentialError, 'entered again');
  await repo.close();

  for (const file of [
    repo.databaseFile,
    `${repo.databaseFile}-wal`,
    `${repo.databaseFile}-shm`,
  ]) {
    if (!existsSync(file)) {
      continue;
    }
    assert.equal(
      readFileSync(file).includes(Buffer.from(secret, 'utf8')),
      false,
      `${file} carries no usable copy of the plaintext credential`,
    );
  }

  const raw = new DatabaseSync(repo.databaseFile);
  try {
    const row = raw.prepare('SELECT credential FROM silo_accounts WHERE id = ?').get(account.id);
    const stored = String(row?.['credential']);
    assert.notEqual(stored, secret);
    assert.equal(stored.includes(secret), false);
    assert.equal(cipher.decrypt(stored), secret);
  } finally {
    raw.close();
  }
});

test('decrypting yields the original credential, two encryptions differ, and the stored value carries no key version', () => {
  const cipher = testCredentialCipher();
  const secret = 'a credential with spaces and tökén-π';
  const first = cipher.encrypt(secret);
  const second = cipher.encrypt(secret);

  assert.notEqual(first, secret);
  assert.notEqual(first, second, 'the random IV makes the same credential encrypt differently');
  assert.equal(cipher.decrypt(first), secret);
  assert.equal(cipher.decrypt(second), secret);

  const bytes = Buffer.from(first, 'base64url');
  assert.equal(
    bytes.length,
    12 + 16 + Buffer.byteLength(secret, 'utf8'),
    'the stored layout is iv | auth tag | ciphertext, with no version field',
  );
  assert.equal(first.includes(secret), false);
});

test('missing, malformed, and wrong-length LUIGI_ENCRYPTION_KEY values each fail immediately naming the variable', () => {
  const rejected: [string, Record<string, string | undefined>, RegExp][] = [
    ['missing', {}, /LUIGI_ENCRYPTION_KEY[\s\S]*missing/i],
    ['empty', { LUIGI_ENCRYPTION_KEY: '' }, /LUIGI_ENCRYPTION_KEY[\s\S]*missing/i],
    ['non-hex', { LUIGI_ENCRYPTION_KEY: 'z'.repeat(64) }, /LUIGI_ENCRYPTION_KEY[\s\S]*malformed/i],
    [
      'hex with a prefix',
      { LUIGI_ENCRYPTION_KEY: `0x${'ab'.repeat(32)}` },
      /LUIGI_ENCRYPTION_KEY[\s\S]*malformed/i,
    ],
    ['short', { LUIGI_ENCRYPTION_KEY: 'ab'.repeat(31) }, /LUIGI_ENCRYPTION_KEY[\s\S]*wrong length/i],
    ['long', { LUIGI_ENCRYPTION_KEY: 'ab'.repeat(33) }, /LUIGI_ENCRYPTION_KEY[\s\S]*wrong length/i],
  ];

  for (const [label, env, message] of rejected) {
    assert.throws(
      () => encryptionKeyFromEnv(env),
      (error: unknown) => {
        assert.ok(error instanceof EncryptionKeyError, `${label} raises a key error`);
        assert.match(error.message, message);
        return true;
      },
      label,
    );
    assert.throws(() => Cipher.fromEnv(env), message, `${label} fails when the cipher is built`);
  }

  assert.equal(encryptionKeyFromEnv({ LUIGI_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY }).length, 32);
  assert.equal(
    encryptionKeyFromEnv({ LUIGI_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY.toUpperCase() }).length,
    32,
    'uppercase hex is the same key',
  );
  assert.throws(
    () => new Cipher(Buffer.alloc(31)),
    /LUIGI_ENCRYPTION_KEY/,
    'a programmatic key of the wrong size also names the variable',
  );
});

test('the core hands the decrypted credential to fetchItems, and the stored ciphertext never crosses the seam', async () => {
  const w = await walkthrough({
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(`${OWN}/post/1`)] })],
    credential: 's3cret-token',
  });
  await w.pipeline.recordPoll(w.account.id);

  const stored = await w.repo.getSiloAccount(w.account.id);
  assert.ok(stored !== undefined);
  assert.notEqual(stored.credential, 's3cret-token');
  assert.equal(w.credentialCipher.decrypt(stored.credential), 's3cret-token');

  const deriveIdentity = w.log.calls.find((call) => call.method === 'deriveIdentity');
  assert.equal(deriveIdentity?.values[0], 's3cret-token', 'deriveIdentity gets the entered credential');

  const fetch = w.log.calls.find((call) => call.method === 'fetchItems');
  assert.equal(fetch?.values[2], 's3cret-token', 'fetchItems gets the decrypted credential');
  assert.equal(
    w.log.strings().includes(stored.credential),
    false,
    'the extension never sees the ciphertext stored at rest',
  );
});

test('a credential that cannot be decrypted is one account’s fault: it stops being polled while another keeps working and reconnecting recovers it', async () => {
  const clock = new FakeClock();
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  const alpha = fakeExtension({
    id: 'alpha',
    identity: { accountId: '@alice@alpha.example', displayName: 'Alice' },
    items: [item({ id: 'alpha-like', classified: 'like-of', links: [link(`${OWN}/alpha`)] })],
    pollBounds: FAST,
  });
  const beta = fakeExtension({
    id: 'beta',
    identity: { accountId: '@bob@beta.example', displayName: 'Bob' },
    items: [item({ id: 'beta-like', classified: 'like-of', links: [link(`${OWN}/beta`)] })],
    pollBounds: FAST,
  });
  registry.register(alpha);
  registry.register(beta);

  const transport = new ScriptedTransport();
  const cipher = testCredentialCipher();
  const pipeline = pipelineFor(repo, registry, transport, cipher, clock);
  const alphaAccount = await pipeline.connectAccount({
    extensionId: 'alpha',
    credential: 'alpha-token',
  });
  const betaAccount = await pipeline.connectAccount({
    extensionId: 'beta',
    credential: 'beta-token',
  });

  // The alpha row holds a well-formed ciphertext from a previous key, so the
  // current key cannot authenticate it. Beta's row is current.
  const staleCiphertext = testCredentialCipher(OTHER_KEY).encrypt('alpha-token');
  const alphaBefore = await repo.getSiloAccount(alphaAccount.id);
  assert.ok(alphaBefore !== undefined);
  await repo.updateSiloAccount({ ...alphaBefore, credential: staleCiphertext });

  const scheduler = new PollScheduler({
    repo,
    registry,
    clock,
    logger: new CollectingLogger(),
    poll: (siloAccountId) => pipeline.recordPoll(siloAccountId),
    random: () => 0.5,
  });
  const report = await scheduler.tick();
  const outcomes = new Map<string, PollRunOutcome>(
    report.runs.map((run) => [run.siloAccountId, run.outcome]),
  );

  assert.equal(outcomes.get(alphaAccount.id), 'credential-error');
  assert.equal(outcomes.get(betaAccount.id), 'new-interactions');

  const alphaAfter = await repo.getSiloAccount(alphaAccount.id);
  assert.equal(alphaAfter?.credentialError, CREDENTIAL_REENTRY_REASON);
  assert.ok(alphaAfter?.credentialError?.includes('credential must be entered again'));
  assert.equal(alphaAfter?.lastPolledAt, undefined);
  assert.equal(alphaAfter?.credential, staleCiphertext, 'the unreadable value is left for reconnect');
  assert.deepEqual(await repo.listInteractions(alphaAccount.id), []);
  assert.deepEqual(
    alpha.log.methods().filter((method) => method === 'fetchItems'),
    [],
    'the silo is never asked with an unreadable credential',
  );

  const betaAfter = await repo.getSiloAccount(betaAccount.id);
  assert.ok(betaAfter?.lastPolledAt instanceof Date, 'the healthy account polled');
  assert.equal((await repo.listInteractions(betaAccount.id)).length, 1);
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [`${OWN}/beta`],
    'the healthy account delivered',
  );

  // A later tick leaves the faulted account alone while the healthy one
  // continues to poll and deliver new interactions.
  assert.ok(betaAfter.nextPollAt !== undefined);
  clock.set(betaAfter.nextPollAt);
  beta.setItems([
    ...beta.items,
    item({ id: 'beta-like-2', classified: 'like-of', links: [link(`${OWN}/beta-2`)] }),
  ]);
  const later = await scheduler.tick();
  assert.equal(
    later.runs.some((run) => run.siloAccountId === alphaAccount.id),
    false,
    'the faulted account is not polled again',
  );
  assert.equal(
    later.runs.find((run) => run.siloAccountId === betaAccount.id)?.outcome,
    'new-interactions',
  );
  assert.equal((await repo.listInteractions(betaAccount.id)).length, 2);
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [`${OWN}/beta`, `${OWN}/beta-2`],
  );
  assert.equal(
    alpha.log.methods().filter((method) => method === 'fetchItems').length,
    0,
    'still no fetch for the faulted account',
  );
  assert.equal((await repo.getSiloAccount(alphaAccount.id))?.credentialError, CREDENTIAL_REENTRY_REASON);

  // Re-entering the credential under the current key clears the fault and the
  // account comes back on the next tick.
  const reconnected = await pipeline.connectAccount({
    extensionId: 'alpha',
    credential: 'alpha-fresh-token',
  });
  assert.equal(reconnected.id, alphaAccount.id, 'the same account is reconnected');
  assert.equal(reconnected.credentialError, undefined);
  assert.equal(reconnected.disabledAt, undefined);
  assert.equal(reconnected.nextPollAt, undefined, 'which makes it due at once');
  assert.equal(reconnected.pollIntervalMs, undefined);
  assert.notEqual(reconnected.credential, staleCiphertext);
  assert.notEqual(reconnected.credential, 'alpha-fresh-token');
  assert.equal(cipher.decrypt(reconnected.credential), 'alpha-fresh-token');
  assert.throws(() => testCredentialCipher(OTHER_KEY).decrypt(reconnected.credential));

  const recovered = await scheduler.tick();
  assert.equal(
    recovered.runs.find((run) => run.siloAccountId === alphaAccount.id)?.outcome,
    'new-interactions',
  );
  const alphaFetches = alpha.log.calls.filter((call) => call.method === 'fetchItems');
  assert.equal(alphaFetches.length, 1);
  assert.equal(alphaFetches[0]?.values[2], 'alpha-fresh-token');
  assert.equal((await repo.listInteractions(alphaAccount.id)).length, 1);
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    [`${OWN}/beta`, `${OWN}/beta-2`, `${OWN}/alpha`],
  );
  const recoveredAccount = await repo.getSiloAccount(alphaAccount.id);
  assert.equal(recoveredAccount?.credentialError, undefined);
  assert.ok(recoveredAccount?.lastPolledAt instanceof Date);
});

test('a direct poll of an account with an unreadable credential marks it and throws a typed error', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(`${OWN}/post/1`)] })],
    transport,
  });
  const stored = await w.repo.getSiloAccount(w.account.id);
  assert.ok(stored !== undefined);
  const stale = testCredentialCipher(OTHER_KEY).encrypt('a-credential');
  await w.repo.updateSiloAccount({ ...stored, credential: stale });

  await assert.rejects(
    () => w.pipeline.recordPoll(w.account.id),
    (error: unknown) => {
      assert.ok(error instanceof CredentialDecryptionError);
      assert.match(error.message, /credential must be entered again/i);
      return true;
    },
  );

  const after = await w.repo.getSiloAccount(w.account.id);
  assert.equal(after?.credentialError, CREDENTIAL_REENTRY_REASON);
  assert.equal(after?.credential, stale, 'the ciphertext is untouched; reconnect is the recovery');
  assert.equal(after?.lastPolledAt, undefined);
  assert.deepEqual(await w.repo.listInteractions(w.account.id), []);
  assert.equal(transport.requests.length, 0);
});

test('connecting the same account again with a replaced credential writes fresh ciphertext under the current key', async () => {
  const clock = new FakeClock();
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  const extension = fakeExtension({
    id: 'fake',
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(`${OWN}/post/1`)] })],
  });
  registry.register(extension);
  const transport = new ScriptedTransport();
  const oldCipher = testCredentialCipher();
  const firstPipeline = pipelineFor(repo, registry, transport, oldCipher, clock);

  const first = await firstPipeline.connectAccount({
    extensionId: 'fake',
    credential: 'first-token',
  });
  const firstCiphertext = first.credential;
  assert.equal(oldCipher.decrypt(firstCiphertext), 'first-token');

  // The process restarts under a new key; the old ciphertext no longer decrypts.
  const currentCipher = testCredentialCipher(OTHER_KEY);
  assert.throws(() => currentCipher.decrypt(firstCiphertext), CredentialDecryptionError);
  const secondPipeline = pipelineFor(repo, registry, transport, currentCipher, clock);

  const replaced = await secondPipeline.connectAccount({
    extensionId: 'fake',
    credential: 'second-token',
  });
  assert.equal(replaced.id, first.id, 'the known identity is the same account');
  assert.notEqual(replaced.credential, firstCiphertext);
  assert.notEqual(replaced.credential, 'second-token');
  assert.equal(currentCipher.decrypt(replaced.credential), 'second-token');
  assert.throws(() => oldCipher.decrypt(replaced.credential), CredentialDecryptionError);
  assert.equal(replaced.credentialError, undefined);

  const again = await secondPipeline.connectAccount({
    extensionId: 'fake',
    credential: 'second-token',
  });
  assert.equal(again.id, first.id);
  assert.notEqual(again.credential, replaced.credential, 'every connect writes fresh ciphertext');
  assert.equal(currentCipher.decrypt(again.credential), 'second-token');

  await secondPipeline.recordPoll(again.id);
  const fetch = extension.log.calls.find((call) => call.method === 'fetchItems');
  assert.equal(fetch?.values[2], 'second-token');
  assert.equal((await repo.getSiloAccount(again.id))?.credentialError, undefined);
  assert.ok(transport.requests.length > 0, 'the reconnected account works end to end');
});

test('a reconnect while a poll is in flight keeps the fresh ciphertext and cleared state', async () => {
  const clock = new FakeClock();
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  const base = fakeExtension({
    id: 'fake',
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(`${OWN}/post/1`)] })],
  });
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const extension: FakeExtension = {
    ...base,
    async fetchItems(ctx, identity, credential) {
      markStarted();
      await gate;
      return base.fetchItems(ctx, identity, credential);
    },
  };
  registry.register(extension);
  const pipeline = pipelineFor(
    repo,
    registry,
    new ScriptedTransport(),
    testCredentialCipher(),
    clock,
  );

  const first = await pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'old-token',
  });
  const oldCiphertext = first.credential;

  const poll = pipeline.recordPoll(first.id);
  await started;
  const reconnected = await pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'new-token',
  });
  release();
  await poll;

  const after = await repo.getSiloAccount(first.id);
  assert.ok(after !== undefined);
  assert.equal(
    after.credential,
    reconnected.credential,
    'the poll’s pre-fetch snapshot does not restore the old ciphertext',
  );
  assert.notEqual(after.credential, oldCiphertext);
  assert.equal(testCredentialCipher().decrypt(after.credential), 'new-token');
  assert.equal(after.credentialError, undefined);
  assert.equal(after.disabledAt, undefined);
  assert.equal(after.nextPollAt, undefined, 'the reconnect still leaves the account due at once');
  assert.ok(after.lastPolledAt instanceof Date);

  await pipeline.recordPoll(first.id);
  const handedCredentials = extension.log.calls
    .filter((call) => call.method === 'fetchItems')
    .map((call) => call.values[2]);
  assert.deepEqual(handedCredentials, ['old-token', 'new-token']);
});
