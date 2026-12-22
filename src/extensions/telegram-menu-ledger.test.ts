import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { telegramExtension } from './telegram.ts';
import type {
  TelegramChat,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramUser,
} from './telegram.ts';
import type { TelegramCommandMessages } from './command-messages.ts';
import { REQUIRED_COMMAND_MESSAGES } from './command-message-fixtures.ts';
import { startFakeTelegramBotApi } from './fake-telegram-bot-api.ts';
import type { FakeTelegramBotApi } from './fake-telegram-bot-api.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { runningService } from '../fixtures/running-service.ts';
import type { SqliteRepository } from '../repository/sqlite.ts';

/**
 * Running-service acceptance tests for the durable Telegram menu ledger:
 * which dedicated languages luigi remembers registering per stable bot identity,
 * how removed languages are deleted until success, and what survives restart,
 * disconnect, reconnect and a crash between the Bot API call and the ledger write.
 */

const TOKEN = '123456:TEST-bot-token';
const ROTATED_TOKEN = '654321:ROTATED-bot-token';
const OWN_TOKEN_BOT: TelegramUser = {
  id: 900,
  is_bot: true,
  first_name: 'Luigi',
  username: 'luigi_test_bot',
};
const BOB: TelegramUser = { id: 501, is_bot: false, first_name: 'Bob' };
const CHANNEL: TelegramChat = {
  id: -1001111,
  type: 'channel',
  title: 'Channel A',
  username: 'channel_a',
};
const GROUP: TelegramChat = { id: -1002222, type: 'supergroup', title: 'Discussion A' };
const OWN_URL = 'https://own.example/posts/1';
const NOW = '2026-01-01T00:00:00.000Z';
const BOT_IDENTITY = 'telegram:private:900';

const DEFAULT_BLOCK: TelegramCommandMessages['default'] = {
  menuDescriptions: {
    webmentionOff: 'DEFAULT menu: turn Webmentions off.',
    webmentionOn: 'DEFAULT menu: turn Webmentions on.',
    webmentionStatus: 'DEFAULT menu: check Webmention status.',
    help: 'DEFAULT menu: show help.',
  },
  helpText: 'DEFAULT help: use /webmention_off, /webmention_on or /help.',
  replies: {
    webmentionDisabled: 'DEFAULT disabled.',
    webmentionAlreadyDisabled: 'DEFAULT already disabled.',
    webmentionEnabled: 'DEFAULT enabled.',
    webmentionAlreadyEnabled: 'DEFAULT already enabled.',
    webmentionStatusDisabled: 'DEFAULT status off.',
    webmentionStatusEnabled: 'DEFAULT status on.',
  },
};
const ZH_BLOCK: TelegramCommandMessages['default'] = {
  menuDescriptions: {
    webmentionOff: '中文菜单：关闭 Webmention。',
    webmentionOn: '中文菜单：开启 Webmention。',
    webmentionStatus: '中文菜单：查询 Webmention 状态。',
    help: '中文菜单：查看帮助。',
  },
  helpText: '中文帮助：使用 /webmention_off、/webmention_on 或 /help。',
  replies: {
    webmentionDisabled: '中文：已关闭。\n第二行',
    webmentionAlreadyDisabled: '中文：本来已关闭。',
    webmentionEnabled: '中文：已开启。',
    webmentionAlreadyEnabled: '中文：本来已开启。',
    webmentionStatusDisabled: '中文：状态已关闭。',
    webmentionStatusEnabled: '中文：状态已开启。',
  },
};
const EN_BLOCK: TelegramCommandMessages['default'] = {
  menuDescriptions: {
    webmentionOff: 'English menu: turn Webmentions off.',
    webmentionOn: 'English menu: turn Webmentions on.',
    webmentionStatus: 'English menu: check Webmention status.',
    help: 'English menu: show help.',
  },
  helpText: 'English help: use /webmention_off, /webmention_on or /help.',
  replies: {
    webmentionDisabled: 'English disabled.',
    webmentionAlreadyDisabled: 'English already disabled.',
    webmentionEnabled: 'English enabled.',
    webmentionAlreadyEnabled: 'English already enabled.',
    webmentionStatusDisabled: 'English status off.',
    webmentionStatusEnabled: 'English status on.',
  },
};

const MULTILINGUAL: TelegramCommandMessages = {
  default: DEFAULT_BLOCK,
  zh: ZH_BLOCK,
  en: EN_BLOCK,
};
const DEFAULT_AND_ZH: TelegramCommandMessages = {
  default: DEFAULT_BLOCK,
  zh: ZH_BLOCK,
};

