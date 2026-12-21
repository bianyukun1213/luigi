import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { runCli } from '../cli.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { adminEnvironment, item, link } from '../fixtures/harness.ts';
import {
  closedLoopbackPort,
  rewriteClientConfig,
  runCliResult as cli,
  runningService,
} from '../fixtures/running-service.ts';

/**
 * Ticket 02: `luigi authors list` as an operator's client of the running
 * service through the existing admin API. It prints deterministic, readable
 * lines and never opens SQLite itself.
 */

function runningAuthorsCli(t: TestContext) {
  return runningService(t, {
    prefix: 'luigi-cli-authors-',
    service: { deliveryIntervalMs: 60_000 },
    extensions: ({ items }) => ({
      fake: fakeExtension({ id: 'fake', items }),
      chat: fakeExtension({ id: 'chat' }),
    }),
  });
}

type Started = Awaited<ReturnType<ReturnType<typeof runningAuthorsCli>['start']>>;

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
  const running = runningAuthorsCli(t);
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
  const running = runningAuthorsCli(t);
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
  const running = runningAuthorsCli(t);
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

  const wrongToken = await cli(['authors', 'list', '--config', started.configPath], {
    cwd: running.directory,
    env: adminEnvironment('not-the-token'),
  });
  assert.equal(wrongToken.code, 1);
  assert.equal(wrongToken.stdout, '');
  assert.match(wrongToken.stderr, /rejected the request \(401/i);
  assert.match(wrongToken.stderr, /LUIGI_ADMIN_TOKEN/);

  const blankFilter = await cli(
    ['authors', 'list', '--extension', '   ', '--config', started.configPath],
    running.directory,
  );
  assert.equal(blankFilter.code, 1);
  assert.equal(blankFilter.stdout, '');
  assert.equal(
    blankFilter.stderr,
    'luigi: extension must be a non-empty string\n',
    'the CLI surfaces the standard error message on a public 400',
  );

  const port = await closedLoopbackPort();
  const stoppedConfig = rewriteClientConfig(started.configPath, 'stopped.json', {
    listen: `127.0.0.1:${port}`,
  });
  const unreachable = await cli(['authors', 'list', '--config', stoppedConfig], running.directory);
  assert.equal(unreachable.code, 1);
  assert.equal(unreachable.stdout, '');
  assert.match(unreachable.stderr, /not running/i);
  assert.match(unreachable.stderr, /luigi serve --config/);
});
