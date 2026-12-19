import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mf2 } from 'microformats-parser';

import { parseConfiguration } from '../config/configuration.ts';
import type { Configuration } from '../config/configuration.ts';
import { isLoopbackAddress } from '../core/address-guard.ts';
import type { AvatarUploader, AvatarUploadInput } from '../core/avatar-storage.ts';
import { IMMUTABLE_AVATAR_CACHE_CONTROL } from '../core/avatar-storage.ts';
import { inspectAvatarImage } from '../core/avatar.ts';
import { ENCRYPTION_KEY_ENV } from '../core/credential-cipher.ts';
import { Pipeline } from '../core/pipeline.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import {
  TEST_ENCRYPTION_KEY,
  countingIds,
  item,
  link,
  testCredentialCipher,
} from '../fixtures/harness.ts';
import { jpegBytes, pngBytes } from '../fixtures/avatar-images.ts';
import { startConnectProxy } from '../fixtures/connect-proxy.ts';
import {
  always,
  byPath,
  htmlWithLink,
  startServer,
  type LocalServer,
  type RecordedRequest,
} from '../fixtures/local-server.ts';
import { CollectingLogger, FakeClock, ScriptedTransport, stubFetch } from '../fixtures/test-doubles.ts';
import { SqliteRepository } from '../repository/sqlite.ts';
import { startConfiguredService, startService, type ConfiguredService } from './service.ts';

const AWS_ENV = {
  AWS_ACCESS_KEY_ID: 'AKIATESTEXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'SECRETTESTEXAMPLE',
  AWS_SESSION_TOKEN: 'TOKEN-TEST-EXAMPLE-VALUE',
} as const;

const KEY_ENV = { [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY };
const PANEL = 'https://cdn.example/avatars-cdn';

interface HeldResponse {
  readonly request: RecordedRequest;
  respond(status: number, body?: string, headers?: Record<string, string>): void;
}

interface FakeS3 {
  readonly server: LocalServer;
  readonly held: HeldResponse[];
}

/** A fake S3 endpoint that holds every response until the test releases it. */
async function startHeldS3(): Promise<FakeS3> {
  const held: HeldResponse[] = [];
  const server = await startServer((request, response) => {
    held.push({
      request,
      respond(status, body = '', headers = {}) {
        response.writeHead(status, headers);
        response.end(body);
      },
    });
  });
  return { server, held };
}

/** A fake S3 endpoint whose responder is driven directly by the test. */
function startFakeS3(
  responder: (request: RecordedRequest, response: Parameters<Parameters<typeof startServer>[0]>[1]) => void,
): Promise<LocalServer> {
  return startServer((request, response) => responder(request, response));
}

function tempDir(_t: TestContext, prefix = 'luigi-avatar-service-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function removeOnExit(t: TestContext, directory: string): void {
  t.after(() => rmSync(directory, { recursive: true, force: true }));
}

function configuration(
  dataDirectory: string,
  overrides: Record<string, unknown> = {},
  env: Record<string, string | undefined> = AWS_ENV,
): Configuration {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      adminToken: 'management-secret',
      ...overrides,
    }),
    { env },
  );
}

function fakeRegistry(extension: ReturnType<typeof fakeExtension>): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  registry.register(extension);
  return registry;
}

interface Waiter {
  readonly promise: Promise<void>;
  cancel(): void;
}

function waitFor(
  predicate: () => Promise<boolean> | boolean,
  what: string,
  timeoutMs = 8_000,
): Waiter {
  let cancelled = false;
  const promise = (async () => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (cancelled) return;
      if (await predicate()) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
    }
  })();
  return { promise, cancel: () => (cancelled = true) };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function seedAccount(dataDirectory: string): Promise<void> {
  const repo = new SqliteRepository({ dataDirectory });
  try {
    const registry = new ExtensionRegistry();
    registry.register(fakeExtension({ id: 'fake' }));
    const pipeline = new Pipeline({
      repo,
      registry,
      transport: new ScriptedTransport(),
      baseUrl: 'https://public.example',
      ownSites: ['own.example'],
      credentialCipher: testCredentialCipher(),
      mintOpaqueId: countingIds('seed-page'),
      fetch: stubFetch(),
    });
    await pipeline.connectAccount({ extensionId: 'fake', credential: 'a-credential' });
  } finally {
    await repo.close();
  }
}

function avatarItem(options: {
  id?: string;
  bytes?: Uint8Array;
  linkUrl?: string;
  declaredMediaType?: string;
} = {}) {
  const bytes = options.bytes ?? jpegBytes(21);
  return item({
    id: options.id ?? 'avatar-comment-1',
    classified: 'in-reply-to',
    body: 'What a lovely post.',
    links: [link(options.linkUrl ?? 'https://own.example/post/1')],
    profile: {
      displayName: 'Bob B.',
      handle: '@bob@fake.example',
      profileUrl: 'https://fake.example/@bob',
      avatar: {
        kind: 'bytes',
        bytes,
        mediaType: options.declaredMediaType ?? 'image/jpeg',
      },
    },
  });
}