function runningTelegramService(
  t: TestContext,
  botApi: FakeTelegramBotApi,
  options: {
    readonly commandMessages?:
      | TelegramCommandMessages
      | (() => TelegramCommandMessages);
  } = {},
) {
  return runningService(t, {
    prefix: 'luigi-telegram-menu-ledger-',
    dormant: true,
    service: {
      deliveryIntervalMs: 60_000,
      fetch: globalThis.fetch,
    },
    extensions: ({ items }) => ({
      fake: fakeExtension({ id: 'fake', items }),
      telegram: telegramExtension({
        apiBaseUrl: botApi.origin,
        longPollTimeoutSeconds: 0,
        now: () => new Date(NOW),
        commandMessages:
          (typeof options.commandMessages === 'function'
            ? options.commandMessages()
            : options.commandMessages) ?? REQUIRED_COMMAND_MESSAGES,
      }),
    }),
  });
}

function commandsFor(block: TelegramCommandMessages['default']) {
  return [
    { command: 'webmention_off', description: block.menuDescriptions.webmentionOff },
    { command: 'webmention_on', description: block.menuDescriptions.webmentionOn },
    { command: 'webmention_status', description: block.menuDescriptions.webmentionStatus },
    { command: 'help', description: block.menuDescriptions.help },
  ];
}

async function ledgerKeys(repository: SqliteRepository): Promise<string[]> {
  const entries = await repository.listRegistrationLedgerEntries({
    extensionId: 'telegram',
    identityAccount: BOT_IDENTITY,
  });
  return entries.map((entry) => entry.registrationKey);
}

async function allLedgerEntries(repository: SqliteRepository) {
  return await repository.listRegistrationLedgerEntries();
}

function channelPost(channel: TelegramChat, messageId: number, url: string): TelegramMessage {
  const text = `A new article: ${url}`;
  const offset = text.indexOf(url);
  const entities: TelegramMessageEntity[] = [
    { type: 'url', offset, length: url.length },
  ];
  return {
    message_id: messageId,
    date: 1_000,
    chat: channel,
    sender_chat: channel,
    text,
    entities,
  };
}

function directComment(
  post: TelegramMessage,
  messageId: number,
  from: TelegramUser,
  text: string,
): TelegramMessage {
  return {
    message_id: messageId,
    date: 1_002,
    chat: GROUP,
    from,
    text,
    reply_to_message: {
      message_id: 500,
      date: post.date,
      chat: GROUP,
      sender_chat: CHANNEL,
      is_automatic_forward: true,
      forward_origin: {
        type: 'channel',
        date: post.date,
        chat: CHANNEL,
        message_id: post.message_id,
      },
      text: post.text,
      entities: post.entities,
    },
    message_thread_id: 500,
  };
}

function privateMessage(
  from: TelegramUser,
  text: string,
  messageId = 9_001,
): TelegramMessage {
  return {
    message_id: messageId,
    date: 1_003,
    chat: { id: from.id, type: 'private' },
    from,
    text,
  };
}

/** Run one statement against the service's SQLite file from another connection. */
function rawExecFile(file: string, sql: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(sql);
  } finally {
    db.close();
  }
}

function injectLedgerWriteFailure(file: string, operation: 'INSERT' | 'DELETE'): void {
  rawExecFile(
    file,
    `CREATE TRIGGER fail_registration_ledger_${operation.toLowerCase()}
       BEFORE ${operation} ON extension_registration_ledger
     BEGIN
       SELECT RAISE(ABORT, 'injected ledger write failure');
     END`,
  );
}

function clearLedgerWriteFailure(file: string, operation: 'INSERT' | 'DELETE'): void {
  rawExecFile(
    file,
    `DROP TRIGGER IF EXISTS fail_registration_ledger_${operation.toLowerCase()}`,
  );
}

/**
 * Keep a restarted service's first immediate scheduler pass from racing the
 * test's explicit recordPoll calls. The account stays connected and pollable;
 * only its next automatic poll time is in the future.
 */
async function postponeAutomaticPoll(
  repository: SqliteRepository,
  accountId: string,
): Promise<void> {
  const account = await repository.getSiloAccount(accountId);
  assert.ok(account !== undefined);
  await repository.updateSiloAccount({
    ...account,
    nextPollAt: new Date('2030-01-01T00:00:00.000Z'),
    pollIntervalMs: 60_000,
  });
}

