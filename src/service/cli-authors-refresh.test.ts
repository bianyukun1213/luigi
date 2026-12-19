import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import { runCli } from '../cli.ts';
import { isLoopbackAddress } from '../core/address-guard.ts';
import type { AuthorProfileResult, ExtensionContext, SiloIdentity } from '../extension/interface.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import type { FakeExtension, FakeItem } from '../fixtures/fake-extension.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { jpegBytes } from '../fixtures/avatar-images.ts';
import {
  TEST_ENCRYPTION_KEY,
  item,
  link,
  testCredentialCipher,
} from '../fixtures/harness.ts';
import { startServer } from '../fixtures/local-server.ts';
import type { LocalServer, RecordedRequest } from '../fixtures/local-server.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
  settle,
} from '../fixtures/test-doubles.ts';
import type { WaitUntil } from '../scheduling/scheduled-loop.ts';
import { startService } from './service.ts';
import type { ConfiguredService } from './service.ts';

/**
 * Ticket 05: `luigi authors refresh` as an operator's client of the running
 * service through the existing admin API. It prints the refresh summary, exits
 * non-zero on failure, and never opens the database itself. One test drives a
 * real background avatar upload to a fake S3 after the CLI has already
 * returned.
 */

const ADMIN_TOKEN = 'management-secret';
const AWS_ENV = {
  AWS_ACCESS_KEY_ID: 'AKIATESTEXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'SECRETTESTEXAMPLE',
  AWS_SESSION_TOKEN: 'TOKEN-TEST-EXAMPLE-VALUE',
} as const;
const AVATAR_PUBLIC_BASE = 'https://cdn.example/avatars';

const BOB_PROFILE = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};
const RENAMED_PROFILE = {
  displayName: 'Bobby',
  handle: '@bobby@fake.example',
  profileUrl: 'https://fake.example/@bobby',
};
const ROBERT_PROFILE = {
  displayName: 'Robert',
  handle: '@robert@fake.example',
  profileUrl: 'https://fake.example/@robert',
};
const ROB_PROFILE = {
  displayName: 'Rob',
  handle: '@rob@fake.example',
  profileUrl: 'https://fake.example/@rob',
};

interface LookupCall {
  readonly ctx: ExtensionContext;
  readonly identity: SiloIdentity;
  readonly nativeId: string;
  readonly credential: string;
}

type Lookup = (call: LookupCall) => AuthorProfileResult | Promise<AuthorProfileResult>;

interface Started {
  readonly service: ConfiguredService;
  readonly fake: FakeExtension;
  readonly clock: FakeClock;
  readonly lookups: LookupCall[];
  readonly transport: ScriptedTransport;
  readonly configPath: string;
  setLookup(next: Lookup): void;
}

interface RunningService {
  readonly directory: string;
  start(options?: {
    readonly items?: readonly FakeItem[];
    readonly avatarStorage?: { readonly endpoint: string; readonly publicBaseUrl: string };
  }): Promise<Started>;
}