async function waitForStoredAvatar(service: ConfiguredService, itemId = 'avatar-comment-1'): Promise<string> {
  let url: string | undefined;
  const waiter = waitFor(async () => {
    const accounts = await service.repository.listSiloAccounts();
    for (const account of accounts) {
      const interaction = await service.repository.findInteractionBySiloItem(account.id, itemId);
      if (interaction?.authorAvatarUrl !== undefined) {
        url = interaction.authorAvatarUrl;
        return true;
      }
    }
    return false;
  }, 'the stored avatar URL');
  await waiter.promise;
  assert.ok(url !== undefined);
  return url;
}

function pathOf(request: RecordedRequest): string {
  return new URL(request.path, 'http://fake.example').pathname;
}

test('the service loads avatarStorage without probing storage; the real SDK PUT reaches the fake S3 with signed headers and the exact body, and the page updates without redelivery', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);

  const s3 = await startHeldS3();
  t.after(() => s3.server.close());
  const bytes = jpegBytes(21);
  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  const expectedUrl = `${PANEL}/avatars/${inspection.avatar.contentHash}.jpg`;

  const extension = fakeExtension({ id: 'fake', items: [avatarItem({ bytes })] });
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const config = configuration(dataDirectory, {
    avatarStorage: {
      endpoint: s3.server.origin,
      bucket: 'bucket-name',
      publicBaseUrl: `${PANEL}/`,
      forcePathStyle: true,
    },
  });

  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(extension),
    transport,
    logger,
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
    deliveryIntervalMs: 20,
    avatarIdleSleepMs: 20,
  });
  t.after(() => service.stop());
  assert.ok(service.avatarWorker !== undefined);
  assert.equal(s3.server.requests.length, 0, 'startup performed no connectivity probe');

  // The fake S3 holds the upload answer: the Webmention must already have been delivered.
  const first = waitFor(
    () => transport.requests.length === 1 && s3.held.length === 1,
    'delivery and the SDK PUT to start while the upload is unanswered',
  );
  await first.promise;
  assert.equal(transport.requests.length, 1, 'the Webmention was delivered without waiting for the avatar upload');
  assert.equal(transport.requests[0]?.target, 'https://own.example/post/1');

  const account = (await service.repository.listSiloAccounts())[0]!;
  const interaction = await service.repository.findInteractionBySiloItem(account.id, 'avatar-comment-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorAvatarUrl, undefined, 'the avatar URL is absent while the upload is pending');
  assert.equal(interaction.avatarVersion, 1);
  const pendingJob = await service.repository.getAvatarJob(interaction.id);
  assert.ok(pendingJob !== undefined);
  assert.equal(pendingJob.mode, 'upload');
  assert.equal(pendingJob.snapshotVersion, 1);
  assert.equal(pendingJob.attempts, 0);
  assert.equal(pendingJob.contentHash, inspection.avatar.contentHash);
  assert.deepEqual(Buffer.from(pendingJob.bytes ?? []), Buffer.from(bytes));

  const put = s3.held[0]!.request;
  assert.equal(put.method, 'PUT');
  assert.equal(pathOf(put), `/bucket-name/avatars/${inspection.avatar.contentHash}.jpg`);
  assert.equal(put.headers['content-type'], 'image/jpeg');
  assert.equal(put.headers['cache-control'], IMMUTABLE_AVATAR_CACHE_CONTROL);
  assert.equal(put.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(put.headers['content-length'], String(bytes.byteLength));
  assert.equal(put.headers['x-amz-security-token'], AWS_ENV.AWS_SESSION_TOKEN);
  assert.equal(put.headers['x-amz-content-sha256'], createHash('sha256').update(bytes).digest('hex'));
  const authorization = String(put.headers['authorization'] ?? '');
  assert.match(authorization, /^AWS4-HMAC-SHA256 /);
  assert.ok(authorization.includes(`Credential=${AWS_ENV.AWS_ACCESS_KEY_ID}/`));
  assert.ok(authorization.includes('/auto/s3/aws4_request'));
  assert.match(authorization, /SignedHeaders=[a-z0-9;-]+/);
  assert.match(authorization, /Signature=[0-9a-f]{64}/);
  assert.match(String(put.headers['x-amz-date'] ?? ''), /^\d{8}T\d{6}Z$/);
  assert.equal(put.headers['x-amz-decoded-content-length'], undefined, 'no aws-chunked checksum encoding');
  assert.equal(put.headers['content-encoding'], undefined);
  assert.equal(put.headers['transfer-encoding'], undefined);
  assert.equal(
    Object.keys(put.headers).some((name) => name.startsWith('x-amz-checksum-') || name.startsWith('x-amz-sdk-checksum')),
    false,
    'WHEN_REQUIRED adds no checksum headers to a plain PutObject',
  );
  assert.deepEqual(put.bodyBytes, Buffer.from(bytes));

  const page = await service.repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const before = await service.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(before !== undefined);
  assert.equal(before.html.includes('<img'), false);
  assert.ok(before.html.includes('Bob B.'), 'profile text renders while the avatar is pending');

  s3.held[0]!.respond(200);
  const storedUrl = await waitForStoredAvatar(service);
  assert.equal(storedUrl, expectedUrl);
  const done = waitFor(
    async () => (await service.repository.getAvatarJob(interaction.id)) === undefined,
    'the completed avatar job to be deleted',
  );
  await done.promise;

  const after = await service.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.notEqual(after.etag, before.etag, 'the avatar refresh changed the page ETag');
  assert.ok(after.html.includes(`<img class="u-photo" src="${expectedUrl}" alt="">`));
  const parsed = mf2(after.html, { baseUrl: after.sourceUrl });
  const author = parsed.items[0]?.properties['author']?.[0] as
    | { properties?: Record<string, unknown[]> }
    | undefined;
  assert.deepEqual(author?.properties?.['photo'], [expectedUrl]);
  assert.deepEqual(author?.properties?.['name'], ['Bob B.']);

  assert.equal(transport.requests.length, 1, 'upload success did not resend the Webmention');
  const targets = await service.repository.listTargets(page.id);
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(targets[0]?.attempts, 1);

  // Logs carry lifecycle fields and none of the plaintext credentials.
  const messages = logger.messages();
  for (const message of ['avatar job enqueued', 'avatar upload attempted', 'avatar upload recovered']) {
    assert.ok(messages.includes(message), `logged ${message}`);
  }
  const allLogs = JSON.stringify(logger.entries);
  for (const secret of [AWS_ENV.AWS_ACCESS_KEY_ID, AWS_ENV.AWS_SECRET_ACCESS_KEY, AWS_ENV.AWS_SESSION_TOKEN]) {
    assert.equal(allLogs.includes(secret), false, 'credentials never appear in logs');
  }
  assert.equal(/authorization\s*[:=]\s*AWS4/i.test(allLogs), false, 'no authorization header value in logs');
  assert.equal(allLogs.includes('AKIATESTEXAMPLE'), false);
  assert.equal(allLogs.includes('SECRETTESTEXAMPLE'), false);
  await service.stop();
  removeOnExit(t, directory);
});