test('successful dedicated menu registrations are recorded per stable bot identity, default is never recorded, and a failed language is recorded only after retry succeeds', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  api.failNext('setMyCommands', {
    kind: 'http',
    status: 500,
    languageCode: 'zh',
    times: 1,
  });
  const running = runningTelegramService(t, api, { commandMessages: MULTILINGUAL });
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.equal(account.identity.accountId, BOT_IDENTITY);

  // default succeeded but is never recorded; zh failed and is not recorded;
  // only en succeeded as a dedicated language.
  assert.deepEqual(await ledgerKeys(started.service.repository), ['en']);
  assert.deepEqual(
    (await allLedgerEntries(started.service.repository)).map(
      (entry) => `${entry.extensionId} ${entry.identityAccount} ${entry.registrationKey}`,
    ),
    [`telegram ${BOT_IDENTITY} en`],
  );
  assert.deepEqual(
    await started.service.repository.listRegistrationLedgerEntries({
      extensionId: 'telegram',
      identityAccount: 'telegram:900',
    }),
    [],
    'no ledger row is keyed by the retired bare numeric account identity',
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(DEFAULT_BLOCK),
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'),
    commandsFor(EN_BLOCK),
  );
  assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'), undefined);

  await started.service.pipeline.recordPoll(account.id);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  assert.deepEqual(await ledgerKeys(started.service.repository), ['en', 'zh']);
  assert.equal(
    (await allLedgerEntries(started.service.repository)).some(
      (entry) => entry.registrationKey === 'default',
    ),
    false,
  );
  await started.service.pipeline.recordPoll(account.id);
  assert.deepEqual(await ledgerKeys(started.service.repository), ['en', 'zh']);
  const setZhAttempts = api.calls.filter(
    (call) => call.method === 'setMyCommands' && call.params.get('language_code') === 'zh',
  );
  assert.equal(
    setZhAttempts.length,
    2,
    'the failed set was attempted once at connect and once as a retry',
  );
});

test('the ledger persists through SQLite close/reopen and restart reasserts changed descriptions without duplicating or rewriting records', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  let messages: TelegramCommandMessages = MULTILINGUAL;
  const running = runningTelegramService(t, api, { commandMessages: () => messages });
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const before = await allLedgerEntries(first.service.repository);
  assert.deepEqual(
    before.map((entry) => entry.registrationKey),
    ['en', 'zh'],
  );
  await postponeAutomaticPoll(first.service.repository, account.id);
  await first.service.stop();

  const updatedDefault = {
    ...DEFAULT_BLOCK,
    menuDescriptions: {
      webmentionOff: 'Updated default off menu after restart.',
      webmentionOn: 'Updated default on menu after restart.',
      webmentionStatus: 'Updated default status menu after restart.',
      help: 'Updated default help menu after restart.',
    },
    helpText: 'Updated default help text after restart.',
  };
  messages = { default: updatedDefault, zh: ZH_BLOCK, en: EN_BLOCK };
  const callsBeforeRestart = api.calls.length;
  const second = await running.start();
  const restartAttempts = api.calls
    .slice(callsBeforeRestart)
    .filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands');
  assert.deepEqual(
    restartAttempts.map((call) => [
      call.method,
      call.params.get('language_code') ?? null,
      call.params.get('commands'),
    ]),
    [
      [
        'setMyCommands',
        null,
        JSON.stringify(commandsFor(updatedDefault)),
      ],
      [
        'setMyCommands',
        'zh',
        JSON.stringify(commandsFor(ZH_BLOCK)),
      ],
      [
        'setMyCommands',
        'en',
        JSON.stringify(commandsFor(EN_BLOCK)),
      ],
    ],
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(updatedDefault),
  );
  assert.deepEqual(
    await allLedgerEntries(second.service.repository),
    before,
    'the reopened ledger holds the same rows with their original timestamps and no duplicates',
  );
  assert.deepEqual(await ledgerKeys(second.service.repository), ['en', 'zh']);
});