function dormantWait(): WaitUntil {
  return (_at, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
}

function runningService(t: TestContext): RunningService {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-authors-refresh-'));
  const dataDirectory = join(directory, 'data');
  const services: ConfiguredService[] = [];
  t.after(async () => {
    for (const service of services) await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    async start(options = {}): Promise<Started> {
      const clock = new FakeClock('2026-01-01T00:00:00.000Z');
      const lookups: LookupCall[] = [];
      let lookup: Lookup = () => ({ kind: 'ok', profile: BOB_PROFILE });
      const fake = fakeExtension({
        id: 'fake',
        items: options.items ?? [],
        fetchAuthorProfile: async (ctx, identity, authorNativeId, credential) => {
          const call = { ctx, identity, nativeId: authorNativeId, credential };
          lookups.push(call);
          return lookup(call);
        },
      });
      const registry = new ExtensionRegistry();
      registry.register(fake);
      const raw: Record<string, unknown> = {
        ownSites: ['own.example'],
        publicUrl: 'https://public.example',
        dataDir: dataDirectory,
        listen: '127.0.0.1:0',
        adminToken: ADMIN_TOKEN,
      };
      const env: Record<string, string | undefined> = {};
      if (options.avatarStorage !== undefined) {
        raw['avatarStorage'] = {
          endpoint: options.avatarStorage.endpoint,
          bucket: 'bucket-name',
          publicBaseUrl: `${options.avatarStorage.publicBaseUrl}/`,
          forcePathStyle: true,
        };
        Object.assign(env, AWS_ENV);
      }
      const config = parseConfiguration(JSON.stringify(raw), { env });
      const transport = new ScriptedTransport();
      // The fake clock is in the past relative to real time; dormant waits keep
      // polling and delivery from spinning and racing the explicit refresh.
      const service = await startService({
        config,
        credentialCipher: testCredentialCipher(),
        registry,
        transport,
        clock,
        logger: new CollectingLogger(),
        deliveryIntervalMs: 60_000,
        random: () => 0.5,
        waitUntil: dormantWait(),
        ...(options.avatarStorage === undefined
          ? {}
          : {
              isAddressAllowed: isLoopbackAddress,
              lookup: async () => ['127.0.0.1'],
              requestTimeoutMs: 2_000,
              avatarIdleSleepMs: 50,
            }),
      });
      services.push(service);
      await settle();
      const configPath = join(directory, `client-${services.length}.json`);
      writeFileSync(
        configPath,
        JSON.stringify({
          ownSites: ['own.example'],
          publicUrl: 'https://public.example',
          dataDir: dataDirectory,
          listen: `127.0.0.1:${service.address.port}`,
          adminToken: ADMIN_TOKEN,
        }),
        'utf8',
      );
      return {
        service,
        fake,
        clock,
        lookups,
        transport,
        configPath,
        setLookup(next) {
          lookup = next;
        },
      };
    },
  };
}

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function cli(argv: readonly string[], cwd: string): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    cwd,
    env: { LUIGI_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

function bobItem(id: string, profile: Record<string, unknown> = BOB_PROFILE): FakeItem {
  return item({
    id,
    classified: 'in-reply-to',
    nativeId: 'bob-native',
    author: 'fake:bob',
    links: [link(`https://own.example/post/${id}`)],
    body: `Reply ${id}`,
    profile,
  });
}

function carolItem(): FakeItem {
  return item({
    id: 'carol-1',
    classified: 'like-of',
    nativeId: 'carol-native',
    author: 'fake:carol',
    links: [link('https://own.example/post/carol')],
    profile: {
      displayName: 'Carol C.',
      handle: '@carol@fake.example',
      profileUrl: 'https://fake.example/@carol',
    },
  });
}

async function seed(started: Started): Promise<void> {
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'fake-credential',
  });
  await started.service.pipeline.recordPoll(account.id);
}

interface Waiter {
  readonly promise: Promise<void>;
}

function waitFor(predicate: () => Promise<boolean> | boolean, what: string): Waiter {
  let cancelled = false;
  const promise = (async () => {
    const deadline = Date.now() + 8_000;
    for (;;) {
      if (cancelled) return;
      if (await predicate()) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();
  return {
    promise: promise.then(() => {
      cancelled = true;
    }),
  } as Waiter;
}

test('authors refresh round-trips through the running service by native id, identity and current handle, prints the summary and exits 0 for an unchanged refresh', async (t) => {
  const running = runningService(t);
  const started = await running.start({
    items: [bobItem('reply-1'), bobItem('like-2'), carolItem()],
  });
  const { service, clock } = started;
  await seed(started);

  // By native id.
  clock.advance(60_000);
  started.setLookup(() => ({ kind: 'ok', profile: RENAMED_PROFILE }));
  const byNative = await cli(
    ['authors', 'refresh', 'fake', 'bob-native', '--config', started.configPath],
    running.directory,
  );
  assert.equal(byNative.code, 0, byNative.stderr);
  assert.equal(byNative.stderr, '');
  assert.equal(
    byNative.stdout,
    'refreshed fake bob-native (fake:bob) outcome=updated updatedPages=2 profileChanged=true avatar=outcome=skipped\n',
  );
  assert.equal(started.lookups.length, 1);
  assert.equal(started.lookups[0]?.nativeId, 'bob-native');
  assert.equal(started.lookups[0]?.credential, 'fake-credential');
  assert.equal(started.lookups[0]?.ctx.avatarsEnabled, false);
  const afterNative = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.ok(afterNative !== undefined);
  assert.equal(afterNative.displayName, 'Bobby');
  assert.equal(afterNative.refresh.lastSuccessAt?.getTime(), clock.now().getTime());
  assert.equal(
    afterNative.refresh.nextDueAt?.getTime(),
    clock.now().getTime() + 24 * 60 * 60 * 1_000,
  );
  for (const interaction of await service.repository.listInteractionsByAuthor(afterNative.id)) {
    assert.equal(interaction.authorDisplayName, 'Bobby');
  }

  // By canonical author identity.
  clock.advance(60_000);
  started.setLookup(() => ({ kind: 'ok', profile: ROBERT_PROFILE }));
  const byIdentity = await cli(
    ['authors', 'refresh', 'fake', 'fake:bob', '--config', started.configPath],
    running.directory,
  );
  assert.equal(byIdentity.code, 0, byIdentity.stderr);
  assert.equal(byIdentity.stderr, '');
  assert.equal(
    byIdentity.stdout,
    'refreshed fake bob-native (fake:bob) outcome=updated updatedPages=2 profileChanged=true avatar=outcome=skipped\n',
  );
  assert.equal(
    (await service.repository.findAuthorByNativeId('fake', 'bob-native'))?.displayName,
    'Robert',
  );

  // By the current stored handle.
  clock.advance(60_000);
  started.setLookup(() => ({ kind: 'ok', profile: ROB_PROFILE }));
  const byHandle = await cli(
    ['authors', 'refresh', 'fake', '@robert@fake.example', '--config', started.configPath],
    running.directory,
  );
  assert.equal(byHandle.code, 0, byHandle.stderr);
  assert.equal(byHandle.stderr, '');
  assert.equal(
    byHandle.stdout,
    'refreshed fake bob-native (fake:bob) outcome=updated updatedPages=2 profileChanged=true avatar=outcome=skipped\n',
  );
  const afterHandle = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.equal(afterHandle?.displayName, 'Rob');
  assert.equal(afterHandle?.handle, '@rob@fake.example');
  for (const interaction of await service.repository.listInteractionsByAuthor(afterHandle!.id)) {
    assert.equal(interaction.authorDisplayName, 'Rob');
    assert.equal(interaction.authorHandle, '@rob@fake.example');
    assert.equal(interaction.authorProfileUrl, 'https://fake.example/@rob');
  }

  // The same current handle again: a successful unchanged summary.
  clock.advance(60_000);
  const unchanged = await cli(
    ['authors', 'refresh', 'fake', '@rob@fake.example', '--config', started.configPath],
    running.directory,
  );
  assert.equal(unchanged.code, 0, unchanged.stderr);
  assert.equal(unchanged.stderr, '');
  assert.equal(
    unchanged.stdout,
    'refreshed fake bob-native (fake:bob) outcome=unchanged updatedPages=0 profileChanged=false avatar=outcome=skipped\n',
  );
  assert.equal(started.lookups.length, 4);

  // `authors list` shows the current values only, reflecting the refresh.
  const listed = await cli(
    ['authors', 'list', '--extension', 'fake', '--config', started.configPath],
    running.directory,
  );
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(
    listed.stdout,
    'fake bob-native fake:bob displayName="Rob" handle="@rob@fake.example" profileUrl="https://fake.example/@rob"\n' +
      'fake carol-native fake:carol displayName="Carol C." handle="@carol@fake.example" profileUrl="https://fake.example/@carol"\n',
  );
  assert.equal(listed.stdout.includes('Bob B.'), false);
  assert.equal(listed.stdout.includes('@bob@fake.example'), false);
});

test('authors refresh prints unavailable, transient and rejected results and exits non-zero; resolution errors go to stderr', async (t) => {
  const running = runningService(t);
  const started = await running.start({ items: [bobItem('reply-1')] });
  const { service, clock } = started;
  await seed(started);

  clock.advance(60_000);
  started.setLookup(() => ({ kind: 'unavailable' }));
  const unavailable = await cli(
    ['authors', 'refresh', 'fake', 'bob-native', '--config', started.configPath],
    running.directory,
  );
  assert.equal(unavailable.code, 1);
  assert.equal(unavailable.stderr, '');
  assert.equal(
    unavailable.stdout,
    'refresh failed fake bob-native (fake:bob) outcome=unavailable updatedPages=0 profileChanged=false avatar=outcome=skipped reason="the silo reports this author as unavailable"\n',
  );
  let author = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.equal(author?.refresh.unavailableAt?.getTime(), clock.now().getTime());
  assert.equal(author?.displayName, 'Bob B.', 'the snapshot and stored profile stay');

  clock.advance(60_000);
  started.setLookup(() => {
    throw new Error('silo down 503');
  });
  const failed = await cli(
    ['authors', 'refresh', 'fake', 'bob-native', '--config', started.configPath],
    running.directory,
  );
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr, '');
  assert.equal(
    failed.stdout,
    'refresh failed fake bob-native (fake:bob) outcome=failed updatedPages=0 profileChanged=false avatar=outcome=skipped reason="silo down 503"\n',
  );
  author = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.equal(author?.refresh.unavailableAt?.getTime(), clock.now().getTime() - 60_000);
  assert.equal(author?.refresh.consecutiveFailures, 1);
  assert.equal(author?.refresh.lastError, 'silo down 503');
  assert.equal(author?.refresh.nextDueAt?.getTime(), clock.now().getTime() + 60_000);

  // A successful manual retry clears the mark and exits 0.
  clock.advance(60_000);
  started.setLookup(() => ({ kind: 'ok', profile: RENAMED_PROFILE }));
  const recovered = await cli(
    ['authors', 'refresh', 'fake', 'bob-native', '--config', started.configPath],
    running.directory,
  );
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(recovered.stderr, '');
  assert.equal(
    recovered.stdout,
    'refreshed fake bob-native (fake:bob) outcome=updated updatedPages=1 profileChanged=true avatar=outcome=skipped\n',
  );
  author = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.equal(author?.refresh.unavailableAt, undefined);
  assert.equal(author?.refresh.consecutiveFailures, 0);
  assert.equal(author?.refresh.lastError, undefined);
  assert.equal(author?.displayName, 'Bobby');

  // Unknown reference: clear error on stderr, no stdout, exit 1, no silo call.
  const lookupsBefore = started.lookups.length;
  const unknown = await cli(
    ['authors', 'refresh', 'fake', 'nobody', '--config', started.configPath],
    running.directory,
  );
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /^luigi: no author matches "nobody" in extension "fake"/);
  assert.equal(started.lookups.length, lookupsBefore);

  // Ambiguous handle: the error names every candidate, and no refresh runs.
  await service.repository.createAuthor({
    extensionId: 'fake',
    authorNativeId: 'twin-a',
    authorIdentity: 'fake:twin-a',
    displayName: 'Twin A',
    handle: '@twin@fake.example',
  });
  await service.repository.createAuthor({
    extensionId: 'fake',
    authorNativeId: 'twin-b',
    authorIdentity: 'fake:twin-b',
    displayName: 'Twin B',
    handle: '@twin@fake.example',
  });
  const ambiguous = await cli(
    ['authors', 'refresh', 'fake', '@twin@fake.example', '--config', started.configPath],
    running.directory,
  );
  assert.equal(ambiguous.code, 1);
  assert.equal(ambiguous.stdout, '');
  assert.match(ambiguous.stderr, /ambiguous/);
  assert.match(ambiguous.stderr, /twin-a/);
  assert.match(ambiguous.stderr, /twin-b/);
  assert.equal(started.lookups.length, lookupsBefore);

  // All pages tombstoned: the refresh is rejected with the reason printed and
  // exit 1, without asking the silo.
  started.fake.setItems([]);
  const interaction = await service.repository.findInteractionBySiloItem(
    (await service.repository.listSiloAccounts())[0]!.id,
    'reply-1',
  );
  assert.ok(interaction !== undefined);
  const page = await service.repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const tombstoned = await service.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(tombstoned?.statusCode, 410);
  started.setLookup(() => ({ kind: 'ok', profile: ROB_PROFILE }));
  const rejected = await cli(
    ['authors', 'refresh', 'fake', 'bob-native', '--config', started.configPath],
    running.directory,
  );
  assert.equal(rejected.code, 1);
  assert.equal(rejected.stderr, '');
  assert.equal(
    rejected.stdout,
    'refresh failed fake bob-native (fake:bob) outcome=rejected updatedPages=0 profileChanged=false avatar=outcome=skipped reason="author bob-native has no live source page to refresh"\n',
  );
  assert.equal(started.lookups.length, lookupsBefore);
});

test('authors refresh reports usage errors, a wrong token and an unreachable service like other client commands', async (t) => {
  const running = runningService(t);
  const started = await running.start({ items: [bobItem('reply-1')] });

  for (const { argv, pattern } of [
    { argv: ['authors', 'refresh'], pattern: /requires an extension and an author/ },
    { argv: ['authors', 'refresh', 'fake'], pattern: /requires an extension and an author/ },
    { argv: ['authors', 'refresh', 'fake', 'bob', 'extra'], pattern: /unexpected argument for authors refresh/ },
  ]) {
    const result = await cli([...argv, '--config', started.configPath], running.directory);
    assert.equal(result.code, 1, argv.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, pattern, argv.join(' '));
  }

  let helpOut = '';
  let helpErr = '';
  const help = await runCli(['--help'], {
    stdout: (text) => {
      helpOut += text;
    },
    stderr: (text) => {
      helpErr += text;
    },
  });
  assert.equal(help, 0);
  assert.equal(helpErr, '');
  assert.ok(helpOut.includes('authors refresh <extension> <author> [--config <path>]'));
  assert.ok(helpOut.includes('authors list [--extension <id>] [--config <path>]'));

  const config = JSON.parse(readFileSync(started.configPath, 'utf8')) as Record<string, unknown>;
  const wrongTokenConfig = join(running.directory, 'wrong-token.json');
  writeFileSync(
    wrongTokenConfig,
    JSON.stringify({ ...config, adminToken: 'not-the-token' }),
    'utf8',
  );
  const wrongToken = await cli(
    ['authors', 'refresh', 'fake', 'bob-native', '--config', wrongTokenConfig],
    running.directory,
  );
  assert.equal(wrongToken.code, 1);
  assert.equal(wrongToken.stdout, '');
  assert.match(wrongToken.stderr, /rejected the request \(401/i);
  assert.match(wrongToken.stderr, /adminToken/);

  const { createServer } = await import('node:net');
  const port = await new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolvePort(chosen));
    });
  });
  const stoppedConfig = join(running.directory, 'stopped.json');
  writeFileSync(
    stoppedConfig,
    JSON.stringify({ ...config, listen: `127.0.0.1:${port}` }),
    'utf8',
  );
  const unreachable = await cli(
    ['authors', 'refresh', 'fake', 'bob-native', '--config', stoppedConfig],
    running.directory,
  );
  assert.equal(unreachable.code, 1);
  assert.equal(unreachable.stdout, '');
  assert.match(unreachable.stderr, /not running/i);
  assert.match(unreachable.stderr, /luigi serve --config/);
});

