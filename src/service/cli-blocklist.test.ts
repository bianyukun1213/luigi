import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runCli } from '../cli.ts';
import { REQUIRED_EXTENSIONS } from '../extensions/command-message-fixtures.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { item, link } from '../fixtures/harness.ts';
import {
  ADMIN_TOKEN,
  authHeaders,
  closedLoopbackPort,
  rewriteClientConfig,
  runCliResult as cli,
  runningService,
} from '../fixtures/running-service.ts';
import { CollectingLogger } from '../fixtures/test-doubles.ts';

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
  const wrongTokenConfig = rewriteClientConfig(configPath, 'wrong-token.json', {
    adminToken: 'not-the-token',
  });
  const wrongToken = await cli(['blocklist', 'list', '--config', wrongTokenConfig], {
    cwd: running.directory,
  });
  assert.equal(wrongToken.code, 1);
  assert.match(wrongToken.stderr, /rejected the request \(401/i);
  assert.match(wrongToken.stderr, /adminToken/);
});

test('every blocklist subcommand with the service not running exits non-zero like existing client commands', async (t) => {
  const scratch = runningService(t, { prefix: 'luigi-cli-blocklist-stopped-' });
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
          adminToken: ADMIN_TOKEN,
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
  const prefixed = await fetch(`${base}/luigi/admin/api/blocklist`, {
    headers: authHeaders(),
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