test('virtual-host style addresses the bucket in the host and omits the session token header when none is configured', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);

  const s3 = await startFakeS3((_request, response) => {
    response.writeHead(200);
    response.end();
  });
  t.after(() => s3.close());
  const port = new URL(s3.origin).port;
  const bytes = pngBytes(31);
  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  const environment = {
    AWS_ACCESS_KEY_ID: AWS_ENV.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: AWS_ENV.AWS_SECRET_ACCESS_KEY,
  };
  const config = configuration(
    dataDirectory,
    {
      avatarStorage: {
        endpoint: `http://localhost:${port}`,
        bucket: 'bucket-name',
        publicBaseUrl: 'https://cdn.example',
        forcePathStyle: false,
        region: 'us-east-1',
        keyPrefix: 'media/',
      },
    },
    environment,
  );
  assert.equal(config.avatarStorage?.credentials.sessionToken, undefined);

  const extension = fakeExtension({ id: 'fake', items: [avatarItem({ bytes, declaredMediaType: 'image/png' })] });
  const transport = new ScriptedTransport();
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(extension),
    transport,
    logger: new CollectingLogger(),
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
    deliveryIntervalMs: 20,
    avatarIdleSleepMs: 20,
  });
  t.after(() => service.stop());

  const storedUrl = await waitForStoredAvatar(service);
  assert.equal(storedUrl, `https://cdn.example/media/${inspection.avatar.contentHash}.png`);
  const sent = s3.seen('PUT')[0];
  assert.ok(sent !== undefined);
  assert.equal(sent.headers['host'], `bucket-name.localhost:${port}`);
  assert.equal(pathOf(sent), `/media/${inspection.avatar.contentHash}.png`);
  assert.equal(sent.headers['x-amz-security-token'], undefined);
  assert.ok((sent.headers['authorization'] ?? '').includes('/us-east-1/s3/aws4_request'));
  assert.equal(transport.requests.length, 1);
  await service.stop();
  removeOnExit(t, directory);
});

