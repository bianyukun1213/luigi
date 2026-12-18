import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import type { Configuration } from '../config/configuration.ts';
import { runCli } from '../cli.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import type { FakeExtension, FakeItem } from '../fixtures/fake-extension.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { TEST_ENCRYPTION_KEY, item, link, testCredentialCipher } from '../fixtures/harness.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
} from '../fixtures/test-doubles.ts';
import { startService } from './service.ts';
import type { ConfiguredService } from './service.ts';

/**
 * Ticket 02: the blocklist CLI as an operator's client of the running service.
 *
 * Every assertion is what a terminal user sees (printed confirmations and one
 * entry per line, exit codes, error text, help) or what the running service
 * then observes (the next poll's suppression, persistence across a restart,
 * lifecycle logs). The CLI never opens SQLite itself.
 */

const ADMIN_TOKEN = 'management-secret';
const BOB = '@bob@fake.example';
const ALICE = '@alice@fake.example';

function configuration(
  dataDirectory: string,
  overrides: Record<string, unknown> = {},
): Configuration {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      adminToken: ADMIN_TOKEN,
      ...overrides,
    }),
  );
}

interface Started {
  readonly service: ConfiguredService;
  readonly extension: FakeExtension;
  readonly transport: ScriptedTransport;
  readonly logger: CollectingLogger;
  readonly clock: FakeClock;
  readonly configPath: string;
  readonly base: string;
  readonly publicUrl: string;
}

interface RunningService {
  readonly directory: string;
  readonly dataDirectory: string;
  /** Start another process over the same real SQLite data directory. */
  start(options?: {
    readonly items?: readonly FakeItem[];
    readonly logger?: CollectingLogger;
    readonly publicUrl?: string;
    readonly adminToken?: string;
  }): Promise<Started>;
}

async function runningService(t: TestContext): Promise<RunningService> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-blocklist-'));
  const dataDirectory = join(directory, 'data');
  const services: ConfiguredService[] = [];
  t.after(async () => {
    for (const service of services) await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    dataDirectory,
    async start(options = {}): Promise<Started> {
      const clock = new FakeClock('2026-01-01T00:00:00.000Z');
      const logger = options.logger ?? new CollectingLogger();
      const transport = new ScriptedTransport();
      const extension = fakeExtension({ id: 'fake', items: options.items ?? [] });
      const registry = new ExtensionRegistry();
      registry.register(extension);
      registry.register(fakeExtension({ id: 'chat' }));
      registry.register(fakeExtension({ id: 'social' }));
      registry.register(fakeExtension({ id: 'social-work' }));
      const publicUrl = options.publicUrl ?? 'https://public.example';
      const service = await startService({
        config: configuration(dataDirectory, { publicUrl }),
        credentialCipher: testCredentialCipher(),
        registry,
        transport,
        clock,
        logger,
        deliveryIntervalMs: 60_000,
      });
      services.push(service);
      // The service bound an ephemeral port; the CLI finds it through the same
      // configuration shape a real installation uses, at the actual address.
      const configPath = join(directory, `client-${services.length}.json`);
      writeFileSync(
        configPath,
        JSON.stringify({
          ownSites: ['own.example'],
          publicUrl,
          dataDir: dataDirectory,
          listen: `127.0.0.1:${service.address.port}`,
          adminToken: options.adminToken ?? ADMIN_TOKEN,
        }),
        'utf8',
      );
      return {
        service,
        extension,
        transport,
        logger,
        clock,
        configPath,
        base: `http://127.0.0.1:${service.address.port}`,
        publicUrl,
      };
    },
  };
}

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function cli(
  argv: readonly string[],
  options: { readonly cwd: string; readonly stdin?: string },
): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    cwd: options.cwd,
    env: { LUIGI_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    stdin: options.stdin,
  });
  return { code, stdout, stderr };
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  what: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
}

