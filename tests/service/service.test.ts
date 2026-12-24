import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { ADMIN_TOKEN_ENV, parseConfiguration } from '../../src/config/configuration.ts';
import { ENCRYPTION_KEY_ENV } from '../../src/core/credential-cipher.ts';
import { Pipeline } from '../../src/core/pipeline.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { PACKAGE_VERSION } from '../support/fixtures/package-version.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { removeScratchDirectory } from '../support/harness/scratch-directory.ts';
import {
  TEST_ENCRYPTION_KEY,
  adminEnvironment,
  countingIds,
  item,
  link,
  serviceEnvironment,
  testCredentialCipher,
} from '../support/harness/harness.ts';
import {
  CollectingLogger,
  ScriptedTransport,
  stubFetch,
} from '../support/doubles/test-doubles.ts';
import { SCHEMA_VERSION } from '../../src/repository/schema.ts';
import { SqliteRepository } from '../../src/repository/sqlite.ts';
import { isLoopbackAddress } from '../../src/core/address-guard.ts';
import { always, byPath, htmlWithLink, startServer } from '../support/harness/local-server.ts';
import { runCli } from '../../src/cli.ts';
import type { Configuration } from '../../src/config/configuration.ts';
import { startConfiguredService, startService } from '../../src/service/service.ts';

/**
 * Ticket 03: the configured service.
 *
 * The assertions are what an operator or a receiver sees: a listening socket,
 * a fetched source page, a delivered target, a second process refused, and a
 * config edit that waits for the next restart.
 */

const APP = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
const KEY_ENV = serviceEnvironment();

/**
 * A temporary root. The caller removes it in a final `t.after`, after every
 * service in the test has been stopped, because Windows will not remove a
 * directory whose lock file is still open.
 */
function tempDir(_t: TestContext, prefix = 'luigi-service-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function removeOnExit(t: TestContext, directory: string): void {
  t.after(() => removeScratchDirectory(directory));
}

function configuration(dataDirectory: string, overrides: Record<string, unknown> = {}): Configuration {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
      ...overrides,
    }),
    { env: adminEnvironment() },
  );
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

/** Add one silo account to a store, as a previous run of `luigi` would have. */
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
      sourcePageRenderer: renderSourcePageHtml,
      mintOpaqueId: countingIds('seed-page'),
      fetch: stubFetch(),
    });
    await pipeline.connectAccount({ extensionId: 'fake', credential: 'a-credential' });
  } finally {
    await repo.close();
  }
}

function fakeRegistry(extension: ReturnType<typeof fakeExtension>): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  registry.register(extension);
  return registry;
}

test('an empty data directory gets a fresh schema and the configured loopback listener starts', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'fresh-data');
  const config = configuration(dataDirectory);
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    clock: undefined,
    logger: new CollectingLogger(),
    transport: new ScriptedTransport(),
    deliveryIntervalMs: 1_000,
  });
  t.after(() => service.stop());

  assert.equal(service.repository.schemaVersion, SCHEMA_VERSION);
  assert.deepEqual(await service.repository.listSiloAccounts(), []);
  assert.equal(service.address.host, '127.0.0.1');
  assert.ok(service.address.port > 0);
  assert.equal(service.config.listen.host, '127.0.0.1');

  const response = await fetch(`http://127.0.0.1:${service.address.port}/i/unknown`);
  assert.equal(response.status, 404);
  removeOnExit(t, directory);
});

test('a wildcard listener serves LAN clients and gives local clients a loopback admin URL', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  const config = configuration(dataDirectory, { listen: '0.0.0.0:0' });
  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    logger: new CollectingLogger(),
    transport: new ScriptedTransport(),
    deliveryIntervalMs: 1_000,
  });
  t.after(() => service.stop());
  removeOnExit(t, directory);

  const port = service.address.port;
  assert.ok(port > 0);
  assert.equal(service.localUrl, `http://127.0.0.1:${port}`);
  assert.equal((await fetch(`${service.localUrl}/i/unknown`)).status, 404);
  assert.equal((await fetch(`${service.localUrl}/admin/api/health`)).status, 401);
  const health = await fetch(`${service.localUrl}/admin/api/health`, {
    headers: { authorization: 'management-secret' },
  });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', version: PACKAGE_VERSION });

  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: `0.0.0.0:${port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );
  let stdout = '';
  const linked = await runCli(['link', '--config', configPath], {
    cwd: directory,
    env: adminEnvironment(),
    stdout: (text) => (stdout += text),
    stderr: () => {},
  });
  assert.equal(linked, 0);
  assert.equal(stdout.trim(), `http://127.0.0.1:${port}/admin?token=management-secret`);
});