test('the background loop retries a failed upload after the 5s backoff, logs sanitized S3 details, and succeeds without redelivery', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);

  const s3 = await startFakeS3((_request, response) => {
    if (s3.seen('PUT').length === 1) {
      response.writeHead(500, { 'content-type': 'application/xml' });
      response.end(
        '<Error><Code>InternalError</Code><Message>temporary blip</Message><RequestId>req-1</RequestId></Error>',
      );
      return;
    }
    response.writeHead(200);
    response.end();
  });
  t.after(() => s3.close());

  const bytes = jpegBytes(41);
  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const initialNow = clock.now().getTime();
  const extension = fakeExtension({ id: 'fake', items: [avatarItem({ bytes })] });
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const config = configuration(dataDirectory, {
    avatarStorage: {
      endpoint: s3.origin,
      bucket: 'bucket-name',
      publicBaseUrl: PANEL,
      forcePathStyle: true,
    },
  });
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(extension),
    transport,
    logger,
    clock,
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
    deliveryIntervalMs: 20,
    avatarIdleSleepMs: 20,
  });
  t.after(() => service.stop());

  const account = (await service.repository.listSiloAccounts())[0]!;
  const failedWaiter = waitFor(async () => {
    const interaction = await service.repository.findInteractionBySiloItem(account.id, 'avatar-comment-1');
    if (interaction === undefined) return false;
    const job = await service.repository.getAvatarJob(interaction.id);
    return job !== undefined && job.attempts === 1;
  }, 'the first upload attempt to fail and persist its backoff');
  await failedWaiter.promise;

  const interaction = await service.repository.findInteractionBySiloItem(account.id, 'avatar-comment-1');
  assert.ok(interaction !== undefined);
  const job = await service.repository.getAvatarJob(interaction.id);
  assert.ok(job !== undefined);
  assert.equal(job.attempts, 1);
  assert.match(job.lastError ?? '', /InternalError/);
  assert.match(job.lastError ?? '', /temporary blip/);
  assert.match(job.lastError ?? '', /500/);
  assert.equal(job.nextAttemptAt.getTime() - clock.now().getTime(), 5_000);
  assert.equal(interaction.authorAvatarUrl, undefined);

  // One HTTP attempt per job attempt: the SDK must not have retried on its own.
  await sleep(120);
  assert.equal(s3.seen('PUT').length, 1, 'the failed job made exactly one HTTP attempt');
  assert.equal(transport.requests.length, 1);

  clock.advance(5_000);
  const storedUrl = await waitForStoredAvatar(service);
  assert.equal(storedUrl, `${PANEL}/avatars/${inspection.avatar.contentHash}.jpg`);
  assert.equal(s3.seen('PUT').length, 2);
  const done = waitFor(
    async () => (await service.repository.getAvatarJob(interaction.id)) === undefined,
    'the retried job to be deleted',
  );
  await done.promise;
  assert.equal(transport.requests.length, 1, 'the retry did not resend the Webmention');

  const failedLog = logger.entries.find((entry) => entry.message === 'avatar upload failed');
  assert.ok(failedLog !== undefined);
  const data = failedLog.data as Record<string, unknown>;
  assert.equal(data['status'], 500);
  assert.equal(data['code'], 'InternalError');
  assert.equal(data['attempt'], 1);
  assert.match(String(data['error']), /temporary blip/);
  assert.equal(data['nextAttemptAt'], new Date(initialNow + 5_000).toISOString());
  const recovered = logger.entries.find((entry) => entry.message === 'avatar upload recovered');
  assert.ok(recovered !== undefined);
  assert.equal((recovered.data as Record<string, unknown>)['attempt'], 2);
  const allLogs = JSON.stringify(logger.entries);
  for (const secret of [AWS_ENV.AWS_ACCESS_KEY_ID, AWS_ENV.AWS_SECRET_ACCESS_KEY, AWS_ENV.AWS_SESSION_TOKEN]) {
    assert.equal(allLogs.includes(secret), false);
  }
  assert.equal(allLogs.includes('AWS4-HMAC'), false);
  await service.stop();
  removeOnExit(t, directory);
});