test('transient and rate-limited delete failures retry only the failed language on later polls without resending successful siblings and without affecting polling, comments, delivery, commands or blocklist state', async (t) => {
  const failures = [
    { name: 'server error 503', failure: { kind: 'http' as const, status: 503 } },
    {
      name: 'rate limit 429',
      failure: {
        kind: 'http' as const,
        status: 429,
        body: {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry later',
          parameters: { retry_after: 1 },
        },
      },
    },
    { name: 'network transport failure', failure: { kind: 'network' as const } },
    { name: 'malformed response', failure: { kind: 'malformed' as const } },
  ];
  for (const testCase of failures) {
    await t.test(testCase.name, async (st) => {
      const api = await startFakeTelegramBotApi(st);
      let messages: TelegramCommandMessages = MULTILINGUAL;
      const running = runningTelegramService(st, api, { commandMessages: () => messages });
      const first = await running.start();
      const account = await first.service.pipeline.connectAccount({
        extensionId: 'telegram',
        credential: TOKEN,
      });
      assert.deepEqual(await ledgerKeys(first.service.repository), ['en', 'zh']);
      await postponeAutomaticPoll(first.service.repository, account.id);
      await first.service.stop();

      // zh is removed, en and default stay configured. The zh delete fails on
      // the restart and once more on the first poll, then succeeds.
      messages = { default: DEFAULT_BLOCK, en: EN_BLOCK };
      api.failNext('deleteMyCommands', {
        ...testCase.failure,
        languageCode: 'zh',
        times: 2,
      });
      const callsBeforeRestart = api.calls.length;
      const started = await running.start();
      const restartAttempts = api.calls
        .slice(callsBeforeRestart)
        .filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands');
      assert.deepEqual(
        restartAttempts.map((call) => [call.method, call.params.get('language_code') ?? null]),
        [
          ['setMyCommands', null],
          ['setMyCommands', 'en'],
          ['deleteMyCommands', 'zh'],
        ],
      );
      assert.deepEqual(await ledgerKeys(started.service.repository), ['en', 'zh']);
      assert.deepEqual(
        api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'),
        commandsFor(EN_BLOCK),
      );
      assert.deepEqual(
        api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
        commandsFor(ZH_BLOCK),
        'the configured-only sibling stays while the failed zh menu is still there',
      );
      let stored = await started.service.repository.getSiloAccount(account.id);
      assert.equal(stored?.disabledAt, undefined);
      assert.equal(stored?.credentialError, undefined);

      const post = channelPost(CHANNEL, 10, OWN_URL);
      api.push({ channel_post: post });
      api.push({
        message: directComment(post, 501, BOB, 'Bob comments while menu cleanup retries'),
      });
      api.push({ message: privateMessage(BOB, '/webmention_off', 9_002) });
      const requestsBefore = started.transport.requests.length;
      const sendBefore = api.calls.filter((call) => call.method === 'sendMessage').length;
      const firstPoll = await started.service.pipeline.recordPoll(account.id);
      assert.equal(firstPoll.created, 1, 'comment admission continues during menu cleanup');
      assert.equal(
        started.transport.requests.length,
        requestsBefore + 1,
        'Webmention delivery continues during menu cleanup',
      );
      const sends = api.calls.filter((call) => call.method === 'sendMessage').slice(sendBefore);
      assert.deepEqual(
        sends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
        [[String(BOB.id), DEFAULT_BLOCK.replies.webmentionDisabled]],
        'the private command still answers with the configured confirmation',
      );
      assert.deepEqual(
        (await started.service.repository.listBlocklistEntries()).map(
          (entry) => `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`,
        ),
        [`telegram:* telegram:private:${BOB.id}`],
        'the blocklist transition still commits',
      );
      assert.deepEqual(
        await ledgerKeys(started.service.repository),
        ['en', 'zh'],
        'the zh row stays recorded until the delete succeeds',
      );
      assert.deepEqual(
        api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
        commandsFor(ZH_BLOCK),
      );
      stored = await started.service.repository.getSiloAccount(account.id);
      assert.equal(stored?.disabledAt, undefined);
      assert.equal(stored?.credentialError, undefined);

      const secondPoll = await started.service.pipeline.recordPoll(account.id);
      assert.equal(secondPoll.created, 0);
      assert.deepEqual(
        await ledgerKeys(started.service.repository),
        ['en'],
        'the ledger row is pruned only after the delete succeeds',
      );
      assert.equal(
        api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
        undefined,
        'the dedicated zh menu is deleted and Telegram falls back to luigi default',
      );
      assert.deepEqual(
        api.menuState.get(TOKEN, { type: 'all_private_chats' }),
        commandsFor(DEFAULT_BLOCK),
      );
      const attempts = () =>
        api.calls
          .slice(callsBeforeRestart)
          .filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands');
      assert.deepEqual(
        attempts().map((call) => [call.method, call.params.get('language_code') ?? null]),
        [
          ['setMyCommands', null],
          ['setMyCommands', 'en'],
          ['deleteMyCommands', 'zh'],
          ['deleteMyCommands', 'zh'],
          ['deleteMyCommands', 'zh'],
        ],
        'successful siblings are never resent and only the failed zh delete retries',
      );
      await started.service.pipeline.recordPoll(account.id);
      assert.equal(attempts().length, 5, 'successful cleanup is remembered in-process');
      const logs = JSON.stringify(started.logger.entries);
      assert.equal(logs.includes(TOKEN), false, 'the bot token never appears in logs');
      assert.equal(logs.includes('menu cleanup retries'), false);
      assert.ok(
        started.logger.entries.some(
          (entry) =>
            entry.level === 'warn' &&
            typeof entry.message === 'string' &&
            entry.message.includes('will be retried on a later poll') &&
            (entry.data as { key?: unknown; desired?: unknown } | undefined)?.key === 'zh' &&
            (entry.data as { key?: unknown; desired?: unknown } | undefined)?.desired === false,
        ),
      );
    });
  }
});