test('blocklist list on an empty blocklist says so and help lists the blocklist commands', async (t) => {
  const running = await runningService(t);
  const { configPath } = await running.start();

  const empty = await cli(['blocklist', 'list', '--config', configPath], {
    cwd: running.directory,
  });
  assert.equal(empty.code, 0, empty.stderr);
  assert.equal(empty.stdout, 'no blocklist entries\n');

  const filteredEmpty = await cli(
    ['blocklist', 'list', 'chat:channel:-1001111', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(filteredEmpty.code, 0, filteredEmpty.stderr);
  assert.equal(filteredEmpty.stdout, 'no blocklist entries for chat:channel:-1001111\n');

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
  for (const line of [
    'blocklist add <scope> <authorIdentity> [--config <path>]',
    'blocklist remove <scope> <authorIdentity> [--config <path>]',
    'blocklist list [<scope>] [--config <path>]',
  ]) {
    assert.ok(helpOut.includes(line), `help lists ${line}`);
  }
});

test('blocklist add, list and remove round-trip through the running service with deterministic, filterable output', async (t) => {
  const running = await runningService(t);
  const { configPath, service } = await running.start();

  // Added out of order to prove output follows repository order:
  // extension id, then channel key, then author identity ascending.
  const added: readonly (readonly [string, string])[] = [
    ['social-work:@alice@instance', BOB],
    ['chat:channel:-1002222', 'chat:520334623'],
    ['chat:channel:-1001111', 'chat:520334623'],
    ['social:@alice@instance', BOB],
    ['chat:channel:-1001111', 'chat:520334624'],
  ];
  for (const [scope, authorIdentity] of added) {
    const result = await cli(
      ['blocklist', 'add', scope, authorIdentity, '--config', configPath],
      { cwd: running.directory },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `added blocklist entry ${scope} ${authorIdentity}\n`);
    assert.equal(result.stderr, '');
  }

  const all = await cli(['blocklist', 'list', '--config', configPath], {
    cwd: running.directory,
  });
  assert.equal(all.code, 0, all.stderr);
  assert.equal(
    all.stdout,
    [
      'chat:channel:-1001111 chat:520334623',
      'chat:channel:-1001111 chat:520334624',
      'chat:channel:-1002222 chat:520334623',
      'social:@alice@instance @bob@fake.example',
      'social-work:@alice@instance @bob@fake.example',
    ].join('\n') + '\n',
  );

  const filtered = await cli(
    ['blocklist', 'list', 'chat:channel:-1001111', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(filtered.code, 0, filtered.stderr);
  assert.equal(
    filtered.stdout,
    'chat:channel:-1001111 chat:520334623\nchat:channel:-1001111 chat:520334624\n',
  );

  // Duplicate add is idempotent from the caller's point of view: the same
  // confirmation and the same stored set.
  const duplicate = await cli(
    ['blocklist', 'add', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(duplicate.code, 0, duplicate.stderr);
  assert.equal(duplicate.stdout, 'added blocklist entry chat:channel:-1001111 chat:520334623\n');

  // A padded author identity is trimmed by the service; the confirmation shows
  // the canonical stored value rather than the raw argument.
  const padded = await cli(
    ['blocklist', 'add', 'social:@alice@instance', `  ${BOB}  `, '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(padded.code, 0, padded.stderr);
  assert.equal(padded.stdout, `added blocklist entry social:@alice@instance ${BOB}\n`);

  const removed = await cli(
    ['blocklist', 'remove', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(
    removed.stdout,
    'removed blocklist entry chat:channel:-1001111 chat:520334623\n',
  );

  const afterRemove = await cli(
    ['blocklist', 'list', 'chat:channel:-1001111', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(afterRemove.code, 0, afterRemove.stderr);
  assert.equal(afterRemove.stdout, 'chat:channel:-1001111 chat:520334624\n');

  // Repeating a remove is harmless and says clearly that nothing was there.
  const removedAgain = await cli(
    ['blocklist', 'remove', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(removedAgain.code, 0, removedAgain.stderr);
  assert.equal(
    removedAgain.stdout,
    'no blocklist entry for chat:channel:-1001111 chat:520334623\n',
  );

  const finalList = await cli(['blocklist', 'list', '--config', configPath], {
    cwd: running.directory,
  });
  assert.equal(finalList.code, 0, finalList.stderr);
  assert.equal(
    finalList.stdout,
    [
      'chat:channel:-1001111 chat:520334624',
      'chat:channel:-1002222 chat:520334623',
      'social:@alice@instance @bob@fake.example',
      'social-work:@alice@instance @bob@fake.example',
    ].join('\n') + '\n',
  );
  assert.equal(
    (await service.repository.listBlocklistEntries()).length,
    4,
    'the entries live in the running service, not a CLI-side copy',
  );
});

test('invalid scope, identity, usage and API errors exit non-zero with the problem named and store nothing', async (t) => {
  const running = await runningService(t);
  const { configPath, service } = await running.start();

  const apiErrorCases: { readonly argv: readonly string[]; readonly pattern: RegExp }[] = [
    { argv: ['blocklist', 'add', 'chat', 'chat:520334623'], pattern: /scope/i },
    { argv: ['blocklist', 'add', ':channel:-1001111', 'chat:520334623'], pattern: /scope/i },
    { argv: ['blocklist', 'add', 'chat:channel:-1001111', '   '], pattern: /authorIdentity/ },
    {
      argv: ['blocklist', 'add', 'unknown:channel:-1001111', 'chat:520334623'],
      pattern: /unknown/,
    },
    { argv: ['blocklist', 'list', 'chat'], pattern: /scope/i },
    { argv: ['blocklist', 'remove', 'chat', 'chat:520334623'], pattern: /scope/i },
    { argv: ['blocklist', 'remove', 'chat:channel:-1001111', '  '], pattern: /authorIdentity/ },
  ];
  for (const { argv, pattern } of apiErrorCases) {
    const result = await cli([...argv, '--config', configPath], { cwd: running.directory });
    assert.equal(result.code, 1, argv.join(' '));
    assert.equal(result.stdout, '', `${argv.join(' ')} prints no success confirmation`);
    assert.match(
      result.stderr,
      pattern,
      `${argv.join(' ')} names the invalid input: ${result.stderr}`,
    );
  }
  assert.equal(
    (await service.repository.listBlocklistEntries()).length,
    0,
    'no invalid request stored anything',
  );

  const usageCases: { readonly argv: readonly string[]; readonly pattern: RegExp }[] = [
    { argv: ['blocklist'], pattern: /subcommand/ },
    { argv: ['blocklist', 'add', 'chat:channel:-1001111'], pattern: /author identity/i },
    { argv: ['blocklist', 'remove', 'chat:channel:-1001111'], pattern: /author identity/i },
    {
      argv: ['blocklist', 'add', 'chat:channel:-1001111', 'chat:520334623', 'extra'],
      pattern: /unexpected argument/,
    },
    {
      argv: ['blocklist', 'remove', 'chat:channel:-1001111', 'chat:520334623', 'extra'],
      pattern: /unexpected argument/,
    },
    { argv: ['blocklist', 'list', 'chat:channel:-1001111', 'extra'], pattern: /unexpected argument/ },
    { argv: ['blocklist', 'block', 'chat:channel:-1001111'], pattern: /subcommand/ },
  ];
  for (const { argv, pattern } of usageCases) {
    const result = await cli([...argv, '--config', configPath], { cwd: running.directory });
    assert.equal(result.code, 1, argv.join(' '));
    assert.equal(result.stdout, '');
    assert.match(
      result.stderr,
      pattern,
      `${argv.join(' ')} names the usage problem: ${result.stderr}`,
    );
  }

  // A wrong management token fails through the existing admin-client check
  // before any blocklist route is reached.
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  const wrongTokenConfig = join(running.directory, 'wrong-token.json');
  writeFileSync(
    wrongTokenConfig,
    JSON.stringify({ ...config, adminToken: 'not-the-token' }),
    'utf8',
  );
  const wrongToken = await cli(['blocklist', 'list', '--config', wrongTokenConfig], {
    cwd: running.directory,
  });
  assert.equal(wrongToken.code, 1);
  assert.match(wrongToken.stderr, /rejected the request \(401/i);
  assert.match(wrongToken.stderr, /adminToken/);
});

test('every blocklist subcommand with the service not running exits non-zero like existing client commands', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-blocklist-stopped-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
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
  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: join(directory, 'data'),
      listen: `127.0.0.1:${port}`,
      adminToken: ADMIN_TOKEN,
    }),
    'utf8',
  );

  for (const argv of [
    ['blocklist', 'list', '--config', configPath],
    ['blocklist', 'list', 'chat:channel:-1001111', '--config', configPath],
    ['blocklist', 'add', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
    ['blocklist', 'remove', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
  ]) {
    const result = await cli(argv, { cwd: directory });
    assert.equal(result.code, 1, `${argv.join(' ')} exits non-zero`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /not running/i);
    assert.match(result.stderr, /luigi serve --config/);
  }
});

test('a CLI add suppresses the next poll without restart, a CLI remove allows it, and entries persist across a real SQLite restart', async (t) => {
  const running = await runningService(t);
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });

  const added = await cli(
    ['blocklist', 'add', `fake:${ALICE}`, BOB, '--config', first.configPath],
    { cwd: running.directory },
  );
  assert.equal(added.code, 0, added.stderr);
  assert.equal(added.stdout, `added blocklist entry fake:${ALICE} ${BOB}\n`);

  first.extension.setItems([
    item({ id: 'like-blocked', author: BOB, links: [link('https://own.example/post/1')] }),
  ]);
  const blocked = await first.service.pipeline.recordPoll(account.id);
  assert.equal(blocked.suppressed, 1);
  assert.equal(blocked.created, 0);
  assert.equal(first.transport.requests.length, 0);
  assert.deepEqual(await first.service.repository.listInteractions(account.id), []);
  assert.ok(
    first.service.pipeline
      .examinedWithoutWebmention()
      .some(
        (examined) =>
          examined.channelScope === `fake:${ALICE}` && /blocklist/i.test(examined.reason),
      ),
    'the blocked observation is explained in the examined window',
  );

  const removed = await cli(
    ['blocklist', 'remove', `fake:${ALICE}`, BOB, '--config', first.configPath],
    { cwd: running.directory },
  );
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(removed.stdout, `removed blocklist entry fake:${ALICE} ${BOB}\n`);

  const allowed = await first.service.pipeline.recordPoll(account.id);
  assert.equal(allowed.suppressed, 0);
  assert.equal(allowed.created, 1);
  assert.equal(first.transport.requests.length, 1);

  // Park a channel-scoped entry through the CLI, then stop the service.
  const persisted = await cli(
    ['blocklist', 'add', 'fake:channel:ops', BOB, '--config', first.configPath],
    { cwd: running.directory },
  );
  assert.equal(persisted.code, 0, persisted.stderr);
  assert.equal(persisted.stdout, `added blocklist entry fake:channel:ops ${BOB}\n`);
  await first.service.stop();

  // A new process over the same real SQLite data directory lists the entry and
  // enforces it on its next poll.
  const second = await running.start();
  await waitFor(async () => {
    const current = await second.service.repository.getSiloAccount(account.id);
    return current?.nextPollAt !== undefined;
  }, 'the restarted scheduler to settle');

  const listed = await cli(['blocklist', 'list', '--config', second.configPath], {
    cwd: running.directory,
  });
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout, `fake:channel:ops ${BOB}\n`);

  second.extension.setItems([
    item({
      id: 'like-after-restart',
      author: BOB,
      channelKey: 'channel:ops',
      links: [link('https://own.example/post/2')],
    }),
  ]);
  const afterRestart = await second.service.pipeline.recordPoll(account.id);
  assert.equal(afterRestart.suppressed, 1);
  assert.equal(afterRestart.created, 0);
  assert.equal(second.transport.requests.length, 0);
});

test('CLI add and remove write structured lifecycle logs naming the scope and author identity without the admin token', async (t) => {
  const running = await runningService(t);
  const logger = new CollectingLogger();
  const { configPath } = await running.start({ logger });

  const added = await cli(
    ['blocklist', 'add', 'chat:channel:-1001111', '  chat:520334623  ', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(added.code, 0, added.stderr);
  const addedLogs = logger.entries.filter(
    (entry) => entry.message === 'account blocklist entry added',
  );
  assert.equal(addedLogs.length, 1);
  assert.equal(addedLogs[0]?.level, 'info');
  assert.deepEqual(addedLogs[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
  });

  // A duplicate add is a no-op and leaves no extra lifecycle event.
  const duplicate = await cli(
    ['blocklist', 'add', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(duplicate.code, 0, duplicate.stderr);
  assert.equal(
    logger.entries.filter((entry) => entry.message === 'account blocklist entry added').length,
    1,
    'a duplicate CLI add emits no lifecycle event',
  );

  const removed = await cli(
    ['blocklist', 'remove', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(removed.code, 0, removed.stderr);
  const removedLogs = logger.entries.filter(
    (entry) => entry.message === 'account blocklist entry removed',
  );
  assert.equal(removedLogs.length, 1);
  assert.equal(removedLogs[0]?.level, 'info');
  assert.deepEqual(removedLogs[0]?.data, {
    channelScope: 'chat:channel:-1001111',
    extensionId: 'chat',
    channelKey: 'channel:-1001111',
    authorIdentity: 'chat:520334623',
    removed: true,
  });

  // Repeating the remove is harmless and changes nothing, so nothing is logged.
  const missing = await cli(
    ['blocklist', 'remove', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(missing.code, 0, missing.stderr);
  assert.equal(
    missing.stdout,
    'no blocklist entry for chat:channel:-1001111 chat:520334623\n',
  );
  const repeatLogs = logger.entries.filter(
    (entry) => entry.message === 'account blocklist entry removed',
  );
  assert.equal(repeatLogs.length, 1, 'a no-op CLI removal emits no lifecycle event');

  assert.equal(JSON.stringify(logger.entries).includes(ADMIN_TOKEN), false);
});

test('blocklist CLI commands follow the configured admin base path', async (t) => {
  const running = await runningService(t);
  const { configPath, base } = await running.start({
    publicUrl: 'https://public.example/luigi',
  });

  const added = await cli(
    ['blocklist', 'add', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(added.code, 0, added.stderr);
  assert.equal(added.stdout, 'added blocklist entry chat:channel:-1001111 chat:520334623\n');

  const listed = await cli(['blocklist', 'list', '--config', configPath], {
    cwd: running.directory,
  });
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout, 'chat:channel:-1001111 chat:520334623\n');

  // The entry lives behind the prefixed admin root; the unprefixed path has no alias.
  const prefixed = await fetch(`${base}/luigi/admin/api/blocklist`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(prefixed.status, 200);
  const body = (await prefixed.json()) as {
    count: number;
    entries: { scope: string; authorIdentity: string }[];
  };
  assert.equal(body.count, 1);
  assert.equal(body.entries[0]?.scope, 'chat:channel:-1001111');
  assert.equal(body.entries[0]?.authorIdentity, 'chat:520334623');
  const unprefixed = await fetch(`${base}/admin/api/blocklist`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(unprefixed.status, 404);

  const removed = await cli(
    ['blocklist', 'remove', 'chat:channel:-1001111', 'chat:520334623', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(removed.stdout, 'removed blocklist entry chat:channel:-1001111 chat:520334623\n');

  const empty = await cli(
    ['blocklist', 'list', 'chat:channel:-1001111', '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(empty.code, 0, empty.stderr);
  assert.equal(empty.stdout, 'no blocklist entries for chat:channel:-1001111\n');
});