test('a due avatar job persisted in SQLite resumes on service start without a new poll', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const bytes = jpegBytes(51);
  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;

  const uploads: AvatarUploadInput[] = [];
  const seedUploader: AvatarUploader = {
    upload: async (input) => {
      uploads.push(input);
      return { url: `https://cdn.example/avatars/${input.key}` };
    },
    publicUrl: (key) => `https://cdn.example/avatars/${key}`,
  };
  const seedRegistry = new ExtensionRegistry();
  seedRegistry.register(fakeExtension({ id: 'fake', items: [avatarItem({ id: 'persisted-comment', bytes })] }));
  const seedRepo = new SqliteRepository({ dataDirectory, clock });
  let accountId: string;
  try {
    const seedPipeline = new Pipeline({
      repo: seedRepo,
      registry: seedRegistry,
      transport: new ScriptedTransport(),
      baseUrl: 'https://public.example',
      ownSites: ['own.example'],
      credentialCipher: testCredentialCipher(),
      clock,
      mintOpaqueId: countingIds('seed-page'),
      fetch: stubFetch(),
      avatarStorage: seedUploader,
    });
    const account = await seedPipeline.connectAccount({ extensionId: 'fake', credential: 'a-credential' });
    accountId = account.id;
    // Keep the poll scheduler away: this boot only proves the avatar loop resumes the persisted job.
    await seedRepo.updateSiloAccount({ ...account, nextPollAt: new Date(clock.now().getTime() + 3_600_000) });
    await seedPipeline.recordPoll(account.id);
    const interaction = await seedRepo.findInteractionBySiloItem(account.id, 'persisted-comment');
    assert.ok(interaction !== undefined);
    assert.ok((await seedRepo.getAvatarJob(interaction.id)) !== undefined, 'the job is persisted by the first boot');
    assert.equal(uploads.length, 0, 'the first boot never ran the upload worker');
  } finally {
    await seedRepo.close();
  }

  const s3 = await startFakeS3((_request, response) => {
    response.writeHead(200);
    response.end();
  });
  t.after(() => s3.close());
  const serviceExtension = fakeExtension({ id: 'fake', items: [] });
  const config = configuration(dataDirectory, {
    avatarStorage: {
      endpoint: s3.origin,
      bucket: 'bucket-name',
      publicBaseUrl: PANEL,
      forcePathStyle: true,
    },
  });
  const restartedClock = new FakeClock('2026-01-01T00:00:00.000Z');
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(serviceExtension),
    transport: new ScriptedTransport(),
    logger: new CollectingLogger(),
    clock: restartedClock,
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
    deliveryIntervalMs: 20,
    avatarIdleSleepMs: 20,
  });
  t.after(() => service.stop());

  const storedUrl = await waitForStoredAvatar(service, 'persisted-comment');
  assert.equal(storedUrl, `${PANEL}/avatars/${inspection.avatar.contentHash}.jpg`);
  assert.equal(s3.seen('PUT').length, 1);
  assert.equal(serviceExtension.log.methods().includes('fetchItems'), false, 'the avatar resumed without a new poll');
  const after = await service.repository.findInteractionBySiloItem(accountId, 'persisted-comment');
  assert.equal(after?.authorAvatarUrl, storedUrl);
  assert.equal(await service.repository.getAvatarJob(after!.id), undefined);
  const accountAfter = await service.repository.getSiloAccount(accountId);
  assert.equal(
    accountAfter?.nextPollAt?.getTime(),
    clock.now().getTime() + 3_600_000,
    'the scheduled poll time was not consumed by the avatar pass',
  );
  await service.stop();
  removeOnExit(t, directory);
});

test('outboundProxy carries the S3 PUT through CONNECT while Webmention delivery stays direct', async (t) => {
  const receiver = await startServer(
    byPath({
      '/post/1': always(200, htmlWithLink('/webmention')),
      '/webmention': always(201, ''),
    }),
  );
  t.after(() => receiver.close());
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);
  const ownDomain = new URL(receiver.origin).hostname;

  const s3Target = await startFakeS3((_request, response) => {
    response.writeHead(200);
    response.end();
  });
  t.after(() => s3Target.close());
  const s3Port = Number(new URL(s3Target.origin).port);
  const proxy = await startConnectProxy({
    route: (authority) =>
      authority === `s3.example.test:${s3Port}` ? { host: '127.0.0.1', port: s3Port } : undefined,
  });
  t.after(() => proxy.close());

  const bytes = pngBytes(61);
  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  const extension = fakeExtension({
    id: 'fake',
    items: [
      avatarItem({
        id: 'proxied-avatar',
        bytes,
        declaredMediaType: 'image/png',
        linkUrl: `${receiver.origin}/post/1`,
      }),
    ],
  });
  const config = configuration(dataDirectory, {
    ownSites: [ownDomain],
    outboundProxy: proxy.url,
    avatarStorage: {
      endpoint: `http://s3.example.test:${s3Port}`,
      bucket: 'bucket-name',
      publicBaseUrl: 'https://cdn.example/proxy-avatars',
      forcePathStyle: true,
    },
  });
  const logger = new CollectingLogger();
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(extension),
    logger,
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 3_000,
    deliveryIntervalMs: 20,
    avatarIdleSleepMs: 20,
  });
  t.after(() => service.stop());

  const delivered = waitFor(() => receiver.seen('POST', '/webmention').length > 0, 'direct Webmention delivery');
  await delivered.promise;
  const storedUrl = await waitForStoredAvatar(service, 'proxied-avatar');
  assert.equal(storedUrl, `https://cdn.example/proxy-avatars/avatars/${inspection.avatar.contentHash}.png`);

  assert.equal(receiver.seen('POST', '/webmention').length, 1);
  assert.ok(receiver.seen('GET', '/post/1').length >= 1, 'own-site discovery stayed on the direct guarded client');
  const s3Put = s3Target.seen('PUT')[0];
  assert.ok(s3Put !== undefined);
  assert.equal(s3Put.headers['host'], `s3.example.test:${s3Port}`);
  assert.equal(pathOf(s3Put), `/bucket-name/avatars/${inspection.avatar.contentHash}.png`);
  assert.deepEqual(s3Put.bodyBytes, Buffer.from(bytes));

  const authorities = proxy.connects.map((entry) => entry.authority);
  assert.deepEqual(authorities, [`s3.example.test:${s3Port}`], 'only the S3 PUT used the tunnel');
  assert.equal(
    authorities.some((authority) => authority.startsWith(ownDomain) || authority.startsWith('127.0.0.1')),
    false,
    'no Webmention or discovery traffic went through the proxy',
  );
  await service.stop();
  removeOnExit(t, directory);
});