test('a permanent delete failure stays recorded and logged once, is skipped by later polls, and is retried after restart or reconnect with the current credential', async (t) => {
  for (const recovery of ['restart', 'reconnect'] as const) {
    await t.test(recovery, async (st) => {
      const api = await startFakeTelegramBotApi(st, {
        botsByToken: {
          [TOKEN]: OWN_TOKEN_BOT,
          [ROTATED_TOKEN]: OWN_TOKEN_BOT,
        },
      });
      let messages: TelegramCommandMessages = {
        default: DEFAULT_BLOCK,
        zh: ZH_BLOCK,
        en: EN_BLOCK,
      };
      const running = runningTelegramService(st, api, { commandMessages: () => messages });
      const first = await running.start();
      const account = await first.service.pipeline.connectAccount({
        extensionId: 'telegram',
        credential: TOKEN,
      });
      assert.deepEqual(await ledgerKeys(first.service.repository), ['en', 'zh']);
      await postponeAutomaticPoll(first.service.repository, account.id);
      await first.service.stop();

      messages = { default: DEFAULT_BLOCK };
      api.failNext('deleteMyCommands', {
        kind: 'http',
        status: 403,
        body: { ok: false, error_code: 403, description: 'Forbidden: injected' },
        languageCode: 'zh',
        times: 1,
      });
      const started = await running.start();
      const deleteAttempts = () =>
        api.calls.filter((call) => call.method === 'deleteMyCommands');
      assert.deepEqual(
        deleteAttempts()
          .filter((call) => call.params.get('language_code') === 'zh')
          .map((call) => call.token),
        [TOKEN],
        'the zh delete was attempted once during startup reconciliation',
      );
      assert.deepEqual(await ledgerKeys(started.service.repository), ['zh']);
      assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'), undefined);
      assert.deepEqual(
        api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
        commandsFor(ZH_BLOCK),
        'the permanently failed zh menu is still there for a later retry',
      );
      assert.deepEqual(
        api.menuState.get(TOKEN, { type: 'all_private_chats' }),
        commandsFor(DEFAULT_BLOCK),
      );
      let stored = await started.service.repository.getSiloAccount(account.id);
      assert.equal(stored?.disabledAt, undefined, 'a menu 403 never disables the account');
      assert.equal(stored?.credentialError, undefined);

      await started.service.pipeline.recordPoll(account.id);
      await started.service.pipeline.recordPoll(account.id);
      assert.equal(
        deleteAttempts().filter((call) => call.params.get('language_code') === 'zh').length,
        1,
        'later polls do not tight-loop a permanent delete failure',
      );
      stored = await started.service.repository.getSiloAccount(account.id);
      assert.equal(stored?.disabledAt, undefined);
      const permanentWarnings = started.logger.entries.filter(
        (entry) =>
          entry.level === 'warn' &&
          typeof entry.message === 'string' &&
          entry.message.includes('needs operator action') &&
          (entry.data as { key?: unknown; desired?: unknown } | undefined)?.key === 'zh' &&
          (entry.data as { key?: unknown; desired?: unknown } | undefined)?.desired === false,
      );
      assert.equal(permanentWarnings.length, 1, 'the permanent delete failure is logged once');
      assert.equal(JSON.stringify(started.logger.entries).includes(TOKEN), false);

      const callsBeforeRecovery = api.calls.length;
      if (recovery === 'restart') {
        await started.service.stop();
        const restarted = await running.start();
        const recoveryAttempts = api.calls
          .slice(callsBeforeRecovery)
          .filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands');
        assert.deepEqual(
          recoveryAttempts.map((call) => [
            call.token,
            call.method,
            call.params.get('language_code') ?? null,
          ]),
          [
            [TOKEN, 'setMyCommands', null],
            [TOKEN, 'deleteMyCommands', 'zh'],
          ],
        );
        assert.deepEqual(await ledgerKeys(restarted.service.repository), []);
        assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'), undefined);
        await restarted.service.pipeline.recordPoll(account.id);
        assert.equal(
          api.calls
            .slice(callsBeforeRecovery)
            .filter((call) => call.method === 'deleteMyCommands').length,
          1,
          'the successful retry is remembered for later polls',
        );
      } else {
        const reconnected = await started.service.pipeline.connectAccount({
          extensionId: 'telegram',
          credential: ROTATED_TOKEN,
        });
        assert.equal(reconnected.id, account.id);
        const recoveryAttempts = api.calls
          .slice(callsBeforeRecovery)
          .filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands');
        assert.deepEqual(
          recoveryAttempts.map((call) => [
            call.token,
            call.method,
            call.params.get('language_code') ?? null,
          ]),
          [
            [ROTATED_TOKEN, 'setMyCommands', null],
            [ROTATED_TOKEN, 'deleteMyCommands', 'zh'],
          ],
          'reconnect reconciles with the freshly supplied credential',
        );
        assert.deepEqual(await ledgerKeys(started.service.repository), []);
        assert.equal(
          api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }, 'zh'),
          undefined,
        );
        assert.deepEqual(
          api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }),
          commandsFor(DEFAULT_BLOCK),
        );
        await started.service.pipeline.recordPoll(account.id);
        assert.equal(
          api.calls
            .slice(callsBeforeRecovery)
            .filter((call) => call.method === 'deleteMyCommands').length,
          1,
          'the reconnect cleanup is not repeated on a later poll',
        );
      }
    });
  }
});