test('the running process polls a stored account, serves the new source page without a token, and delivers its target', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);

  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link('https://own.example/post/1')],
        // A fallback live page names its own configured publicUrl.
        siloPermalink: '',
      }),
    ],
    nextCursor: 'cursor-1',
  });
  const transport = new ScriptedTransport();
  const config = configuration(dataDirectory, { publicUrl: 'https://public.example' });

  const service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(extension),
    transport,
    logger: new CollectingLogger(),
    deliveryIntervalMs: 25,
  });
  t.after(() => service.stop());

  const waiter = waitFor(async () => {
    const accounts = await service.repository.listSiloAccounts();
    if (accounts.length !== 1) return false;
    const interactions = await service.repository.listInteractions(accounts[0]!.id);
    if (interactions.length !== 1) return false;
    const page = await service.repository.findSourcePageByInteraction(interactions[0]!.id);
    if (page === undefined) return false;
    const targets = await service.repository.listTargets(page.id);
    return targets.length === 1 && targets[0]!.state === 'sent';
  }, 'the poll to record the interaction and deliver its target');
  t.after(() => waiter.cancel());
  await waiter.promise;

  const [account] = await service.repository.listSiloAccounts();
  assert.ok(account !== undefined);
  assert.equal(account.cursor, 'cursor-1');
  assert.ok(account.lastPolledAt !== undefined, 'the poll time was recorded');
  assert.ok(account.nextPollAt !== undefined && account.nextPollAt.getTime() > Date.now() - 1_000);

  const [interaction] = await service.repository.listInteractions(account.id);
  assert.ok(interaction !== undefined);
  const page = await service.repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);

  // No Authorization header and no cookie: a receiver fetches this page as-is.
  const response = await fetch(`http://127.0.0.1:${service.address.port}/i/${page.opaqueId}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  const html = await response.text();
  assert.match(html, /https:\/\/own\.example\/post\/1/);
  assert.ok(
    html.includes(`https://public.example/i/${page.opaqueId}`),
    'the page URL is built from configured publicUrl, not the loopback address',
  );

  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, 'https://own.example/post/1');
  assert.equal(
    transport.requests[0]?.source,
    `https://public.example/i/${page.opaqueId}`,
  );
  const [target] = await service.repository.listTargets(page.id);
  assert.equal(target?.state, 'sent');
  assert.equal(target?.attempts, 1);
  removeOnExit(t, directory);
});

test('the default service wiring delivers a polled interaction through the real Webmention transport', async (t) => {
  const receiver = await startServer(
    t,
    byPath({
      '/post/1': always(200, htmlWithLink('/webmention')),
      '/webmention': always(201, ''),
    }),
  );
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);

  const ownDomain = new URL(receiver.origin).hostname;
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'real-transport-like',
        classified: 'like-of',
        links: [link(`${receiver.origin}/post/1`)],
      }),
    ],
  });
  const service = await startService({
    config: configuration(dataDirectory, { ownSites: [ownDomain] }),
    credentialCipher: testCredentialCipher(),
    registry: fakeRegistry(extension),
    logger: new CollectingLogger(),
    isAddressAllowed: isLoopbackAddress,
    lookup: async () => ['127.0.0.1'],
    requestTimeoutMs: 2_000,
    deliveryIntervalMs: 20,
  });
  t.after(() => service.stop());

  const waiter = waitFor(
    () => receiver.seen('POST', '/webmention').length > 0,
    'the real transport to post the Webmention to the receiver',
  );
  t.after(() => waiter.cancel());
  await waiter.promise;

  const accounts = await service.repository.listSiloAccounts();
  const interactions = await service.repository.listInteractions(accounts[0]!.id);
  const page = await service.repository.findSourcePageByInteraction(interactions[0]!.id);
  assert.ok(page !== undefined);
  const [target] = await service.repository.listTargets(page.id);
  assert.equal(target?.state, 'sent');
  assert.equal(target?.endpoint, `${receiver.origin}/webmention`);
  assert.equal(target?.statusCode, 201);
  assert.match(
    receiver.seen('POST', '/webmention')[0]?.body ?? '',
    new RegExp(`source=${encodeURIComponent(`https://public.example/i/${page.opaqueId}`)}`),
  );
  removeOnExit(t, directory);
});