interface HeldPut {
  readonly request: RecordedRequest;
  respond(status: number, body?: string, headers?: Record<string, string>): void;
}

async function startHeldS3(): Promise<{ readonly server: LocalServer; readonly held: HeldPut[] }> {
  const held: HeldPut[] = [];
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

test('a manual refresh through the CLI writes text and enqueues author avatar work before returning, and the later background upload updates every live page without redelivery', async (t) => {
  const running = runningService(t);
  const s3 = await startHeldS3();
  t.after(() => s3.server.close());
  const bytes = jpegBytes(21);
  const started = await running.start({
    items: [bobItem('reply-1'), bobItem('like-2'), carolItem()],
    avatarStorage: { endpoint: s3.server.origin, publicBaseUrl: AVATAR_PUBLIC_BASE },
  });
  const { service, clock, fake } = started;
  assert.ok(service.avatarWorker !== undefined);
  await seed(started);
  const bob = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.ok(bob !== undefined);
  const account = (await service.repository.listSiloAccounts())[0]!;
  const deliveriesBefore = started.transport.requests.length;
  assert.ok(deliveriesBefore >= 3, 'the poll delivered the Webmentions normally');

  // Capture the before pages.
  const before = new Map<string, { html: string; etag: string | undefined }>();
  for (const id of ['reply-1', 'like-2']) {
    const interaction = await service.repository.findInteractionBySiloItem(account.id, id);
    assert.ok(interaction !== undefined);
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.equal(rendered.html.includes('<img'), false);
    before.set(interaction.id, { html: rendered.html, etag: rendered.etag });
  }
  const renamedWithAvatar = {
    displayName: 'Bobby',
    handle: '@bobby@fake.example',
    profileUrl: 'https://fake.example/@bobby',
    avatar: { kind: 'bytes' as const, bytes, mediaType: 'image/jpeg' },
  };
  started.setLookup(() => ({ kind: 'ok', profile: renamedWithAvatar }));
  clock.advance(60_000);
  const refresh = await cli(
    ['authors', 'refresh', 'fake', 'bob-native', '--config', started.configPath],
    running.directory,
  );

  // The CLI returned with the text written and the upload job durable; the
  // upload is still held by the fake S3.
  assert.equal(refresh.code, 0, refresh.stderr);
  assert.equal(refresh.stderr, '');
  assert.equal(
    refresh.stdout,
    'refreshed fake bob-native (fake:bob) outcome=updated updatedPages=2 profileChanged=true avatar=outcome=enqueued:mode=upload:version=1\n',
  );
  assert.equal(started.lookups.length, 1);
  assert.equal(started.lookups[0]?.ctx.avatarsEnabled, true);
  assert.equal(started.transport.requests.length, deliveriesBefore, 'the CLI refresh never redelivers');
  const authorWhilePending = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  assert.equal(authorWhilePending?.displayName, 'Bobby');
  assert.equal(authorWhilePending?.avatarVersion, 1);
  assert.equal(authorWhilePending?.avatarUrl, undefined, 'the URL is absent while the upload is unanswered');
  const job = await service.repository.getAvatarJob(bob.id);
  assert.ok(job !== undefined);
  assert.equal(job.mode, 'upload');
  assert.equal(job.snapshotVersion, 1);
  assert.equal(job.attempts, 0);
  for (const id of ['reply-1', 'like-2']) {
    const interaction = await service.repository.findInteractionBySiloItem(account.id, id);
    assert.equal(interaction?.authorDisplayName, 'Bobby');
    assert.equal(interaction?.avatarVersion, 1);
    assert.equal(interaction?.authorAvatarUrl, undefined);
  }

  // The background worker has reached the fake S3 with the one PUT.
  await waitFor(() => s3.held.length === 1, 'the background avatar upload to reach the fake S3').promise;
  assert.equal(s3.held[0]?.request.method, 'PUT');
  assert.ok(new URL(s3.held[0]!.request.path, s3.server.origin).pathname.startsWith('/bucket-name/avatars/'));
  s3.held[0]!.respond(200, '', { etag: '"test-etag"' });

  await waitFor(
    async () =>
      (await service.repository.findAuthorByNativeId('fake', 'bob-native'))?.avatarUrl !== undefined,
    'the background avatar upload completion',
  ).promise;
  const completed = await service.repository.findAuthorByNativeId('fake', 'bob-native');
  const expectedUrl = completed?.avatarUrl ?? '';
  assert.match(expectedUrl, /^https:\/\/cdn\.example\/avatars\/avatars\/[0-9a-f]{64}\.jpg$/);
  assert.equal(completed?.avatarVersion, 1);
  assert.equal(await service.repository.getAvatarJob(bob.id), undefined);
  assert.equal(started.transport.requests.length, deliveriesBefore, 'avatar completion never redelivers');
  for (const id of ['reply-1', 'like-2']) {
    const interaction = await service.repository.findInteractionBySiloItem(account.id, id);
    assert.equal(interaction?.authorAvatarUrl, expectedUrl);
    assert.equal(interaction?.avatarVersion, 1);
    assert.equal(interaction?.authorDisplayName, 'Bobby');
  }
  // The other author is untouched.
  const carol = await service.repository.findAuthorByNativeId('fake', 'carol-native');
  assert.equal(carol?.avatarVersion, 0);
  assert.equal(carol?.avatarUrl, undefined);
  assert.equal(await service.repository.getAvatarJob(carol!.id), undefined);

  // The live pages now render the avatar; the fake silo reports the refreshed
  // profile too, so a page's single-item refetch observes the same thing.
  fake.setItems([bobItem('reply-1', renamedWithAvatar), bobItem('like-2', renamedWithAvatar), carolItem()]);
  for (const id of ['reply-1', 'like-2']) {
    const interaction = await service.repository.findInteractionBySiloItem(account.id, id);
    assert.ok(interaction !== undefined);
    const page = await service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await service.pipeline.renderSourcePage(page.opaqueId);
    assert.ok(rendered !== undefined);
    assert.notEqual(rendered.html, before.get(interaction.id)?.html);
    assert.notEqual(rendered.etag, before.get(interaction.id)?.etag);
    assert.ok(rendered.html.includes('Bobby'));
    assert.ok(rendered.html.includes(expectedUrl));
  }
  assert.equal(started.transport.requests.length, deliveriesBefore, 'profile/avatar page renders never redeliver');
});