test('a disconnected bot keeps its ledger rows, issues no cleanup while disconnected, and deletes pending removals on reconnect with the current credential', async (t) => {
  const api = await startFakeTelegramBotApi(t, {
    botsByToken: {
      [TOKEN]: OWN_TOKEN_BOT,
      [ROTATED_TOKEN]: OWN_TOKEN_BOT,
    },
  });
  let messages: TelegramCommandMessages = MULTILINGUAL;
  const running = runningTelegramService(t, api, { commandMessages: () => messages });
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.deepEqual(await ledgerKeys(first.service.repository), ['en', 'zh']);
  const disconnected = await first.service.pipeline.disconnectAccount(account.id);
  assert.ok(disconnected !== undefined);
  assert.deepEqual(
    await ledgerKeys(first.service.repository),
    ['en', 'zh'],
    'disconnect drops in-process state only',
  );
  await first.service.stop();

  messages = { default: DEFAULT_BLOCK };
  const callsBeforeRestart = api.calls.length;
  const second = await running.start();
  assert.equal(
    api.calls.slice(callsBeforeRestart).some(
      (call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands',
    ),
    false,
    'startup does not clean a disconnected bot',
  );
  assert.deepEqual(await ledgerKeys(second.service.repository), ['en', 'zh']);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'),
    commandsFor(EN_BLOCK),
  );

  const callsBeforeReconnect = api.calls.length;
  const reconnected = await second.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: ROTATED_TOKEN,
  });
  assert.equal(reconnected.id, account.id);
  const reconnectAttempts = api.calls
    .slice(callsBeforeReconnect)
    .filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands');
  assert.deepEqual(
    reconnectAttempts.map((call) => [
      call.token,
      call.method,
      call.params.get('language_code') ?? null,
    ]),
    [
      [ROTATED_TOKEN, 'setMyCommands', null],
      [ROTATED_TOKEN, 'deleteMyCommands', 'en'],
      [ROTATED_TOKEN, 'deleteMyCommands', 'zh'],
    ],
    'reconnect finishes pending cleanup with the current credential',
  );
  assert.deepEqual(await ledgerKeys(second.service.repository), []);
  assert.equal(api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }, 'zh'), undefined);
  assert.equal(api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }, 'en'), undefined);
  assert.deepEqual(
    api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }),
    commandsFor(DEFAULT_BLOCK),
  );
  const deleteCountBeforePoll = api.calls.filter((call) => call.method === 'deleteMyCommands').length;
  await second.service.pipeline.recordPoll(account.id);
  assert.equal(
    api.calls.filter((call) => call.method === 'deleteMyCommands').length,
    deleteCountBeforePoll,
    'successful reconnect cleanup is not repeated on a poll',
  );
  await postponeAutomaticPoll(second.service.repository, account.id);
  await second.service.stop();

  messages = { default: DEFAULT_BLOCK };
  const callsBeforeAnotherRestart = api.calls.length;
  const third = await running.start();
  assert.deepEqual(
    api.calls
      .slice(callsBeforeAnotherRestart)
      .filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands')
      .map((call) => [call.token, call.method, call.params.get('language_code') ?? null]),
    [[ROTATED_TOKEN, 'setMyCommands', null]],
    'after cleanup another restart issues no delete',
  );
  assert.deepEqual(await ledgerKeys(third.service.repository), []);
});