test('startConfiguredService passes environment credentials to avatarStorage and names a missing AWS variable', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);
  const s3 = await startFakeS3((_request, response) => {
    response.writeHead(200);
    response.end();
  });
  t.after(() => s3.close());
  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      adminToken: 'management-secret',
      avatarStorage: {
        endpoint: s3.origin,
        bucket: 'bucket-name',
        publicBaseUrl: PANEL,
        forcePathStyle: true,
      },
    }),
    'utf8',
  );

  await assert.rejects(
    () =>
      startConfiguredService({
        configPath,
        env: KEY_ENV,
        registry: fakeRegistry(fakeExtension({ id: 'fake', items: [] })),
        transport: new ScriptedTransport(),
        logger: new CollectingLogger(),
      }),
    (error: unknown) =>
      error instanceof Error &&
      error.name === 'ConfigurationError' &&
      error.message.includes('AWS_ACCESS_KEY_ID'),
  );
  await assert.rejects(
    () =>
      startConfiguredService({
        configPath,
        env: { ...KEY_ENV, AWS_ACCESS_KEY_ID: 'AKIATESTEXAMPLE' },
        registry: fakeRegistry(fakeExtension({ id: 'fake', items: [] })),
        transport: new ScriptedTransport(),
        logger: new CollectingLogger(),
      }),
    (error: unknown) =>
      error instanceof Error &&
      error.name === 'ConfigurationError' &&
      error.message.includes('AWS_SECRET_ACCESS_KEY'),
  );

  const bytes = jpegBytes(71);
  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  const extension = fakeExtension({ id: 'fake', items: [avatarItem({ id: 'configured-avatar', bytes })] });
  const service = await startConfiguredService({
    configPath,
    env: { ...KEY_ENV, ...AWS_ENV },
    registry: fakeRegistry(extension),
    transport: new ScriptedTransport(),
    logger: new CollectingLogger(),
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
    deliveryIntervalMs: 20,
    avatarIdleSleepMs: 20,
  });
  t.after(() => service.stop());
  const storedUrl = await waitForStoredAvatar(service, 'configured-avatar');
  assert.equal(storedUrl, `${PANEL}/avatars/${inspection.avatar.contentHash}.jpg`);
  const put = s3.seen('PUT')[0];
  assert.ok(put !== undefined);
  assert.ok((put.headers['authorization'] ?? '').includes(`Credential=${AWS_ENV.AWS_ACCESS_KEY_ID}/`));
  assert.equal(put.headers['x-amz-security-token'], AWS_ENV.AWS_SESSION_TOKEN);
  await service.stop();
  removeOnExit(t, directory);
});