test('editing the configuration file changes nothing until the next start', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  await seedAccount(dataDirectory);

  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['old.example'],
      publicUrl: 'https://old-public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  const extension = fakeExtension({
    id: 'fake',
    items: [],
    pollBounds: { minMs: 60, maxMs: 160 },
  });
  const transport = new ScriptedTransport();
  const env = serviceEnvironment('old-token');
  const logger = new CollectingLogger();

  const first = await startConfiguredService({
    configPath,
    env,
    registry: fakeRegistry(extension),
    transport,
    logger,
    idleSleepMs: 15,
    random: () => 0.5,
    deliveryIntervalMs: 20,
  });

  try {
    const firstPoll = waitFor(
      async () =>
        (await first.repository.getSiloAccount((await first.repository.listSiloAccounts())[0]!.id))
          ?.lastPolledAt !== undefined,
      'the first poll',
    );
    await firstPoll.promise;

    // Edit every setting that could affect serving, polling, or delivery.
    writeFileSync(
      configPath,
      JSON.stringify({
        ownSites: ['new.example'],
        publicUrl: 'https://new-public.example',
        dataDir: join(directory, 'different-data'),
        listen: '127.0.0.1:0',
        extensions: REQUIRED_EXTENSIONS,
      }),
      'utf8',
    );

    extension.setItems([
      item({
        id: 'old-site-like',
        classified: 'like-of',
        links: [link('https://old.example/post/1')],
        // A fallback live page names its own configured publicUrl.
        siloPermalink: '',
      }),
    ]);

    const waiter = waitFor(async () => {
      const accounts = await first.repository.listSiloAccounts();
      const interactions = await first.repository.listInteractions(accounts[0]!.id);
      if (interactions.length !== 1) return false;
      const page = await first.repository.findSourcePageByInteraction(interactions[0]!.id);
      return page !== undefined && transport.requests.some((request) => request.target === 'https://old.example/post/1');
    }, 'the next poll to use the old ownSites value');
    await waiter.promise;

    const accounts = await first.repository.listSiloAccounts();
    const interactions = await first.repository.listInteractions(accounts[0]!.id);
    const page = await first.repository.findSourcePageByInteraction(interactions[0]!.id);
    assert.ok(page !== undefined);
    const html = await (await fetch(`http://127.0.0.1:${first.address.port}/i/${page.opaqueId}`)).text();
    assert.ok(
      html.includes('https://old-public.example/i/'),
      'the running process still builds URLs from the publicUrl it started with',
    );
    assert.equal(
      transport.requests.some((request) => request.target === 'https://new.example/post/1'),
      false,
    );
    assert.equal(first.config.adminToken, 'old-token');
    assert.equal(first.config.dataDir, dataDirectory);
  } finally {
    await first.stop();
  }

  // The running process ignored the edited dataDir above. Before the restart,
  // point the file at the same store so the stored account is still there;
  // its ownSites and publicUrl remain the edited values.
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['new.example'],
      publicUrl: 'https://new-public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  // The next start reads the edited file: its own sites and its publicUrl.
  extension.setItems([
    item({
      id: 'old-site-like',
      classified: 'like-of',
      links: [link('https://old.example/post/1')],
    }),
    item({
      id: 'new-site-like',
      classified: 'like-of',
      links: [link('https://new.example/post/2')],
    }),
  ]);
  const second = await startConfiguredService({
    configPath,
    env,
    registry: fakeRegistry(extension),
    transport,
    logger,
    idleSleepMs: 15,
    random: () => 0.5,
    deliveryIntervalMs: 20,
  });
  t.after(() => second.stop());

  const waiter = waitFor(
    () => transport.requests.some((request) => request.target === 'https://new.example/post/2'),
    'the new start to poll with the edited ownSites',
  );
  t.after(() => waiter.cancel());
  await waiter.promise;

  const accounts = await second.repository.listSiloAccounts();
  const interactions = await second.repository.listInteractions(accounts[0]!.id);
  const newInteraction = interactions.find((entry) => entry.siloItemId === 'new-site-like');
  assert.ok(newInteraction !== undefined);
  const page = await second.repository.findSourcePageByInteraction(newInteraction.id);
  assert.ok(page !== undefined);
  const rendered = await second.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.sourceUrl, `https://new-public.example/i/${page.opaqueId}`);

  const reread = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  assert.equal(reread['publicUrl'], 'https://new-public.example');
  removeOnExit(t, directory);
});