test('cleanup deletes only recorded dedicated languages in the private-chat scope and leaves default, unmanaged languages, group scopes and other scopes alone', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const operatorRu = [{ command: 'ru_operator', description: 'Operator Russian private menu' }];
  const operatorGroup = [{ command: 'group_operator', description: 'Operator group menu' }];
  const operatorGroupZh = [
    { command: 'group_zh_operator', description: 'Operator group Chinese menu' },
  ];
  const operatorChatZh = [{ command: 'chat_zh_operator', description: 'Operator chat Chinese' }];
  api.menuState.set(TOKEN, { type: 'all_private_chats' }, 'ru', operatorRu);
  api.menuState.set(TOKEN, { type: 'all_group_chats' }, undefined, operatorGroup);
  api.menuState.set(TOKEN, { type: 'all_group_chats' }, 'zh', operatorGroupZh);
  api.menuState.set(TOKEN, { type: 'chat', chat_id: GROUP.id }, 'zh', operatorChatZh);

  let messages: TelegramCommandMessages = MULTILINGUAL;
  const running = runningTelegramService(t, api, { commandMessages: () => messages });
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.deepEqual(await ledgerKeys(first.service.repository), ['en', 'zh']);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'ru'),
    operatorRu,
    'an unmanaged dedicated language is untouched by registration',
  );
  await postponeAutomaticPoll(first.service.repository, account.id);
  await first.service.stop();

  messages = { default: DEFAULT_BLOCK };
  const callsBeforeRestart = api.calls.length;
  const second = await running.start();
  const restartAttempts = api.calls
    .slice(callsBeforeRestart)
    .filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands');
  assert.deepEqual(
    restartAttempts.map((call) => [call.method, call.params.get('language_code') ?? null]),
    [
      ['setMyCommands', null],
      ['deleteMyCommands', 'en'],
      ['deleteMyCommands', 'zh'],
    ],
  );
  const deleteCalls = restartAttempts.filter((call) => call.method === 'deleteMyCommands');
  assert.equal(deleteCalls.length, 2, 'default is never deleted and unmanaged codes get no delete');
  for (const call of deleteCalls) {
    assert.equal(
      call.params.get('scope'),
      JSON.stringify({ type: 'all_private_chats' }),
      'cleanup targets only all_private_chats',
    );
    assert.ok(
      ['en', 'zh'].includes(call.params.get('language_code') ?? ''),
      'cleanup names only recorded dedicated codes',
    );
  }
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'ru'),
    operatorRu,
    'an unmanaged language is never deleted',
  );
  assert.deepEqual(api.menuState.get(TOKEN, { type: 'all_group_chats' }), operatorGroup);
  assert.deepEqual(api.menuState.get(TOKEN, { type: 'all_group_chats' }, 'zh'), operatorGroupZh);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'chat', chat_id: GROUP.id }, 'zh'),
    operatorChatZh,
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(DEFAULT_BLOCK),
    'default stays registered by its language-less call',
  );
  assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'), undefined);
  assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'), undefined);
  assert.deepEqual(await ledgerKeys(second.service.repository), []);
});

test('a ledger write failure after setMyCommands succeeds leaves the registration pending and a later poll repeats the set and records it', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, { commandMessages: DEFAULT_AND_ZH });
  const started = await running.start();
  const file = started.service.repository.databaseFile;
  injectLedgerWriteFailure(file, 'INSERT');
  try {
    const account = await started.service.pipeline.connectAccount({
      extensionId: 'telegram',
      credential: TOKEN,
    });
    assert.deepEqual(await ledgerKeys(started.service.repository), []);
    assert.deepEqual(
      api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
      commandsFor(ZH_BLOCK),
      'the Bot API call already succeeded even though the ledger write failed',
    );
    assert.deepEqual(
      api.menuState.get(TOKEN, { type: 'all_private_chats' }),
      commandsFor(DEFAULT_BLOCK),
    );
    const setAttempts = () =>
      api.calls.filter((call) => call.method === 'setMyCommands');
    assert.deepEqual(
      setAttempts().map((call) => [call.params.get('language_code') ?? null, call.token]),
      [
        [null, TOKEN],
        ['zh', TOKEN],
      ],
    );
    assert.ok(
      started.logger.entries.some(
        (entry) =>
          entry.level === 'warn' &&
          typeof entry.message === 'string' &&
          entry.message.includes('could not be recorded') &&
          (entry.data as { key?: unknown } | undefined)?.key === 'zh',
      ),
    );

    await started.service.pipeline.recordPoll(account.id);
    assert.deepEqual(await ledgerKeys(started.service.repository), []);
    assert.deepEqual(
      setAttempts().map((call) => call.params.get('language_code') ?? null),
      [null, 'zh', 'zh'],
      'only the pending zh registration is repeated, never the successful default',
    );
    let stored = await started.service.repository.getSiloAccount(account.id);
    assert.equal(stored?.disabledAt, undefined);
    assert.equal(stored?.credentialError, undefined);

    clearLedgerWriteFailure(file, 'INSERT');
    await started.service.pipeline.recordPoll(account.id);
    assert.deepEqual(await ledgerKeys(started.service.repository), ['zh']);
    assert.deepEqual(
      setAttempts().map((call) => call.params.get('language_code') ?? null),
      [null, 'zh', 'zh', 'zh'],
      'the retry repeats the idempotent set and then records the successful key',
    );
    await started.service.pipeline.recordPoll(account.id);
    assert.equal(setAttempts().length, 4, 'the recorded registration is not resent');
    assert.deepEqual(await ledgerKeys(started.service.repository), ['zh']);
    stored = await started.service.repository.getSiloAccount(account.id);
    assert.equal(stored?.disabledAt, undefined);
    assert.equal(stored?.credentialError, undefined);
  } finally {
    clearLedgerWriteFailure(file, 'INSERT');
  }
});