test('startConfiguredService uses credentials from avatarStorage.credentials without AWS environment variables', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);
  const s3 = await startFakeS3((_request, response) => {
    response.writeHead(200);
    response.end();
  });
  t.after(() => s3.close());
  const fileCredentials = {
    accessKeyId: 'AKIAFILECREDENTIAL',
    secretAccessKey: 'SECRETFILECREDENTIAL',
    sessionToken: 'SESSIONFILECREDENTIAL',
  };
  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      adminToken: 'management-secret',
      avatarStorage: {
        endpoint: s3.origin,
        bucket: 'bucket-name',
        publicBaseUrl: PANEL,
        forcePathStyle: true,
        credentials: fileCredentials,
      },
    }),
    'utf8',
  );

  const bytes = jpegBytes(72);
  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  const logger = new CollectingLogger();
  const service = await startConfiguredService({
    configPath,
    env: KEY_ENV,
    registry: fakeRegistry(fakeExtension({ id: 'fake', items: [avatarItem({ id: 'file-credential-avatar', bytes })] })),
    transport: new ScriptedTransport(),
    logger,
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
    deliveryIntervalMs: 20,
    avatarIdleSleepMs: 20,
  });
  t.after(() => service.stop());

  const storedUrl = await waitForStoredAvatar(service, 'file-credential-avatar');
  assert.equal(storedUrl, `${PANEL}/avatars/${inspection.avatar.contentHash}.jpg`);
  const put = s3.seen('PUT')[0];
  assert.ok(put !== undefined);
  assert.ok(
    (put.headers['authorization'] ?? '').includes(`Credential=${fileCredentials.accessKeyId}/`),
  );
  assert.equal(put.headers['x-amz-security-token'], fileCredentials.sessionToken);
  for (const secret of [fileCredentials.accessKeyId, fileCredentials.secretAccessKey, fileCredentials.sessionToken]) {
    assert.equal(JSON.stringify(logger.entries).includes(secret), false);
  }
  await service.stop();
  removeOnExit(t, directory);
});

test('a service with avatarStorage accepts an unreachable endpoint at startup and serves without probing storage', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  const config = configuration(dataDirectory, {
    avatarStorage: {
      endpoint: 'http://127.0.0.1:1',
      bucket: 'bucket-name',
      publicBaseUrl: PANEL,
    },
  });
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(fakeExtension({ id: 'fake', items: [] })),
    transport: new ScriptedTransport(),
    logger: new CollectingLogger(),
    deliveryIntervalMs: 20,
    avatarIdleSleepMs: 20,
  });
  t.after(() => service.stop());
  assert.equal((await fetch(`http://127.0.0.1:${service.address.port}/i/unknown`)).status, 404);
  assert.equal(await service.repository.listSiloAccounts().then((accounts) => accounts.length), 0);
  await service.stop();
  removeOnExit(t, directory);
});

test('without avatarStorage the service renders profile text, omits avatars, and creates no avatar jobs', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);
  const extension = fakeExtension({ id: 'fake', items: [avatarItem({ id: 'no-storage-avatar', bytes: jpegBytes(81) })] });
  const transport = new ScriptedTransport();
  const service = await startService({
    config: configuration(dataDirectory),
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(extension),
    transport,
    logger: new CollectingLogger(),
    deliveryIntervalMs: 20,
  });
  t.after(() => service.stop());
  assert.equal(service.avatarWorker, undefined);
  const delivered = waitFor(() => transport.requests.length === 1, 'delivery without avatar storage');
  await delivered.promise;
  const account = (await service.repository.listSiloAccounts())[0]!;
  const interaction = await service.repository.findInteractionBySiloItem(account.id, 'no-storage-avatar');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.authorAvatarUrl, undefined);
  assert.equal(interaction.avatarVersion, 0);
  assert.equal(await service.repository.getAvatarJob(interaction.id), undefined);
  const page = await service.repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Bob B.'));
  assert.ok(rendered.html.includes('@bob@fake.example'));
  assert.equal(rendered.html.includes('<img'), false);
  assert.equal(rendered.html.includes('u-photo'), false);
  await service.stop();
  removeOnExit(t, directory);
});

