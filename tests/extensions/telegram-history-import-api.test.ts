import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { Pipeline } from '../../src/core/pipeline.ts';
import type { AvatarUploader } from '../../src/core/avatar-storage.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import type { Repository, SiloAccountRecord } from '../../src/repository/interface.ts';
import {
  BASE_URL,
  countingIds,
  testCredentialCipher,
} from '../support/harness/harness.ts';
import {
  CollectingLogger,
  FakeClock,
  FakeUploader,
  ScriptedTransport,
} from '../support/doubles/test-doubles.ts';
import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { AdminSurface } from '../../src/http/admin.ts';
import { buildHttpApp } from '../../src/http/app.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../support/fixtures/command-message-fixtures.ts';
import {
  TelegramHistoryBundleError,
  parseTelegramHistoryBundle,
} from '../../src/extensions/telegram-history.ts';
import { TELEGRAM_EXTENSION_ID, telegramExtension } from '../../src/extensions/telegram.ts';

/**
 * Ticket 58: the Telegram history import resource on the RESTful Admin API.
 * Every assertion goes through the real Fastify app, the real AdminSurface and
 * the real Pipeline with the shared `telegram-history-bundle/v2` fixtures.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = join(HERE, '../../contracts/telegram-history-bundle/v2');
const TOKEN = 'management-secret';
const AUTH = { authorization: `Bearer ${TOKEN}` };
const BOT_TOKEN = '123456:SYNTHETIC-BOT-TOKEN';
const OWN_SITE = 'example.test';
const TEN_MINUTES_MS = 10 * 60 * 1000;
const MAX_COMPRESSED = 64 * 1024 * 1024;
const MAX_MANIFEST = 64 * 1024 * 1024;

function outcomes(overrides: Record<string, number> = {}): Record<string, number> {
  return {
    new: 0,
    updated: 0,
    unchanged: 0,
    ignored: 0,
    refusedNotPublic: 0,
    refusedBlocklist: 0,
    siloPosts: 0,
    sourcePages: 0,
    targets: 0,
    requeuedTargets: 0,
    ...overrides,
  };
}

function outcomesOf(summary: unknown): Record<string, number> {
  return (summary as { readonly outcomes: Record<string, number> }).outcomes;
}

function bundleOf(summary: unknown): Record<string, unknown> {
  return (summary as { readonly bundle: Record<string, unknown> }).bundle;
}

const getMeFetch: typeof globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.endsWith('/getMe')) {
    return Response.json({
      ok: true,
      result: {
        id: 900_000_000,
        is_bot: true,
        first_name: 'Luigi',
        username: 'luigi_test_bot',
      },
    });
  }
  return Response.json(
    { ok: false, error_code: 400, description: `unexpected Bot API call ${url}` },
    { status: 400 },
  );
};

function fixtureBytes(name: string): Buffer {
  return readFileSync(join(CONTRACT_DIR, 'valid', name, 'bundle.zip'));
}

function invalidBytes(name: string): Buffer {
  return readFileSync(join(CONTRACT_DIR, 'invalid', `${name}.zip`));
}

function manifestOf(name: string): {
  readonly range: { readonly requested: unknown; readonly coverage: unknown };
} {
  return JSON.parse(
    readFileSync(join(CONTRACT_DIR, 'valid', name, 'manifest.json'), 'utf8'),
  ) as { readonly range: { readonly requested: unknown; readonly coverage: unknown } };
}

interface TelegramImportFixture {
  readonly app: FastifyInstance;
  readonly admin: AdminSurface;
  readonly clock: FakeClock;
  readonly repo: Repository;
  readonly pipeline: Pipeline;
  readonly accountId: string;
  readonly transport: ScriptedTransport;
}

async function fixture(
  t: TestContext,
  options: { readonly avatarStorage?: AvatarUploader } = {},
): Promise<TelegramImportFixture> {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const registry = new ExtensionRegistry();
  registry.register(telegramExtension({ commandMessages: REQUIRED_COMMAND_MESSAGES }));
  const transport = new ScriptedTransport();
  const pipeline = new Pipeline({
    repo,
    registry,
    transport,
    baseUrl: BASE_URL,
    ownSites: [OWN_SITE],
    clock,
    logger: new CollectingLogger(),
    mintOpaqueId: countingIds('opaque'),
    fetch: getMeFetch,
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
    ...(options.avatarStorage === undefined ? {} : { avatarStorage: options.avatarStorage }),
  });
  const account = await pipeline.connectAccount({
    extensionId: TELEGRAM_EXTENSION_ID,
    credential: BOT_TOKEN,
  });
  const admin = new AdminSurface({
    pipeline,
    repository: repo,
    registry,
    token: TOKEN,
    ownSites: [OWN_SITE],
    localBaseUrl: () => 'http://127.0.0.1:9999',
    logger: new CollectingLogger(),
    now: () => clock.now(),
  });
  const app = buildHttpApp({ pipeline, admin });
  t.after(() => app.close());
  return { app, admin, clock, repo, pipeline, accountId: account.id, transport };
}

async function postBundle(
  app: FastifyInstance,
  bytes: Uint8Array,
  options: {
    readonly accountId?: string;
    readonly contentType?: string;
    readonly authorization?: boolean;
  } = {},
): Promise<Awaited<ReturnType<FastifyInstance['inject']>>> {
  const query =
    options.accountId === undefined
      ? ''
      : `?accountId=${encodeURIComponent(options.accountId)}`;
  return app.inject({
    method: 'POST',
    url: `/admin/api/telegram/imports${query}`,
    headers: {
      ...(options.authorization === false ? {} : AUTH),
      'content-type': options.contentType ?? 'application/zip',
    },
    payload: bytes,
  });
}

test('telegram import previews a bundle, serves it, commits once and keeps poll state', async (t) => {
  const f = await fixture(t);
  const seeded = await f.repo.getSiloAccount(f.accountId);
  assert.ok(seeded !== undefined);
  await f.repo.updateSiloAccount({
    ...seeded,
    cursor: 'live-cursor',
    lastPolledAt: new Date('2025-12-31T23:00:00.000Z'),
    lossWindows: [
      {
        from: new Date('2025-12-31T22:00:00.000Z'),
        to: new Date('2025-12-31T22:30:00.000Z'),
        reason: 'synthetic live gap',
      },
    ],
  });
  const before = await f.repo.getSiloAccount(f.accountId);
  assert.ok(before !== undefined);

  const bytes = fixtureBytes('bounded-private-channel');
  const created = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(created.statusCode, 201);
  assert.match(created.headers['content-type'] as string, /^application\/json/);
  const preview = created.json() as {
    id: string;
    accountId: string;
    status: string;
    expiresAt: string;
    summary: Record<string, unknown>;
  };
  const location = `/admin/api/telegram/imports/${preview.id}`;
  assert.equal(created.headers.location, location);
  assert.equal(preview.accountId, f.accountId);
  assert.equal(preview.status, 'previewed');
  assert.equal(preview.expiresAt, '2026-01-01T00:10:00.000Z');
  const manifest = manifestOf('bounded-private-channel');
  assert.deepEqual(preview.summary, {
    outcomes: outcomes({
      new: 1,
      ignored: 1,
      siloPosts: 1,
      sourcePages: 1,
      targets: 2,
    }),
    bundle: {
      messages: 2,
      threads: 1,
      recognizedPosts: 1,
      directComments: 1,
      automaticForwardRoots: 1,
      nestedReplies: 0,
      rangeCoverage: {
        requested: manifest.range.requested,
        coverage: manifest.range.coverage,
      },
      avatarAvailability: { available: 0, none: 1, unavailable: 1, files: 0 },
    },
  });

  const read = await f.app.inject({ method: 'GET', url: location, headers: AUTH });
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.json(), preview);
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0, 'preview writes nothing');

  const committed = await f.app.inject({ method: 'POST', url: `${location}/commits`, headers: AUTH });
  assert.equal(committed.statusCode, 200);
  assert.deepEqual(committed.json(), {
    id: preview.id,
    accountId: f.accountId,
    status: 'committed',
    summary: preview.summary,
  });
  const interactions = await f.repo.listInteractions(f.accountId);
  assert.equal(interactions.length, 1);
  assert.deepEqual(await f.repo.getSiloAccount(f.accountId), before, 'poll state is untouched');

  const committedRead = await f.app.inject({ method: 'GET', url: location, headers: AUTH });
  assert.equal(committedRead.statusCode, 200);
  assert.deepEqual(committedRead.json(), committed.json());

  const repeated = await f.app.inject({
    method: 'POST',
    url: `${location}/commits`,
    headers: AUTH,
  });
  assert.equal(repeated.statusCode, 409);
  assert.deepEqual(repeated.json(), {
    statusCode: 409,
    error: 'Conflict',
    message: `telegram import ${preview.id} was already committed`,
  });
});

test('commit updates an existing interaction missed by polling and requeues its targets after preview shows the edit', async (t) => {
  const f = await fixture(t);
  const bytes = fixtureBytes('bounded-private-channel');
  const created = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(created.statusCode, 201);
  const preview = created.json() as { id: string };
  const firstCommit = await commitImport(
    f.app,
    `/admin/api/telegram/imports/${preview.id}`,
  );
  assert.equal(firstCommit.statusCode, 200);
  const stored = await f.repo.findInteractionBySiloItem(
    f.accountId,
    'comment:-1002000000012:91',
  );
  assert.ok(stored !== undefined);
  const currentBody = stored.body;
  const page = await f.repo.findSourcePageByInteraction(stored.id);
  assert.ok(page !== undefined);
  const targetsBefore = await f.repo.listTargets(page.id);
  assert.equal(targetsBefore.length, 2);
  assert.equal(targetsBefore.every((target) => target.state === 'sent'), true);

  // The bot missed the edit: the stored row and its content hash still hold
  // the earlier body while the bundle carries the current one.
  await f.repo.updateInteraction({
    ...stored,
    body: 'Body from before the missed edit.',
    contentHash: 'hash-from-before-the-missed-edit',
  });
  const edited = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(edited.statusCode, 201);
  const editedPreview = edited.json() as { id: string; summary: unknown };
  assert.deepEqual(outcomesOf(editedPreview.summary), outcomes({
    updated: 1,
    ignored: 1,
    siloPosts: 1,
    requeuedTargets: 2,
  }));
  assert.equal(
    (await f.repo.getInteraction(stored.id))?.body,
    'Body from before the missed edit.',
    'preview leaves the stored interaction untouched',
  );

  const commit = await commitImport(
    f.app,
    `/admin/api/telegram/imports/${editedPreview.id}`,
  );
  assert.equal(commit.statusCode, 200);
  const committed = commit.json() as { summary: unknown };
  assert.deepEqual(committed.summary, editedPreview.summary);
  assert.equal((await f.repo.getInteraction(stored.id))?.body, currentBody);
  assert.equal(
    (await f.repo.listTargets(page.id)).every((target) => target.state === 'sent'),
    true,
    'the edited interaction re-notifies both existing targets',
  );
});

test('unknown and expired telegram import previews answer 404 and cannot commit', async (t) => {
  const f = await fixture(t);
  const unknown = await f.app.inject({
    method: 'GET',
    url: '/admin/api/telegram/imports/missing',
    headers: AUTH,
  });
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(unknown.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such telegram import: missing',
  });
  const unknownCommit = await f.app.inject({
    method: 'POST',
    url: '/admin/api/telegram/imports/missing/commits',
    headers: AUTH,
  });
  assert.equal(unknownCommit.statusCode, 404);

  const created = await postBundle(f.app, fixtureBytes('bounded-private-channel'), {
    accountId: f.accountId,
  });
  assert.equal(created.statusCode, 201);
  const preview = created.json() as { id: string };
  const location = `/admin/api/telegram/imports/${preview.id}`;

  f.clock.advance(TEN_MINUTES_MS - 1);
  const stillLive = await f.app.inject({ method: 'GET', url: location, headers: AUTH });
  assert.equal(stillLive.statusCode, 200);

  f.clock.advance(1);
  const expired = await f.app.inject({ method: 'GET', url: location, headers: AUTH });
  assert.equal(expired.statusCode, 404);
  const expiredBody = expired.json() as { statusCode: number; error: string; message: string };
  assert.equal(expiredBody.statusCode, 404);
  assert.equal(expiredBody.error, 'Not Found');
  assert.match(expiredBody.message, /expired/);

  const expiredCommit = await f.app.inject({
    method: 'POST',
    url: `${location}/commits`,
    headers: AUTH,
  });
  assert.equal(expiredCommit.statusCode, 404);
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);
  assert.equal(f.transport.requests.length, 0);
});

async function seedAccount(
  f: TelegramImportFixture,
  input: {
    readonly extensionId?: string;
    readonly identityAccountId: string;
    readonly connected?: boolean;
  },
): Promise<SiloAccountRecord> {
  const created = await f.repo.createSiloAccount({
    extensionId: input.extensionId ?? TELEGRAM_EXTENSION_ID,
    identity: {
      accountId: input.identityAccountId,
      displayName: input.identityAccountId,
    },
    credential: testCredentialCipher().encrypt('synthetic-credential'),
  });
  if (input.connected === false) {
    await f.repo.updateSiloAccount({
      ...created,
      credential: '',
      disabledAt: f.clock.now(),
      disabledReason: 'the account was disconnected from the CLI',
    });
  }
  return (await f.repo.getSiloAccount(created.id)) as SiloAccountRecord;
}

async function commitImport(
  app: FastifyInstance,
  location: string,
): Promise<Awaited<ReturnType<FastifyInstance['inject']>>> {
  return app.inject({ method: 'POST', url: `${location}/commits`, headers: AUTH });
}

test('account selection defaults one connected Telegram account and requires an explicit valid id otherwise', async (t) => {
  const f = await fixture(t);
  const bytes = fixtureBytes('empty-complete-snapshot');
  const defaulted = await postBundle(f.app, bytes);
  assert.equal(defaulted.statusCode, 201);
  assert.equal((defaulted.json() as { accountId: string }).accountId, f.accountId);

  const second = await seedAccount(f, { identityAccountId: 'telegram:private:900000001' });
  const ambiguous = await postBundle(f.app, bytes);
  assert.equal(ambiguous.statusCode, 400);
  const ambiguousBody = ambiguous.json() as { statusCode: number; error: string; message: string };
  assert.equal(ambiguousBody.statusCode, 400);
  assert.equal(ambiguousBody.error, 'Bad Request');
  assert.match(ambiguousBody.message, /^multiple connected Telegram accounts; choose one with the accountId query parameter: /);
  assert.ok(ambiguousBody.message.includes(f.accountId));
  assert.ok(ambiguousBody.message.includes(second.id));

  const explicitSecond = await postBundle(f.app, bytes, { accountId: second.id });
  assert.equal(explicitSecond.statusCode, 201);
  assert.equal((explicitSecond.json() as { accountId: string }).accountId, second.id);

  const otherExtension = await seedAccount(f, {
    extensionId: 'mastodon',
    identityAccountId: '@alice@mastodon.example',
  });
  const otherResult = await postBundle(f.app, bytes, { accountId: otherExtension.id });
  assert.equal(otherResult.statusCode, 400);
  assert.deepEqual(otherResult.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: `silo account ${otherExtension.id} is not a Telegram account`,
  });

  const disconnected = await seedAccount(f, {
    identityAccountId: 'telegram:private:900000002',
    connected: false,
  });
  const disconnectedResult = await postBundle(f.app, bytes, { accountId: disconnected.id });
  assert.equal(disconnectedResult.statusCode, 400);
  assert.deepEqual(disconnectedResult.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: `silo account ${disconnected.id} is not connected`,
  });

  const unknown = await postBundle(f.app, bytes, { accountId: 'missing-account' });
  assert.equal(unknown.statusCode, 404);
  assert.deepEqual(unknown.json(), {
    statusCode: 404,
    error: 'Not Found',
    message: 'no such silo account: missing-account',
  });

  const blank = await postBundle(f.app, bytes, { accountId: '' });
  assert.equal(blank.statusCode, 400);
  assert.deepEqual(blank.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'accountId must be a non-empty string',
  });

  await f.pipeline.disconnectAccount(f.accountId);
  await f.pipeline.disconnectAccount(second.id);
  const none = await postBundle(f.app, bytes);
  assert.equal(none.statusCode, 400);
  assert.deepEqual(none.json(), {
    statusCode: 400,
    error: 'Bad Request',
    message: 'no connected Telegram account; connect one with `luigi connect telegram`',
  });
});

test('the route accepts only ZIP bodies and preserves domain and budget errors', async (t) => {
  const f = await fixture(t);
  for (const [contentType, payload] of [
    ['application/json', '{}'],
    ['text/plain', 'hello'],
    ['application/xml', '<x/>'],
  ] as const) {
    const response = await postBundle(f.app, Buffer.from(payload), {
      accountId: f.accountId,
      contentType,
    });
    assert.equal(response.statusCode, 415, contentType);
    const body = response.json() as { statusCode: number; error: string; message: string };
    assert.equal(body.statusCode, 415);
    assert.equal(body.error, 'Unsupported Media Type');
    assert.equal(typeof body.message, 'string');
  }
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);

  for (const name of [
    'not-a-zip',
    'incomplete-coverage',
    'avatar-unsupported-bytes',
    'channel-broadcast-raw-id-overflow',
    'channel-megagroup-raw-id-overflow',
  ]) {
    const bytes = invalidBytes(name);
    let expectedMessage = '';
    try {
      parseTelegramHistoryBundle(bytes);
      assert.fail(`${name} should be rejected by the bundle parser`);
    } catch (error) {
      assert.ok(error instanceof TelegramHistoryBundleError);
      assert.equal(error.statusCode, 400);
      expectedMessage = error.message;
    }
    const response = await postBundle(f.app, bytes, { accountId: f.accountId });
    assert.equal(response.statusCode, 400, name);
    assert.deepEqual(response.json(), {
      statusCode: 400,
      error: 'Bad Request',
      message: expectedMessage,
    });
  }
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);

  const overBudget = patchCentralSizes(fixtureBytes('bounded-private-channel'), [
    { name: 'manifest.json', uncompressedSize: MAX_MANIFEST + 1 },
  ]);
  const expansion = await postBundle(f.app, overBudget, { accountId: f.accountId });
  assert.equal(expansion.statusCode, 413);
  const expansionBody = expansion.json() as { statusCode: number; error: string; message: string };
  assert.equal(expansionBody.statusCode, 413);
  assert.equal(expansionBody.error, 'Payload Too Large');
  assert.match(expansionBody.message, /^telegram history bundle exceeds an archive budget: /);
  assert.ok(expansionBody.message.includes('archive-manifest-limit'));
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);

  const oversized = Buffer.alloc(MAX_COMPRESSED + 1);
  const tooLarge = await postBundle(f.app, oversized, { accountId: f.accountId });
  assert.equal(tooLarge.statusCode, 413);
  const tooLargeBody = tooLarge.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(tooLargeBody.statusCode, 413);
  assert.equal(tooLargeBody.error, 'Payload Too Large');
  assert.equal(typeof tooLargeBody.message, 'string');
  assert.ok(tooLargeBody.message.length > 0);
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);
});

test('authentication runs before body parsing and protects preview, read and commit', async (t) => {
  const f = await fixture(t);
  const unauthenticated = await postBundle(f.app, invalidBytes('not-a-zip'), {
    accountId: f.accountId,
    authorization: false,
  });
  assert.equal(unauthenticated.statusCode, 401);
  assert.deepEqual(unauthenticated.json(), {
    statusCode: 401,
    error: 'Unauthorized',
    message: 'unauthorized',
  });
  const wrongToken = await f.app.inject({
    method: 'POST',
    url: `/admin/api/telegram/imports?accountId=${encodeURIComponent(f.accountId)}`,
    headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/zip' },
    payload: invalidBytes('not-a-zip'),
  });
  assert.equal(wrongToken.statusCode, 401);

  const created = await postBundle(f.app, fixtureBytes('bounded-private-channel'), {
    accountId: f.accountId,
  });
  assert.equal(created.statusCode, 201);
  const location = `/admin/api/telegram/imports/${(created.json() as { id: string }).id}`;
  const read = await f.app.inject({ method: 'GET', url: location });
  assert.equal(read.statusCode, 401);
  const commit = await f.app.inject({ method: 'POST', url: `${location}/commits` });
  assert.equal(commit.statusCode, 401);
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);
});

test('commit applies blocked admission to new observations only, keeps existing records and preserves operator tombstones', async (t) => {
  const f = await fixture(t);
  const bytes = fixtureBytes('bounded-private-channel');
  const blockedEntry = {
    scope: 'telegram:channel:-1002000000011',
    authorIdentity: 'telegram:private:510000011',
  };
  await f.admin.addBlocklistEntry(blockedEntry);

  const blocked = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(blocked.statusCode, 201);
  const blockedPreview = blocked.json() as {
    id: string;
    summary: Record<string, unknown>;
  };
  assert.equal(bundleOf(blockedPreview.summary)['messages'], 2);
  assert.equal(bundleOf(blockedPreview.summary)['directComments'], 1);
  assert.deepEqual(outcomesOf(blockedPreview.summary), outcomes({
    ignored: 1,
    refusedBlocklist: 1,
    siloPosts: 1,
  }));
  const blockedCommit = await commitImport(
    f.app,
    `/admin/api/telegram/imports/${blockedPreview.id}`,
  );
  assert.equal(blockedCommit.statusCode, 200);
  assert.deepEqual(
    (blockedCommit.json() as { summary: unknown }).summary,
    blockedPreview.summary,
  );
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);
  assert.equal((await f.repo.listSiloPosts(f.accountId)).length, 1, 'channel post context is recorded');

  await f.admin.removeBlocklistEntry(blockedEntry);
  const first = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(first.statusCode, 201);
  const firstPreview = first.json() as { id: string; summary: Record<string, unknown> };
  assert.deepEqual(outcomesOf(firstPreview.summary), outcomes({
    new: 1,
    ignored: 1,
    siloPosts: 1,
    sourcePages: 1,
    targets: 2,
  }));
  const firstLocation = `/admin/api/telegram/imports/${firstPreview.id}`;
  const firstCommit = await commitImport(f.app, firstLocation);
  assert.equal(firstCommit.statusCode, 200);
  assert.deepEqual((firstCommit.json() as { summary: unknown }).summary, firstPreview.summary);
  const interactionsAfterFirst = await f.repo.listInteractions(f.accountId);
  assert.equal(interactionsAfterFirst.length, 1);
  const interaction = interactionsAfterFirst[0];
  assert.ok(interaction !== undefined);
  const page = await f.repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const targets = await f.repo.listTargets(page.id);
  assert.equal(targets.length, 2);

  await f.admin.addBlocklistEntry(blockedEntry);
  const repeated = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(repeated.statusCode, 201);
  const repeatedPreview = repeated.json() as { id: string; summary: Record<string, unknown> };
  assert.deepEqual(outcomesOf(repeatedPreview.summary), outcomes({
    unchanged: 1,
    ignored: 1,
    siloPosts: 1,
  }));
  const repeatedCommit = await commitImport(
    f.app,
    `/admin/api/telegram/imports/${repeatedPreview.id}`,
  );
  assert.equal(repeatedCommit.statusCode, 200);
  assert.deepEqual(
    (repeatedCommit.json() as { summary: unknown }).summary,
    repeatedPreview.summary,
  );
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 1);

  await f.repo.updateSourcePage({ ...page, state: 'tombstone', tombstoneCause: 'operator' });
  const tombstonedPage = await f.repo.getSourcePage(page.id);
  const tombstonedInteraction = await f.repo.getInteraction(interaction.id);
  const tombstonedTargets = await f.repo.listTargets(page.id);
  const afterTombstone = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(afterTombstone.statusCode, 201);
  const afterTombstonePreview = afterTombstone.json() as {
    id: string;
    summary: Record<string, unknown>;
  };
  assert.deepEqual(outcomesOf(afterTombstonePreview.summary), outcomes({
    unchanged: 1,
    ignored: 1,
    siloPosts: 1,
  }));
  const tombstoneCommit = await commitImport(
    f.app,
    `/admin/api/telegram/imports/${afterTombstonePreview.id}`,
  );
  assert.equal(tombstoneCommit.statusCode, 200);
  assert.deepEqual(
    (tombstoneCommit.json() as { summary: unknown }).summary,
    afterTombstonePreview.summary,
  );
  assert.deepEqual(await f.repo.getSourcePage(page.id), tombstonedPage);
  assert.deepEqual(await f.repo.getInteraction(interaction.id), tombstonedInteraction);
  assert.deepEqual(await f.repo.listTargets(page.id), tombstonedTargets);
});

test('admin API import records typed shared authors for channel and anonymous-supergroup comments with real profiles and imported avatars', async (t) => {
  const uploader = new FakeUploader();
  const f = await fixture(t, { avatarStorage: uploader });
  const created = await postBundle(f.app, fixtureBytes('complete-public-channel'), {
    accountId: f.accountId,
  });
  assert.equal(created.statusCode, 201);
  const preview = created.json() as { id: string; summary: Record<string, unknown> };
  assert.equal(bundleOf(preview.summary)['directComments'], 10);
  assert.deepEqual(outcomesOf(preview.summary), outcomes({
    new: 10,
    ignored: 4,
    siloPosts: 2,
    sourcePages: 10,
    targets: 26,
  }));
  const committed = await commitImport(f.app, `/admin/api/telegram/imports/${preview.id}`);
  assert.equal(committed.statusCode, 200);
  assert.deepEqual((committed.json() as { summary: unknown }).summary, preview.summary);

  const authors = await f.repo.listAuthors({ extensionId: TELEGRAM_EXTENSION_ID });
  assert.deepEqual(
    authors.map((author) => author.authorNativeId).sort(),
    [
      'channel:-1002000000001',
      'group:-2000000003',
      'private:510000001',
      'private:510000002',
      'private:510000003',
      'private:510000004',
      'private:510000005',
      'supergroup:-1002000000002',
    ],
    'every effective direct-comment sender kind creates its typed shared author',
  );
  const byNativeId = new Map(authors.map((author) => [author.authorNativeId, author] as const));
  const channelAuthor = byNativeId.get('channel:-1002000000001');
  const superAuthor = byNativeId.get('supergroup:-1002000000002');
  const groupAuthor = byNativeId.get('group:-2000000003');
  const ada = byNativeId.get('private:510000001');
  assert.ok(channelAuthor && superAuthor && groupAuthor && ada);
  assert.equal(channelAuthor.authorIdentity, 'telegram:channel:-1002000000001');
  assert.equal(channelAuthor.displayName, 'Synthetic Channel');
  assert.equal(channelAuthor.handle, '@synthetic_channel');
  assert.equal(channelAuthor.profileUrl, 'https://t.me/synthetic_channel');
  assert.equal(superAuthor.authorIdentity, 'telegram:supergroup:-1002000000002');
  assert.equal(superAuthor.displayName, 'Synthetic Discussion');
  assert.equal(superAuthor.handle, '@synthetic_discussion');
  assert.equal(superAuthor.profileUrl, 'https://t.me/synthetic_discussion');
  assert.equal(groupAuthor.authorIdentity, 'telegram:group:-2000000003');
  assert.equal(groupAuthor.displayName, 'Synthetic Basic Group');
  assert.equal(groupAuthor.handle, undefined);
  assert.equal(ada.authorIdentity, 'telegram:private:510000001');

  const interaction = async (id: number) => {
    const found = await f.repo.findInteractionBySiloItem(
      f.accountId,
      `comment:-1002000000002:${id}`,
    );
    assert.ok(found !== undefined, `comment ${id} is recorded`);
    return found;
  };
  const channelAuthored = await interaction(72);
  assert.equal(channelAuthored.authorIdentity, 'telegram:channel:-1002000000001');
  assert.equal(channelAuthored.authorId, channelAuthor.id);
  assert.equal(channelAuthored.authorDisplayName, 'Synthetic Channel');
  assert.equal(channelAuthored.authorHandle, '@synthetic_channel');
  assert.equal(channelAuthored.authorProfileUrl, 'https://t.me/synthetic_channel');
  const anonymousSupergroup = await interaction(74);
  assert.equal(anonymousSupergroup.authorIdentity, 'telegram:supergroup:-1002000000002');
  assert.equal(anonymousSupergroup.authorId, superAuthor.id);
  assert.equal(anonymousSupergroup.authorDisplayName, 'Synthetic Discussion');
  assert.equal(anonymousSupergroup.authorHandle, '@synthetic_discussion');
  assert.equal(anonymousSupergroup.authorProfileUrl, 'https://t.me/synthetic_discussion');
  const basicGroupAuthored = await interaction(79);
  assert.equal(basicGroupAuthored.authorIdentity, 'telegram:group:-2000000003');
  assert.equal(basicGroupAuthored.authorId, groupAuthor.id);
  assert.equal(basicGroupAuthored.authorDisplayName, 'Synthetic Basic Group');
  assert.equal((await interaction(71)).authorId, ada.id, 'repeated user comments share one author');
  assert.equal((await interaction(81)).authorId, ada.id);

  const deliveriesBefore = f.transport.requests.length;
  const summary = await f.pipeline.runAvatarJobs();
  assert.equal(summary.attempted, 4, 'the shared PNG bytes are uploaded once');
  assert.equal(summary.succeeded, 5);
  assert.equal(summary.failed, 0);
  assert.equal(uploader.uploads.length, 4, 'available imported avatars upload once per distinct byte set');
  const channelAfter = await f.repo.getAuthor(channelAuthor.id);
  const superAfter = await f.repo.getAuthor(superAuthor.id);
  assert.ok(channelAfter?.avatarUrl !== undefined);
  assert.ok(superAfter?.avatarUrl !== undefined);
  assert.equal(f.transport.requests.length, deliveriesBefore, 'avatar upload never redelivers imported Webmentions');

  const htmlFor = async (id: string) => {
    const page = await f.repo.findSourcePageByInteraction(id);
    assert.ok(page !== undefined);
    const rendered = await f.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    return rendered.html;
  };
  const channelHtml = await htmlFor(channelAuthored.id);
  assert.ok(channelHtml.includes('Synthetic Channel'));
  assert.ok(channelHtml.includes('<span class="p-nickname">@synthetic_channel</span>'));
  assert.ok(channelHtml.includes(`<img class="u-photo" src="${channelAfter.avatarUrl}" alt="">`));
  const superHtml = await htmlFor(anonymousSupergroup.id);
  assert.ok(superHtml.includes('Synthetic Discussion'));
  assert.ok(superHtml.includes('<span class="p-nickname">@synthetic_discussion</span>'));
  assert.ok(superHtml.includes(`<img class="u-photo" src="${superAfter.avatarUrl}" alt="">`));
  const adaAfter = await f.repo.getAuthor(ada.id);
  assert.ok(adaAfter?.avatarUrl !== undefined);
  for (const id of [71, 81]) {
    assert.ok(
      (await htmlFor((await interaction(id)).id)).includes(
        `<img class="u-photo" src="${adaAfter.avatarUrl}" alt="">`,
      ),
      `both live pages of the repeated user author receive its uploaded avatar (${id})`,
    );
  }
});

test('commit revalidates the bound account and refuses a preview whose account was disconnected', async (t) => {
  const f = await fixture(t);
  const created = await postBundle(f.app, fixtureBytes('bounded-private-channel'), {
    accountId: f.accountId,
  });
  assert.equal(created.statusCode, 201);
  const preview = created.json() as { id: string };
  await f.pipeline.disconnectAccount(f.accountId);
  const commit = await commitImport(f.app, `/admin/api/telegram/imports/${preview.id}`);
  assert.equal(commit.statusCode, 409);
  assert.deepEqual(commit.json(), {
    statusCode: 409,
    error: 'Conflict',
    message: `silo account ${f.accountId} for telegram import ${preview.id} is not connected`,
  });
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);
  assert.equal(f.transport.requests.length, 0);
});

test('preview and commit target counts follow the current active syndication mappings', async (t) => {
  const f = await fixture(t);
  const bytes = fixtureBytes('bounded-private-channel');
  const before = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(before.statusCode, 201);
  assert.equal(
    outcomesOf((before.json() as { summary: unknown }).summary)['targets'],
    2,
  );

  await f.pipeline.importSyndicationMappings([
    {
      siloCopyUrl: 'https://t.me/c/2000000012/91',
      ownSiteUrl: 'https://example.test/mapped/91',
    },
  ]);
  const mapped = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(mapped.statusCode, 201);
  const mappedPreview = mapped.json() as { id: string; summary: Record<string, unknown> };
  assert.deepEqual(outcomesOf(mappedPreview.summary), outcomes({
    new: 1,
    ignored: 1,
    siloPosts: 1,
    sourcePages: 1,
    targets: 3,
  }));
  const commit = await commitImport(f.app, `/admin/api/telegram/imports/${mappedPreview.id}`);
  assert.equal(commit.statusCode, 200);
  assert.deepEqual((commit.json() as { summary: unknown }).summary, mappedPreview.summary);
});

test('concurrent commits of one preview yield one success and one conflict', async (t) => {
  const f = await fixture(t);
  const created = await postBundle(f.app, fixtureBytes('bounded-private-channel'), {
    accountId: f.accountId,
  });
  assert.equal(created.statusCode, 201);
  const location = `/admin/api/telegram/imports/${(created.json() as { id: string }).id}`;
  const [first, second] = await Promise.all([
    commitImport(f.app, location),
    commitImport(f.app, location),
  ]);
  assert.deepEqual(
    [first.statusCode, second.statusCode].sort((left, right) => left - right),
    [200, 409],
  );
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 1);
});

test('history-import request shapes answer the standard validation envelope on the real service', async (t) => {
  const f = await fixture(t);
  const bytes = fixtureBytes('empty-complete-snapshot');
  const assertValidation = (
    response: Awaited<ReturnType<FastifyInstance['inject']>>,
    label: string,
  ): void => {
    assert.equal(response.statusCode, 400, `${label}: ${response.body}`);
    const body = response.json() as Record<string, unknown>;
    assert.equal(body['statusCode'], 400, label);
    assert.equal(body['error'], 'Bad Request', label);
    assert.equal(body['code'], 'FST_ERR_VALIDATION', label);
    assert.equal(typeof body['message'], 'string', label);
    assert.ok(Array.isArray(body['validation']) && body['validation'].length > 0, label);
  };
  const upload = (query: string) =>
    f.app.inject({
      method: 'POST',
      url: `/admin/api/telegram/imports${query}`,
      headers: { ...AUTH, 'content-type': 'application/zip' },
      payload: bytes,
    });

  for (const query of [
    `?accountId=${encodeURIComponent(f.accountId)}&accountId=${encodeURIComponent(f.accountId)}`,
    '?accountId=one&accountId=two',
    '?unexpected=1',
    `?accountId=${encodeURIComponent(f.accountId)}&unexpected=1`,
  ]) {
    assertValidation(await upload(query), `POST /api/telegram/imports${query}`);
  }
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);
  assert.equal(
    (await f.app.inject({ method: 'GET', url: '/admin/api/telegram/imports/missing', headers: AUTH }))
      .statusCode,
    404,
    'an invalid upload query creates no preview',
  );

  const created = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(created.statusCode, 201, created.body);
  const location = `/admin/api/telegram/imports/${(created.json() as { id: string }).id}`;
  for (const url of [
    `${location}?unexpected=1`,
    `${location}?accountId=${encodeURIComponent(f.accountId)}`,
    `${location}?importId=one&importId=two`,
    '/admin/api/telegram/imports/%20',
  ]) {
    assertValidation(
      await f.app.inject({ method: 'GET', url, headers: AUTH }),
      `GET ${url}`,
    );
  }

  for (const url of [
    `${location}/commits?unexpected=1`,
    `${location}/commits?accountId=${encodeURIComponent(f.accountId)}`,
    '/admin/api/telegram/imports/%20/commits',
  ]) {
    assertValidation(
      await f.app.inject({ method: 'POST', url, headers: AUTH }),
      `POST ${url}`,
    );
  }
  for (const payload of ['[]', 'null', '{"unexpected":true}', '{"importId":"one"}']) {
    assertValidation(
      await f.app.inject({
        method: 'POST',
        url: `${location}/commits`,
        headers: { ...AUTH, 'content-type': 'application/json' },
        payload,
      }),
      `POST ${location}/commits ${payload}`,
    );
  }

  const stillPreviewed = await f.app.inject({ method: 'GET', url: location, headers: AUTH });
  assert.equal(stillPreviewed.statusCode, 200, stillPreviewed.body);
  assert.equal((stillPreviewed.json() as { status: string }).status, 'previewed');
  assert.equal((await f.repo.listInteractions(f.accountId)).length, 0);

  const committed = await f.app.inject({
    method: 'POST',
    url: `${location}/commits`,
    headers: { ...AUTH, 'content-type': 'application/json' },
    payload: '{}',
  });
  assert.equal(committed.statusCode, 200, committed.body);
  assert.equal((committed.json() as { status: string }).status, 'committed');
});

interface CentralPatch {
  readonly name: string;
  readonly uncompressedSize: number;
}

/** Patch only central-directory declared sizes so budget checks can be exercised cheaply. */
function patchCentralSizes(zip: Uint8Array, patches: readonly CentralPatch[]): Buffer {
  const bytes = Buffer.from(zip);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  const minimum = Math.max(0, bytes.length - 22 - 0xffff);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  assert.ok(end >= 0, 'zip has an EOCD');
  const total = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  const remaining = [...patches];
  for (let index = 0; index < total; index += 1) {
    assert.equal(view.getUint32(offset, true), 0x02014b50);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const match = remaining.findIndex((patch) => patch.name === name);
    if (match !== -1) {
      const patch = remaining.splice(match, 1)[0];
      assert.ok(patch !== undefined);
      view.setUint32(offset + 24, patch.uncompressedSize, true);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  assert.deepEqual(remaining, [], 'every central patch matched an entry');
  return bytes;
}

test('history import commit reclassifies against the current mappings after the preview', async (t) => {
  const f = await fixture(t);
  const bytes = fixtureBytes('bounded-private-channel');
  const created = await postBundle(f.app, bytes, { accountId: f.accountId });
  assert.equal(created.statusCode, 201);
  const preview = created.json() as {
    id: string;
    summary: Record<string, unknown>;
  };
  assert.deepEqual(outcomesOf(preview.summary), outcomes({
    new: 1,
    ignored: 1,
    siloPosts: 1,
    sourcePages: 1,
    targets: 2,
  }));

  // The preview's snapshot is not a frozen write plan: a mapping claimed after
  // the preview adds its own-site target when the same preview is committed.
  await f.pipeline.importSyndicationMappings([
    {
      siloCopyUrl: 'https://t.me/c/2000000012/91',
      ownSiteUrl: 'https://example.test/mapped/91',
    },
  ]);
  const committed = await commitImport(
    f.app,
    `/admin/api/telegram/imports/${preview.id}`,
  );
  assert.equal(committed.statusCode, 200, committed.body);
  assert.deepEqual((committed.json() as { summary: unknown }).summary, {
    outcomes: outcomes({
      new: 1,
      ignored: 1,
      siloPosts: 1,
      sourcePages: 1,
      targets: 3,
    }),
    bundle: bundleOf(preview.summary),
  });
});