test('a ledger prune failure after deleteMyCommands succeeds keeps the removal pending, repeats the idempotent delete on later polls, and converges to no row', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  let messages: TelegramCommandMessages = MULTILINGUAL;
  const running = runningTelegramService(t, api, { commandMessages: () => messages });
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.deepEqual(await ledgerKeys(first.service.repository), ['en', 'zh']);
  const file = first.service.repository.databaseFile;
  await postponeAutomaticPoll(first.service.repository, account.id);
  await first.service.stop();

  messages = { default: DEFAULT_BLOCK };
  injectLedgerWriteFailure(file, 'DELETE');
  try {
    const callsBeforeRestart = api.calls.length;
    const started = await running.start();
    const deleteAttempts = () =>
      api.calls
        .slice(callsBeforeRestart)
        .filter((call) => call.method === 'deleteMyCommands');
    const setAttempts = () =>
      api.calls
        .slice(callsBeforeRestart)
        .filter((call) => call.method === 'setMyCommands');
    assert.deepEqual(
      deleteAttempts().map((call) => call.params.get('language_code')),
      ['en', 'zh'],
    );
    assert.deepEqual(await ledgerKeys(started.service.repository), ['en', 'zh']);
    assert.equal(
      api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
      undefined,
      'the Bot API delete already succeeded even though the ledger prune failed',
    );
    assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'), undefined);
    assert.deepEqual(
      api.menuState.get(TOKEN, { type: 'all_private_chats' }),
      commandsFor(DEFAULT_BLOCK),
    );
    assert.ok(
      started.logger.entries.some(
        (entry) =>
          entry.level === 'warn' &&
          typeof entry.message === 'string' &&
          entry.message.includes('could not be pruned'),
      ),
    );

    await started.service.pipeline.recordPoll(account.id);
    assert.deepEqual(
      deleteAttempts().map((call) => call.params.get('language_code')),
      ['en', 'zh', 'en', 'zh'],
      'both stale rows are replayed as idempotent deletes on the later poll',
    );
    assert.deepEqual(await ledgerKeys(started.service.repository), ['en', 'zh']);
    assert.equal(setAttempts().length, 1, 'the default menu is never resent by the retry pass');

    clearLedgerWriteFailure(file, 'DELETE');
    await started.service.pipeline.recordPoll(account.id);
    assert.deepEqual(
      deleteAttempts().map((call) => call.params.get('language_code')),
      ['en', 'zh', 'en', 'zh', 'en', 'zh'],
    );
    assert.deepEqual(await ledgerKeys(started.service.repository), []);
    assert.equal(setAttempts().length, 1, 'only the pending removals are replayed');
    await started.service.pipeline.recordPoll(account.id);
    assert.equal(deleteAttempts().length, 6, 'a converged removal is not repeated on later polls');
    const stored = await started.service.repository.getSiloAccount(account.id);
    assert.equal(stored?.disabledAt, undefined);
    assert.equal(stored?.credentialError, undefined);

    await postponeAutomaticPoll(started.service.repository, account.id);
    await started.service.stop();
    const callsBeforeAnotherRestart = api.calls.length;
    const restarted = await running.start();
    assert.deepEqual(
      api.calls
        .slice(callsBeforeAnotherRestart)
        .filter((call) => call.method === 'deleteMyCommands'),
      [],
      'a further restart after successful cleanup issues no delete',
    );
    assert.deepEqual(
      api.calls
        .slice(callsBeforeAnotherRestart)
        .filter((call) => call.method === 'setMyCommands')
        .map((call) => call.params.get('language_code') ?? null),
      [null],
    );
    assert.deepEqual(await ledgerKeys(restarted.service.repository), []);
  } finally {
    clearLedgerWriteFailure(file, 'DELETE');
  }
});

test('a lost ledger write after a committed set is repaired by replaying the idempotent set on restart', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, { commandMessages: DEFAULT_AND_ZH });
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.deepEqual(await ledgerKeys(first.service.repository), ['zh']);
  const file = first.service.repository.databaseFile;
  await postponeAutomaticPoll(first.service.repository, account.id);
  await first.service.stop();

  // Simulate a process failure after setMyCommands committed but before the
  // ledger row was written: the menu survives, the row does not.
  rawExecFile(
    file,
    `DELETE FROM extension_registration_ledger
      WHERE extension_id = 'telegram' AND identity_account = '${BOT_IDENTITY}'
        AND registration_key = 'zh'`,
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );

  const callsBeforeRestart = api.calls.length;
  const second = await running.start();
  assert.deepEqual(
    api.calls
      .slice(callsBeforeRestart)
      .filter((call) => call.method === 'setMyCommands')
      .map((call) => call.params.get('language_code') ?? null),
    [null, 'zh'],
    'startup reasserts both configured menus',
  );
  assert.deepEqual(await ledgerKeys(second.service.repository), ['zh']);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
    'the replayed set left the same idempotent menu state',
  );
  const totalZhSets = api.calls.filter(
    (call) => call.method === 'setMyCommands' && call.params.get('language_code') === 'zh',
  );
  assert.equal(totalZhSets.length, 2, 'the set was repeated once after the lost ledger write');
});
