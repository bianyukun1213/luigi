import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runCli } from '../../src/cli.ts';
import { REQUIRED_EXTENSIONS } from '../support/fixtures/command-message-fixtures.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { adminEnvironment, item, link } from '../support/harness/harness.ts';
import {
  ADMIN_TOKEN,
  authHeaders,
  closedLoopbackPort,
  runCliResult as cli,
  runningService,
} from '../support/harness/running-service.ts';
import { refusingLoopbackPort } from '../support/harness/refusing-loopback-port.ts';
import { CollectingLogger } from '../support/doubles/test-doubles.ts';

/**
 * Ticket 02: the blocklist CLI as an operator's client of the running service.
 *
 * Every assertion is what a terminal user sees (printed confirmations and one
 * entry per line, exit codes, error text, help) or what the running service
 * then observes (the next poll's suppression, persistence across a restart,
 * lifecycle logs). The CLI never opens SQLite itself.
 */

const BOB = '@bob@fake.example';
const ALICE = '@alice@fake.example';

function runningBlocklistCli(t: TestContext) {
  return runningService(t, {
    prefix: 'luigi-cli-blocklist-',
    service: { deliveryIntervalMs: 60_000 },
    extensions: ({ items }) => ({
      extension: fakeExtension({ id: 'fake', items }),
      chat: fakeExtension({ id: 'chat', supportsExtensionWideBlocklist: true }),
      social: fakeExtension({ id: 'social' }),
      'social-work': fakeExtension({ id: 'social-work' }),
    }),
  });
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
  const running = runningBlocklistCli(t);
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
  const help = await runCli(['blocklist', '--help'], {
    stdout: (text) => {
      helpOut += text;
    },
    stderr: (text) => {
      helpErr += text;
    },
  });
  assert.equal(help, 0);
  assert.equal(helpErr, '');
  assert.match(helpOut, /^Usage: luigi blocklist \[options\] \[command\]$/m);
  for (const line of [
    'add <scope> <authorIdentity>',
    'remove <scope> <authorIdentity>',
    'list [scope]',
  ]) {
    assert.ok(helpOut.includes(line), `help lists ${line}`);
  }
});