test('the service gives the download worker the registry, cipher, injected fetch and logger, so a descriptor downloads, uploads through S3 and renders without redelivery', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);

  const s3 = await startFakeS3((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/xml' });
    response.end('');
  });
  t.after(() => s3.close());
  const bytes = jpegBytes(71);
  const inspection = inspectAvatarImage(bytes);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  const expectedUrl = `${PANEL}/avatars/${inspection.avatar.contentHash}.jpg`;
  const descriptor = 'https://silo.example/avatars/bob.png';
  const injectedFetch = (async () => new Response('', { status: 500 })) as typeof globalThis.fetch;
  const calls: {
    readonly ctxFetch: typeof globalThis.fetch;
    readonly identity: string;
    readonly authorIdentity: string;
    readonly descriptor: string;
    readonly credential: string;
    readonly signal: AbortSignal;
    readonly logger: unknown;
  }[] = [];
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'descriptor-comment-1',
        classified: 'in-reply-to',
        body: 'A reply whose avatar downloads later.',
        links: [link('https://own.example/post/1')],
        profile: {
          displayName: 'Bob B.',
          handle: '@bob@fake.example',
          profileUrl: 'https://fake.example/@bob',
          avatar: { kind: 'descriptor', descriptor },
        },
      }),
    ],
    fetchAvatar: async (ctx, identity, authorIdentity, storedDescriptor, credential) => {
      calls.push({
        ctxFetch: ctx.fetch,
        identity: identity.accountId,
        authorIdentity,
        descriptor: storedDescriptor,
        credential,
        signal: ctx.signal,
        logger: ctx.logger,
      });
      return { kind: 'bytes', bytes, mediaType: 'image/jpeg' };
    },
  });
  const transport = new ScriptedTransport();
  const logger = new CollectingLogger();
  const config = configuration(dataDirectory, {
    avatarStorage: {
      endpoint: s3.origin,
      bucket: 'bucket-name',
      publicBaseUrl: `${PANEL}/`,
      forcePathStyle: true,
    },
  });
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(extension),
    transport,
    logger,
    fetch: injectedFetch,
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
    deliveryIntervalMs: 20,
    avatarIdleSleepMs: 20,
  });
  t.after(() => service.stop());
  assert.ok(service.avatarWorker !== undefined);

  const storedUrl = await waitForStoredAvatar(service, 'descriptor-comment-1');
  assert.equal(storedUrl, expectedUrl);
  const account = (await service.repository.listSiloAccounts())[0]!;
  const interaction = await service.repository.findInteractionBySiloItem(
    account.id,
    'descriptor-comment-1',
  );
  assert.ok(interaction !== undefined);
  const finished = waitFor(
    async () => (await service.repository.getAvatarJob(interaction.id)) === undefined,
    'the completed download and upload job to be deleted',
  );
  await finished.promise;

  assert.equal(transport.requests.length, 1, 'one Webmention delivery, none for avatar work');
  assert.equal(transport.requests[0]?.target, 'https://own.example/post/1');
  const targets = await (async () => {
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    return service.repository.listTargets(page.id);
  })();
  assert.equal(targets[0]?.state, 'sent');
  assert.equal(targets[0]?.attempts, 1);

  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.ctxFetch, injectedFetch, 'the worker passed the injected HTTP client');
  assert.equal(call.identity, '@alice@fake.example');
  assert.equal(call.authorIdentity, '@bob@fake.example');
  assert.equal(call.descriptor, descriptor);
  assert.equal(call.credential, 'a-credential', 'the account credential was decrypted for the attempt');
  assert.ok(call.signal instanceof AbortSignal);
  assert.ok(call.logger !== undefined);

  const put = s3.requests.find((request) => request.method === 'PUT');
  assert.ok(put !== undefined, 'the downloaded bytes reached the S3 endpoint');
  assert.deepEqual(put.bodyBytes, Buffer.from(bytes));
  assert.equal(put.headers['content-type'], 'image/jpeg');
  assert.equal(put.headers['cache-control'], IMMUTABLE_AVATAR_CACHE_CONTROL);
  assert.match(String(put.headers['authorization'] ?? ''), /^AWS4-HMAC-SHA256 /);

  // A later observation no longer needs deferred work, so rendering the page
  // does not enqueue a fresh download for the avatar already uploaded.
  extension.setItems([
    item({
      id: 'descriptor-comment-1',
      classified: 'in-reply-to',
      body: 'A reply whose avatar downloads later.',
      links: [link('https://own.example/post/1')],
      profile: {
        displayName: 'Bob B.',
        handle: '@bob@fake.example',
        profileUrl: 'https://fake.example/@bob',
      },
    }),
  ]);
  const page = await service.repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes(`<img class="u-photo" src="${expectedUrl}" alt="">`));
  assert.ok(rendered.html.includes('Bob B.'));
  assert.equal(await service.repository.getAvatarJob(interaction.id), undefined);
  assert.equal((await service.repository.getInteraction(interaction.id))?.avatarVersion, 1);

  const messages = logger.messages();
  for (const message of [
    'avatar job enqueued',
    'avatar download attempted',
    'avatar download recovered',
    'avatar upload attempted',
    'avatar upload recovered',
  ]) {
    assert.ok(messages.includes(message), `logged ${message}`);
  }
  const allLogs = JSON.stringify(logger.entries);
  for (const secret of [
    'a-credential',
    AWS_ENV.AWS_ACCESS_KEY_ID,
    AWS_ENV.AWS_SECRET_ACCESS_KEY,
    AWS_ENV.AWS_SESSION_TOKEN,
  ]) {
    assert.equal(allLogs.includes(secret), false, 'no credential appears in logs');
  }
  assert.equal(allLogs.includes('authorization'), false, 'no authorization header appears in logs');
  await service.stop();
  removeOnExit(t, directory);
});
