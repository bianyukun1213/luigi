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
 * Ticket 02: `luigi authors list` as an operator's client of the running
 * service through the existing admin API. It prints deterministic, readable
 * lines and never opens SQLite itself.
 */

const ADMIN_TOKEN = 'management-secret';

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
  readonly fake: FakeExtension;
  readonly chat: FakeExtension;
  readonly configPath: string;
}

interface RunningService {
  readonly directory: string;
  start(options?: { readonly items?: readonly FakeItem[] }): Promise<Started>;
}

async function runningService(t: TestContext): Promise<RunningService> {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-cli-authors-'));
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
      const fake = fakeExtension({ id: 'fake', items: options.items ?? [] });
      const chat = fakeExtension({ id: 'chat' });
      const registry = new ExtensionRegistry();
      registry.register(fake);
      registry.register(chat);
      const service = await startService({
        config: configuration(dataDirectory),
        credentialCipher: testCredentialCipher(),
        registry,
        transport: new ScriptedTransport(),
        clock,
        logger: new CollectingLogger(),
        deliveryIntervalMs: 60_000,
      });
      services.push(service);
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
      return { service, fake, chat, configPath };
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

const BOB_LINE =
  'fake bob-native fake:bob displayName="Bob B." handle="@bob@fake.example" profileUrl="https://fake.example/@bob"\n';
const CAROL_LINE = 'fake carol-native fake:carol displayName="Carol"\n';
const DANA_LINE =
  'chat 501 chat:501 displayName="Dana" handle="@dana" profileUrl="https://t.me/dana"\n';

async function seedAuthors(started: Started): Promise<void> {
  const { service, fake, chat } = started;
  const fakeAccount = await service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'fake-credential',
  });
  const chatAccount = await service.pipeline.connectAccount({
    extensionId: 'chat',
    credential: 'chat-credential',
  });
  fake.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: 'bob-native',
      author: 'fake:bob',
      links: [link('https://own.example/post/1')],
      profile: {
        displayName: 'Bob B.',
        handle: '@bob@fake.example',
        profileUrl: 'https://fake.example/@bob',
      },
    }),
    item({
      id: 'like-2',
      classified: 'like-of',
      nativeId: 'carol-native',
      author: 'fake:carol',
      links: [link('https://own.example/post/2')],
      profile: { displayName: 'Carol' },
    }),
  ]);
  chat.setItems([
    item({
      id: 'reply-1',
      classified: 'in-reply-to',
      nativeId: '501',
      author: 'chat:501',
      links: [link('https://own.example/post/3')],
      profile: { displayName: 'Dana', handle: '@dana', profileUrl: 'https://t.me/dana' },
    }),
  ]);
  await service.pipeline.recordPoll(fakeAccount.id);
  await service.pipeline.recordPoll(chatAccount.id);
}

test('authors list on an empty database says so and help lists the authors command', async (t) => {
  const running = await runningService(t);
  const { configPath } = await running.start();

  const empty = await cli(['authors', 'list', '--config', configPath], running.directory);
  assert.equal(empty.code, 0, empty.stderr);
  assert.equal(empty.stdout, 'no authors\n');
  assert.equal(empty.stderr, '');

  const filteredEmpty = await cli(
    ['authors', 'list', '--extension', 'chat', '--config', configPath],
    running.directory,
  );
  assert.equal(filteredEmpty.code, 0, filteredEmpty.stderr);
  assert.equal(filteredEmpty.stdout, 'no authors for chat\n');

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
  assert.ok(helpOut.includes('authors list [--extension <id>] [--config <path>]'));
});

test('authors list filters through the running service and prints deterministic readable lines', async (t) => {
  const running = await runningService(t);
  const started = await running.start();
  await seedAuthors(started);

  const all = await cli(['authors', 'list', '--config', started.configPath], running.directory);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(all.stderr, '');
  assert.equal(all.stdout, DANA_LINE + BOB_LINE + CAROL_LINE);

  // Repeated calls are identical: ordering comes from the service, not the CLI.
  const repeated = await cli(
    ['authors', 'list', '--config', started.configPath],
    running.directory,
  );
  assert.equal(repeated.stdout, all.stdout);

  const fakeOnly = await cli(
    ['authors', 'list', '--extension', 'fake', '--config', started.configPath],
    running.directory,
  );
  assert.equal(fakeOnly.code, 0, fakeOnly.stderr);
  assert.equal(fakeOnly.stdout, BOB_LINE + CAROL_LINE);

  const chatOnly = await cli(
    ['authors', 'list', '--extension=chat', '--config', started.configPath],
    running.directory,
  );
  assert.equal(chatOnly.code, 0, chatOnly.stderr);
  assert.equal(chatOnly.stdout, DANA_LINE);

  const missing = await cli(
    ['authors', 'list', '--extension', 'missing', '--config', started.configPath],
    running.directory,
  );
  assert.equal(missing.code, 0, missing.stderr);
  assert.equal(missing.stdout, 'no authors for missing\n');
});

test('authors list reports usage errors, a wrong token and an unreachable service like other client commands', async (t) => {
  const running = await runningService(t);
  const started = await running.start();

  for (const { argv, pattern } of [
    { argv: ['authors'], pattern: /subcommand/ },
    { argv: ['authors', 'show'], pattern: /subcommand/ },
    { argv: ['authors', 'list', 'extra'], pattern: /unexpected argument/ },
  ]) {
    const result = await cli([...argv, '--config', started.configPath], running.directory);
    assert.equal(result.code, 1, argv.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, pattern, argv.join(' '));
  }

  const config = JSON.parse(readFileSync(started.configPath, 'utf8')) as Record<string, unknown>;
  const wrongTokenConfig = join(running.directory, 'wrong-token.json');
  writeFileSync(
    wrongTokenConfig,
    JSON.stringify({ ...config, adminToken: 'not-the-token' }),
    'utf8',
  );
  const wrongToken = await cli(
    ['authors', 'list', '--config', wrongTokenConfig],
    running.directory,
  );
  assert.equal(wrongToken.code, 1);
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
  const unreachable = await cli(['authors', 'list', '--config', stoppedConfig], running.directory);
  assert.equal(unreachable.code, 1);
  assert.equal(unreachable.stdout, '');
  assert.match(unreachable.stderr, /not running/i);
  assert.match(unreachable.stderr, /luigi serve --config/);
});