test('blocklist add, list and remove round-trip through the running service with deterministic, filterable output', async (t) => {
  const running = runningBlocklistCli(t);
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
  const running = runningBlocklistCli(t);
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
    { argv: ['blocklist'], pattern: /^Usage: luigi blocklist \[options\] \[command\]/ },
    { argv: ['blocklist', 'add', 'chat:channel:-1001111'], pattern: /missing required argument 'authorIdentity'/ },
    { argv: ['blocklist', 'remove', 'chat:channel:-1001111'], pattern: /missing required argument 'authorIdentity'/ },
    {
      argv: ['blocklist', 'add', 'chat:channel:-1001111', 'chat:520334623', 'extra'],
      pattern: /too many arguments/,
    },
    {
      argv: ['blocklist', 'remove', 'chat:channel:-1001111', 'chat:520334623', 'extra'],
      pattern: /too many arguments/,
    },
    { argv: ['blocklist', 'list', 'chat:channel:-1001111', 'extra'], pattern: /too many arguments/ },
    { argv: ['blocklist', 'block', 'chat:channel:-1001111'], pattern: /unknown command 'block'/ },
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
  const wrongToken = await cli(['blocklist', 'list', '--config', configPath], {
    cwd: running.directory,
    env: adminEnvironment('not-the-token'),
  });
  assert.equal(wrongToken.code, 1);
  assert.equal(wrongToken.stdout, '');
  assert.match(wrongToken.stderr, /rejected the request \(401/i);
  assert.match(wrongToken.stderr, /LUIGI_ADMIN_TOKEN/);
});

test('every blocklist subcommand with the service not running exits non-zero like existing client commands', async (t) => {
  const scratch = runningService(t, { prefix: 'luigi-cli-blocklist-stopped-' });
  const directory = scratch.directory;
  const port = await refusingLoopbackPort(t);
  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: scratch.dataDirectory,
      listen: `127.0.0.1:${port}`,
      extensions: REQUIRED_EXTENSIONS,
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
  const running = runningBlocklistCli(t);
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
  const running = runningBlocklistCli(t);
  const logger = new CollectingLogger();
  const { configPath } = await running.start({ service: { logger } });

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
  const running = runningBlocklistCli(t);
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
  const prefixed = await fetch(`${base}/luigi/admin/api/blocklist-entries`, {
    headers: authHeaders(),
  });
  assert.equal(prefixed.status, 200);
  const body = (await prefixed.json()) as {
    items: { scope: string; authorIdentity: string }[];
  };
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0]?.scope, 'chat:channel:-1001111');
  assert.equal(body.items[0]?.authorIdentity, 'chat:520334623');
  const unprefixed = await fetch(`${base}/admin/api/blocklist-entries`, {
    headers: authHeaders(),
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

test('blocklist add, list and remove accept a supporting extension wildcard while wildcard scopes for other extensions exit non-zero and write nothing', async (t) => {
  const running = runningBlocklistCli(t);
  const { configPath, service } = await running.start();
  const author = 'chat:501';
  const wildcardScope = 'chat:*';
  const exactScope = 'chat:channel:-1001111';

  const added = await cli(
    ['blocklist', 'add', wildcardScope, author, '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(added.code, 0, added.stderr);
  assert.equal(added.stdout, `added blocklist entry ${wildcardScope} ${author}\n`);
  assert.equal(added.stderr, '');

  const duplicate = await cli(
    ['blocklist', 'add', wildcardScope, `  ${author}  `, '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(duplicate.code, 0, duplicate.stderr);
  assert.equal(duplicate.stdout, `added blocklist entry ${wildcardScope} ${author}\n`);

  const exact = await cli(
    ['blocklist', 'add', exactScope, author, '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(exact.code, 0, exact.stderr);
  assert.equal(exact.stdout, `added blocklist entry ${exactScope} ${author}\n`);

  const listedAll = await cli(['blocklist', 'list', '--config', configPath], {
    cwd: running.directory,
  });
  assert.equal(listedAll.code, 0, listedAll.stderr);
  assert.equal(listedAll.stdout, `${wildcardScope} ${author}\n${exactScope} ${author}\n`);

  const listedWildcard = await cli(
    ['blocklist', 'list', wildcardScope, '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(listedWildcard.code, 0, listedWildcard.stderr);
  assert.equal(listedWildcard.stdout, `${wildcardScope} ${author}\n`);

  const removed = await cli(
    ['blocklist', 'remove', wildcardScope, author, '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(removed.stdout, `removed blocklist entry ${wildcardScope} ${author}\n`);
  const removedAgain = await cli(
    ['blocklist', 'remove', wildcardScope, author, '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(removedAgain.code, 0, removedAgain.stderr);
  assert.equal(
    removedAgain.stdout,
    `no blocklist entry for ${wildcardScope} ${author}\n`,
  );

  const listedExact = await cli(
    ['blocklist', 'list', exactScope, '--config', configPath],
    { cwd: running.directory },
  );
  assert.equal(listedExact.code, 0, listedExact.stderr);
  assert.equal(
    listedExact.stdout,
    `${exactScope} ${author}\n`,
    'removing only the extension-wide entry leaves the per-channel entry in place',
  );
  assert.deepEqual(
    (await service.repository.listBlocklistEntries()).map(
      (entry) => `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`,
    ),
    [`chat:channel:-1001111 ${author}`],
  );

  const rejectedCases: readonly { readonly argv: readonly string[]; readonly scope: string }[] = [
    { argv: ['blocklist', 'add', 'social:*', '@bob@example.social'], scope: 'social:*' },
    { argv: ['blocklist', 'list', 'social:*'], scope: 'social:*' },
    {
      argv: ['blocklist', 'remove', 'social:*', '@bob@example.social'],
      scope: 'social:*',
    },
    { argv: ['blocklist', 'add', 'social-work:*', '@bob@example.social'], scope: 'social-work:*' },
    { argv: ['blocklist', 'list', 'social-work:*'], scope: 'social-work:*' },
  ];
  for (const { argv, scope } of rejectedCases) {
    const result = await cli([...argv, '--config', configPath], { cwd: running.directory });
    assert.equal(result.code, 1, argv.join(' '));
    assert.equal(result.stdout, '', `${argv.join(' ')} prints no success confirmation`);
    assert.match(result.stderr, /extension-wide/i, `${argv.join(' ')}: ${result.stderr}`);
    assert.ok(result.stderr.includes(scope), `${argv.join(' ')} names ${scope}: ${result.stderr}`);
  }
  assert.deepEqual(
    (await service.repository.listBlocklistEntries()).map(
      (entry) => `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`,
    ),
    [`chat:channel:-1001111 ${author}`],
    'rejected CLI wildcard input stored nothing',
  );
});

test('blocklist CLI commands call the RESTful resources, encode composite keys and map DELETE 404 to the no-entry result', async (t) => {
  const scratch = runningService(t, { prefix: 'luigi-cli-blocklist-rest-' });
  const directory = scratch.directory;
  const port = await closedLoopbackPort();
  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: scratch.dataDirectory,
      listen: `127.0.0.1:${port}`,
      extensions: REQUIRED_EXTENSIONS,
    }),
    'utf8',
  );

  const requests: { readonly method: string; readonly url: string; readonly body: unknown }[] = [];
  let deleteCount = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    requests.push({ method, url, body });
    const json = (status: number, payload: unknown) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const adminRoot = 'http://127.0.0.1:' + String(port) + '/admin';
    if (method === 'GET' && url === `${adminRoot}/api/health`) {
      return json(200, { status: 'ok' });
    }
    if (method === 'POST' && url === `${adminRoot}/api/blocklist-entries`) {
      const payload = body as { scope: string; authorIdentity: string };
      const colon = payload.scope.indexOf(':');
      return json(201, {
        scope: payload.scope,
        extensionId: payload.scope.slice(0, colon),
        channelKey: payload.scope.slice(colon + 1),
        authorIdentity: payload.authorIdentity.trim(),
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    }
    if (method === 'GET' && url.startsWith(`${adminRoot}/api/blocklist-entries`)) {
      return json(200, {
        items: [
          {
            scope: 'chat:channel:-1001111',
            extensionId: 'chat',
            channelKey: 'channel:-1001111',
            authorIdentity: 'chat:520334623',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      });
    }
    if (method === 'DELETE' && url.startsWith(`${adminRoot}/api/blocklist-entries/`)) {
      deleteCount += 1;
      if (deleteCount === 1) return new Response(null, { status: 204 });
      return json(404, {
        statusCode: 404,
        error: 'Not Found',
        message: 'no blocklist entry',
      });
    }
    return json(404, { statusCode: 404, error: 'Not Found', message: 'not found' });
  }) as typeof globalThis.fetch;

  const run = async (argv: readonly string[]) => {
    let stdout = '';
    let stderr = '';
    const code = await runCli([...argv, '--config', configPath], {
      cwd: directory,
      env: adminEnvironment('management-secret'),
      fetch: fetchImpl,
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    return { code, stdout, stderr };
  };

  const added = await run([
    'blocklist',
    'add',
    'chat:channel/a b',
    `  author/x?y  `,
  ]);
  assert.equal(added.code, 0, added.stderr);
  assert.equal(added.stdout, 'added blocklist entry chat:channel/a b author/x?y\n');
  assert.deepEqual(
    requests.find((request) => request.method === 'POST'),
    {
      method: 'POST',
      url: `http://127.0.0.1:${port}/admin/api/blocklist-entries`,
      body: { scope: 'chat:channel/a b', authorIdentity: '  author/x?y  ' },
    },
  );

  const listed = await run(['blocklist', 'list', 'chat:channel:-1001111']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout, 'chat:channel:-1001111 chat:520334623\n');
  assert.equal(
    requests.filter((request) => request.method === 'GET').at(-1)?.url,
    `http://127.0.0.1:${port}/admin/api/blocklist-entries?scope=chat%3Achannel%3A-1001111`,
  );

  const removedSpecial = await run(['blocklist', 'remove', 'chat:channel/a b', 'author/x?y']);
  assert.equal(removedSpecial.code, 0, removedSpecial.stderr);
  assert.equal(removedSpecial.stdout, 'removed blocklist entry chat:channel/a b author/x?y\n');
  assert.equal(
    requests.find((request) => request.method === 'DELETE')?.url,
    `http://127.0.0.1:${port}/admin/api/blocklist-entries/chat/channel%2Fa%20b/author%2Fx%3Fy`,
    'each composite-key path segment is URL-encoded',
  );

  const absent = await run(['blocklist', 'remove', 'chat:channel:-1001111', 'chat:520334623']);
  assert.equal(absent.code, 0, absent.stderr);
  assert.equal(absent.stderr, '');
  assert.equal(
    absent.stdout,
    'no blocklist entry for chat:channel:-1001111 chat:520334623\n',
    'DELETE 404 maps to the existing no-entry output',
  );
});