test('startup configuration failures name the setting and never start the process', async (t) => {
  const directory = tempDir(t);
  const valid = {
    ownSites: ['own.example'],
    publicUrl: 'https://public.example',
    dataDir: join(directory, 'data'),
    listen: '127.0.0.1:0',
    extensions: REQUIRED_EXTENSIONS,
  };
  const cases: { text: string; env: Record<string, string | undefined>; expected: RegExp }[] = [
    { text: '{ broken', env: KEY_ENV, expected: /invalid JSON/i },
    {
      text: JSON.stringify({ ...valid, publicUrl: undefined }),
      env: KEY_ENV,
      expected: /publicUrl/,
    },
    { text: JSON.stringify({ ...valid, ownSites: [] }), env: KEY_ENV, expected: /ownSites/ },
    {
      text: JSON.stringify({ ...valid, listen: '127.0.0.1:notaport' }),
      env: KEY_ENV,
      expected: /listen/,
    },
    {
      text: JSON.stringify(valid),
      env: { [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY },
      expected: new RegExp(ADMIN_TOKEN_ENV),
    },
    {
      text: JSON.stringify(valid),
      env: adminEnvironment(),
      expected: new RegExp(ENCRYPTION_KEY_ENV),
    },
    {
      text: JSON.stringify(valid),
      env: { ...adminEnvironment(), [ENCRYPTION_KEY_ENV]: 'xyz' },
      expected: new RegExp(ENCRYPTION_KEY_ENV),
    },
    {
      text: JSON.stringify(valid),
      env: { ...adminEnvironment(), [ENCRYPTION_KEY_ENV]: 'abcd' },
      expected: new RegExp(ENCRYPTION_KEY_ENV),
    },
  ];

  for (const [index, example] of cases.entries()) {
    const path = join(directory, `bad-${index}.json`);
    writeFileSync(path, example.text, 'utf8');
    let err = '';
    const code = await runCli(['serve', '--config', path], {
      env: example.env,
      cwd: directory,
      stdout: () => {},
      stderr: (text) => {
        err += text;
      },
    });
    assert.equal(code, 1, `case ${index} exits non-zero`);
    assert.match(err, example.expected, `case ${index} names its setting: ${err}`);
    assert.match(err, /luigi: /);
  }
  removeOnExit(t, directory);
});

// -- CLI process behaviour ---------------------------------------------------

interface SpawnedServe {
  readonly child: ChildProcess;
  listenUrl(): Promise<string>;
  output(): { stdout: string; stderr: string };
  kill(): Promise<void>;
}

function spawnServe(
  configPath: string,
  env: Record<string, string | undefined>,
  t: TestContext,
): SpawnedServe {
  const child = spawn(process.execPath, [APP, 'serve', '--config', configPath], {
    cwd: resolve(APP, '..'),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  let exited = false;
  const exit = once(child, 'exit').then(() => {
    exited = true;
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exit;
    }
  });

  return {
    child,
    async listenUrl(): Promise<string> {
      const deadline = Date.now() + 8_000;
      for (;;) {
        const match = /listening on (http:\/\/[^\s]+)/.exec(stdout);
        if (match?.[1] !== undefined) return match[1];
        if (exited) {
          throw new Error(`serve exited before listening: ${stderr}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`serve did not listen in time; stdout=${stdout} stderr=${stderr}`);
        }
        await sleep(20);
      }
    },
    output: () => ({ stdout, stderr }),
    async kill(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await exit;
    },
  };
}

function exitOf(child: ChildProcess): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolveExit) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('exit', (code) => resolveExit({ code, stdout, stderr }));
  });
}

test('a second process on the same data directory exits non-zero with "in use", and a killed first process releases it', async (t) => {
  const directory = tempDir(t);
  const dataDirectory = join(directory, 'data');
  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  const first = spawnServe(configPath, KEY_ENV, t);
  const firstUrl = await first.listenUrl();

  const second = spawn(process.execPath, [APP, 'serve', '--config', configPath], {
    cwd: resolve(APP, '..'),
    env: { ...process.env, ...KEY_ENV },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const secondExit = await exitOf(second);
  assert.notEqual(secondExit.code, 0);
  assert.match(secondExit.stderr, /in use/i);

  // The first process kept its lock and is still serving.
  assert.equal((await fetch(`${firstUrl}/i/still-alive`)).status, 404);

  await first.kill();

  const third = spawnServe(configPath, KEY_ENV, t);
  const thirdUrl = await third.listenUrl();
  assert.notEqual(thirdUrl, firstUrl);
  assert.equal((await fetch(`${thirdUrl}/i/still-alive`)).status, 404);
  await third.kill();
  removeOnExit(t, directory);
});
