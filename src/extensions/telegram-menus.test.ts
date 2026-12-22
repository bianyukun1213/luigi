import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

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
import type { FakeTelegramBotApi, TelegramMenuCall } from './fake-telegram-bot-api.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { runningService } from '../fixtures/running-service.ts';

/**
 * Running-service acceptance tests for localized Telegram command menus:
 * real SQLite, loopback admin listener, shipped Telegram extension, real
 * pipeline, a local fake Bot API over HTTP and scripted Webmention delivery.
 */

const TOKEN = '123456:TEST-bot-token';
const ROTATED_TOKEN = '654321:ROTATED-bot-token';
const OWN_TOKEN_BOT: TelegramUser = {
  id: 900,
  is_bot: true,
  first_name: 'Luigi',
  username: 'luigi_test_bot',
};
const OTHER_BOT: TelegramUser = {
  id: 901,
  is_bot: true,
  first_name: 'Mario',
  username: 'mario_test_bot',
};
const BOB: TelegramUser = { id: 501, is_bot: false, first_name: 'Bob' };
const CAROL: TelegramUser = { id: 502, is_bot: false, first_name: 'Carol' };
const DAVE: TelegramUser = { id: 777, is_bot: false, first_name: 'Dave' };
const CHANNEL: TelegramChat = {
  id: -1001111,
  type: 'channel',
  title: 'Channel A',
  username: 'channel_a',
};
const GROUP: TelegramChat = { id: -1002222, type: 'supergroup', title: 'Discussion A' };
const OWN_URL = 'https://own.example/posts/1';
const NOW = '2026-01-01T00:00:00.000Z';

const DEFAULT_BLOCK: TelegramCommandMessages['default'] = {
  menuDescriptions: {
    webmentionOff: 'DEFAULT menu: turn Webmentions off.',
    webmentionOn: 'DEFAULT menu: turn Webmentions on.',
    webmentionStatus: 'DEFAULT menu: check Webmention status.',
    help: 'DEFAULT menu: show help.',
  },
  helpText: 'DEFAULT help:\nUse /webmention_off and /webmention_on.',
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
  helpText: '中文帮助：\n使用 /webmention_off 关闭，使用 /webmention_on 开启。',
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
  helpText: 'English help:\nUse /webmention_off and /webmention_on.',
  replies: {
    webmentionDisabled: 'English disabled.',
    webmentionAlreadyDisabled: 'English already disabled.',
    webmentionEnabled: 'English enabled.',
    webmentionAlreadyEnabled: 'English already enabled.',
    webmentionStatusDisabled: 'English status off.',
    webmentionStatusEnabled: 'English status on.',
  },
};
const NON_ENGLISH_DEFAULT_BLOCK: TelegramCommandMessages['default'] = {
  menuDescriptions: {
    webmentionOff: 'Par défaut : désactiver les Webmentions.',
    webmentionOn: 'Par défaut : activer les Webmentions.',
    webmentionStatus: 'Par défaut : vérifier l’état des Webmentions.',
    help: 'Par défaut : afficher l’aide.',
  },
  helpText: 'Aide par défaut :\nUtilisez /webmention_off et /webmention_on.',
  replies: {
    webmentionDisabled: 'Par défaut : désactivé.',
    webmentionAlreadyDisabled: 'Par défaut : déjà désactivé.',
    webmentionEnabled: 'Par défaut : activé.',
    webmentionAlreadyEnabled: 'Par défaut : déjà activé.',
    webmentionStatusDisabled: 'Par défaut : état désactivé.',
    webmentionStatusEnabled: 'Par défaut : état activé.',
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
const NON_ENGLISH_FALLBACK: TelegramCommandMessages = {
  default: NON_ENGLISH_DEFAULT_BLOCK,
  zh: ZH_BLOCK,
  en: EN_BLOCK,
};

function runningTelegramService(
  t: TestContext,
  botApi: FakeTelegramBotApi,
  options: {
    readonly commandMessages?:
      | TelegramCommandMessages
      | (() => TelegramCommandMessages);
    readonly botToken?: string;
  } = {},
) {
  return runningService(t, {
    prefix: 'luigi-telegram-menus-',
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

function menuTuple(call: TelegramMenuCall) {
  return {
    token: call.token,
    method: call.method,
    scope: call.scope,
    ...('languageCode' in call ? { languageCode: call.languageCode } : {}),
    commands: call.commands,
  };
}

function commandsFor(block: TelegramCommandMessages['default']) {
  return [
    { command: 'webmention_off', description: block.menuDescriptions.webmentionOff },
    { command: 'webmention_on', description: block.menuDescriptions.webmentionOn },
    { command: 'webmention_status', description: block.menuDescriptions.webmentionStatus },
    { command: 'help', description: block.menuDescriptions.help },
  ];
}

function privateMessage(
  from: TelegramUser,
  text: string,
  languageCode?: string,
  messageId = 9_001,
): TelegramMessage {
  return {
    message_id: messageId,
    date: 1_003,
    chat: { id: from.id, type: 'private' },
    from: { ...from, ...(languageCode === undefined ? {} : { language_code: languageCode }) },
    text,
  };
}

function entitiesFor(text: string, url: string): TelegramMessageEntity[] {
  const offset = text.indexOf(url);
  assert.ok(offset >= 0, `the fixture text contains ${url}`);
  return [{ type: 'url', offset, length: url.length }];
}

function channelPost(channel: TelegramChat, messageId: number, url: string): TelegramMessage {
  const text = `A new article: ${url}`;
  return {
    message_id: messageId,
    date: 1_000,
    chat: channel,
    sender_chat: channel,
    text,
    entities: entitiesFor(text, url),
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

function sendMessageCalls(api: FakeTelegramBotApi) {
  return api.calls.filter((call) => call.method === 'sendMessage');
}

function logText(logger: { readonly entries: readonly unknown[] }): string {
  return JSON.stringify(logger.entries);
}

test('connecting a multi-language Telegram bot registers the default and each configured language private-chat menu with the ordered off, on, status and help entries', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, { commandMessages: MULTILINGUAL });
  const started = await running.start();
  await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });

  assert.equal(api.menuCalls.length, 3);
  assert.deepEqual(api.menuCalls.map(menuTuple), [
    {
      token: TOKEN,
      method: 'setMyCommands',
      scope: { type: 'all_private_chats' },
      commands: commandsFor(DEFAULT_BLOCK),
    },
    {
      token: TOKEN,
      method: 'setMyCommands',
      scope: { type: 'all_private_chats' },
      languageCode: 'zh',
      commands: commandsFor(ZH_BLOCK),
    },
    {
      token: TOKEN,
      method: 'setMyCommands',
      scope: { type: 'all_private_chats' },
      languageCode: 'en',
      commands: commandsFor(EN_BLOCK),
    },
  ]);

  assert.deepEqual(
    commandsFor(DEFAULT_BLOCK).map((entry) => entry.command),
    ['webmention_off', 'webmention_on', 'webmention_status', 'help'],
  );
  // Observe the real serialized Bot API parameters: default omits language_code,
  // dedicated codes send it, and each list is exactly the ordered four entries.
  const setCalls = api.calls.filter((call) => call.method === 'setMyCommands');
  assert.equal(setCalls.length, 3);
  assert.equal(setCalls[0]?.params.get('scope'), '{"type":"all_private_chats"}');
  assert.equal(setCalls[0]?.params.has('language_code'), false);
  assert.equal(
    setCalls[0]?.params.get('commands'),
    JSON.stringify(commandsFor(DEFAULT_BLOCK)),
  );
  assert.equal(setCalls[1]?.params.get('language_code'), 'zh');
  assert.equal(
    setCalls[1]?.params.get('commands'),
    JSON.stringify(commandsFor(ZH_BLOCK)),
  );
  assert.equal(setCalls[2]?.params.get('language_code'), 'en');
  assert.equal(api.calls.some((call) => call.method === 'getMyCommands'), false);
  assert.equal(api.calls.some((call) => call.method === 'deleteMyCommands'), false);

  // Retained fake Bot API state reflects the replaced complete lists.
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(DEFAULT_BLOCK),
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'),
    commandsFor(EN_BLOCK),
  );
});

test('a default-only configuration registers exactly one private-chat default menu', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });

  assert.deepEqual(api.menuCalls.map(menuTuple), [
    {
      token: TOKEN,
      method: 'setMyCommands',
      scope: { type: 'all_private_chats' },
      commands: commandsFor(REQUIRED_COMMAND_MESSAGES.default),
    },
  ]);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(REQUIRED_COMMAND_MESSAGES.default),
  );
  assert.equal(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    undefined,
    'no dedicated list is registered for an unconfigured language',
  );
});

test('registration replaces operator private-chat lists only in managed languages and leaves group, chat and unmanaged language lists untouched', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const operatorDefault = [{ command: 'webmention', description: 'Old operator webmention menu' }];
  const operatorZh = [
    { command: 'webmention', description: 'Old operator Chinese webmention menu' },
    { command: 'zh_operator', description: 'Operator Chinese menu' },
  ];
  const operatorRu = [{ command: 'ru_operator', description: 'Operator Russian menu' }];
  const operatorGroup = [{ command: 'group_operator', description: 'Operator group menu' }];
  const operatorGroupZh = [{ command: 'group_zh_operator', description: 'Operator group Chinese' }];
  const operatorChatZh = [{ command: 'chat_zh_operator', description: 'Operator chat Chinese' }];
  api.menuState.set(TOKEN, { type: 'all_private_chats' }, undefined, operatorDefault);
  api.menuState.set(TOKEN, { type: 'all_private_chats' }, 'zh', operatorZh);
  api.menuState.set(TOKEN, { type: 'all_private_chats' }, 'ru', operatorRu);
  api.menuState.set(TOKEN, { type: 'all_group_chats' }, undefined, operatorGroup);
  api.menuState.set(TOKEN, { type: 'all_group_chats' }, 'zh', operatorGroupZh);
  api.menuState.set(TOKEN, { type: 'chat', chat_id: GROUP.id }, 'zh', operatorChatZh);

  const running = runningTelegramService(t, api, { commandMessages: DEFAULT_AND_ZH });
  const started = await running.start();
  await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });

  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(DEFAULT_BLOCK),
    'the managed private default list is replaced with the four commands',
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
    'the managed private Chinese list is replaced with the four commands',
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'ru'),
    operatorRu,
    'an unmanaged private language list stays untouched',
  );
  assert.deepEqual(api.menuState.get(TOKEN, { type: 'all_group_chats' }), operatorGroup);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_group_chats' }, 'zh'),
    operatorGroupZh,
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'chat', chat_id: GROUP.id }, 'zh'),
    operatorChatZh,
  );
  assert.equal(api.menuCalls.length, 2);
  assert.equal(
    api.menuCalls.every(
      (call) =>
        call.method === 'setMyCommands' &&
        JSON.stringify(call.scope) === JSON.stringify({ type: 'all_private_chats' }),
    ),
    true,
  );
  assert.equal(api.calls.some((call) => call.method === 'deleteMyCommands'), false);
  assert.equal(api.calls.some((call) => call.method === 'getMyCommands'), false);
});

test('startup reasserts menus for an existing connected bot with changed text and newly added languages without reconnecting', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  let messages: TelegramCommandMessages = { default: DEFAULT_BLOCK };
  const running = runningTelegramService(t, api, { commandMessages: () => messages });
  const first = await running.start();
  await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.equal(api.menuCalls.length, 1);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(DEFAULT_BLOCK),
  );
  await first.service.stop();

  const updatedDefault = {
    ...DEFAULT_BLOCK,
    menuDescriptions: {
      webmentionOff: 'Updated default off menu text.',
      webmentionOn: 'Updated default on menu text.',
      webmentionStatus: 'Updated default status menu text.',
      help: 'Updated default help menu text.',
    },
    helpText: 'Updated default help text.',
  };
  messages = { default: updatedDefault, zh: ZH_BLOCK, en: EN_BLOCK };
  const callsBeforeRestart = api.menuCalls.length;
  const second = await running.start();
  const startupCalls = api.menuCalls.slice(callsBeforeRestart);
  assert.deepEqual(startupCalls.map(menuTuple), [
    {
      token: TOKEN,
      method: 'setMyCommands',
      scope: { type: 'all_private_chats' },
      commands: commandsFor(updatedDefault),
    },
    {
      token: TOKEN,
      method: 'setMyCommands',
      scope: { type: 'all_private_chats' },
      languageCode: 'zh',
      commands: commandsFor(ZH_BLOCK),
    },
    {
      token: TOKEN,
      method: 'setMyCommands',
      scope: { type: 'all_private_chats' },
      languageCode: 'en',
      commands: commandsFor(EN_BLOCK),
    },
  ]);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(updatedDefault),
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'),
    commandsFor(EN_BLOCK),
  );
  // The service started the account from storage; there was no reconnect call.
  assert.equal((await second.service.repository.listSiloAccounts()).length, 1);
});

test('removing a language deletes the persisted dedicated menu, prunes the ledger, falls back to default, does not repeat after restart, and adding it back registers it again', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  let messages: TelegramCommandMessages = MULTILINGUAL;
  const running = runningTelegramService(t, api, { commandMessages: () => messages });
  type Repository = Awaited<ReturnType<typeof running.start>>['service']['repository'];
  const ledgerKeys = async (repo: Repository) =>
    (
      await repo.listRegistrationLedgerEntries({
        extensionId: 'telegram',
        identityAccount: 'telegram:private:900',
      })
    ).map((entry) => entry.registrationKey);
  const first = await running.start();
  await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.equal(api.menuCalls.length, 3);
  assert.deepEqual(await ledgerKeys(first.service.repository), ['en', 'zh']);
  await first.service.stop();

  messages = { default: DEFAULT_BLOCK };
  const callsBeforeRestart = api.menuCalls.length;
  const second = await running.start();
  const startupCalls = api.menuCalls.slice(callsBeforeRestart);
  assert.deepEqual(
    startupCalls.map((call) => [call.method, call.languageCode ?? null]),
    [
      ['setMyCommands', null],
      ['deleteMyCommands', 'en'],
      ['deleteMyCommands', 'zh'],
    ],
  );
  assert.equal(
    startupCalls
      .filter((call) => call.method === 'deleteMyCommands')
      .every((call) => call.token === TOKEN),
    true,
  );
  assert.equal(
    startupCalls
      .filter((call) => call.method === 'deleteMyCommands')
      .every(
        (call) =>
          JSON.stringify(call.scope) === JSON.stringify({ type: 'all_private_chats' }),
      ),
    true,
    'cleanup targets only the private-chat scope',
  );
  assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'), undefined);
  assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'), undefined);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(DEFAULT_BLOCK),
    'the dedicated menus are gone and Telegram falls back to luigi current default',
  );
  assert.deepEqual(await ledgerKeys(second.service.repository), []);
  await second.service.stop();

  const callsBeforeSecondRestart = api.menuCalls.length;
  const third = await running.start();
  assert.deepEqual(
    api.menuCalls
      .slice(callsBeforeSecondRestart)
      .map((call) => [call.method, call.languageCode ?? null]),
    [['setMyCommands', null]],
    'the pruned ledger makes another restart skip deletion',
  );
  assert.equal(
    api.menuCalls.filter((call) => call.method === 'deleteMyCommands').length,
    2,
    'no further delete call is issued after the ledger was pruned',
  );
  await third.service.stop();

  messages = { default: DEFAULT_BLOCK, zh: ZH_BLOCK };
  const callsBeforeAddBack = api.menuCalls.length;
  const fourth = await running.start();
  assert.deepEqual(
    api.menuCalls
      .slice(callsBeforeAddBack)
      .map((call) => [call.method, call.languageCode ?? null]),
    [
      ['setMyCommands', null],
      ['setMyCommands', 'zh'],
    ],
    'adding the language back registers it again',
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  assert.deepEqual(await ledgerKeys(fourth.service.repository), ['zh']);
});

test('reconnect and token replacement reassert every configured language with the current credential, and later polls resend nothing', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, { commandMessages: MULTILINGUAL });
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.equal(api.menuCalls.length, 3);

  const reconnected = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: ROTATED_TOKEN,
  });
  assert.equal(reconnected.id, account.id, 'credential replacement updates the existing account');
  const reconnectCalls = api.menuCalls.slice(3);
  assert.deepEqual(
    reconnectCalls.map((call) => [call.token, call.method, call.languageCode ?? null]),
    [
      [ROTATED_TOKEN, 'setMyCommands', null],
      [ROTATED_TOKEN, 'setMyCommands', 'zh'],
      [ROTATED_TOKEN, 'setMyCommands', 'en'],
    ],
  );
  assert.deepEqual(
    reconnectCalls.map((call) => call.commands),
    [
      commandsFor(DEFAULT_BLOCK),
      commandsFor(ZH_BLOCK),
      commandsFor(EN_BLOCK),
    ],
  );

  await started.service.pipeline.recordPoll(account.id);
  await started.service.pipeline.recordPoll(account.id);
  assert.equal(api.menuCalls.length, 6, 'successful registrations are not resent on every poll');
  assert.deepEqual(
    api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  // The replaced credential is now the account's credential, so the old token
  // has no fresh retained menus beyond what it registered before replacement.
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
});

test('every connected bot account registers its own menus and a failed language retries only for that bot and language', async (t) => {
  const api = await startFakeTelegramBotApi(t, {
    botsByToken: {
      [TOKEN]: OWN_TOKEN_BOT,
      [ROTATED_TOKEN]: OTHER_BOT,
    },
  });
  const running = runningTelegramService(t, api, { commandMessages: MULTILINGUAL });
  const started = await running.start();
  const first = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.failNext('setMyCommands', {
    kind: 'http',
    status: 503,
    token: ROTATED_TOKEN,
    languageCode: 'zh',
    times: 1,
  });
  const second = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: ROTATED_TOKEN,
  });
  assert.notEqual(first.id, second.id);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  assert.deepEqual(
    api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }),
    commandsFor(DEFAULT_BLOCK),
  );
  assert.deepEqual(
    api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }, 'en'),
    commandsFor(EN_BLOCK),
  );
  assert.equal(api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }, 'zh'), undefined);

  const setCalls = () => api.calls.filter((call) => call.method === 'setMyCommands');
  assert.equal(setCalls().length, 6);
  await started.service.pipeline.recordPoll(first.id);
  assert.equal(setCalls().length, 6, 'the healthy bot account sends no retries');
  await started.service.pipeline.recordPoll(second.id);
  const retryCalls = setCalls().slice(6);
  assert.deepEqual(
    retryCalls.map((call) => [call.token, call.params.get('language_code')]),
    [[ROTATED_TOKEN, 'zh']],
  );
  assert.deepEqual(
    api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  await started.service.pipeline.recordPoll(first.id);
  await started.service.pipeline.recordPoll(second.id);
  assert.equal(setCalls().length, 7, 'successful retries are remembered per account and language');
});

test('a permanent menu failure is logged with redaction, skipped by later polls, does not disable the account or affect comments and delivery, and is retried after restart', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  api.failNext('setMyCommands', {
    kind: 'http',
    status: 400,
    body: {
      ok: false,
      error_code: 400,
      description: `Bad Request: rejected token ${TOKEN}`,
    },
    languageCode: 'zh',
    times: 1,
  });
  const running = runningTelegramService(t, api, { commandMessages: DEFAULT_AND_ZH });
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const setCalls = () => api.calls.filter((call) => call.method === 'setMyCommands');
  assert.equal(setCalls().length, 2, 'default succeeds and zh is attempted and rejected');
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(DEFAULT_BLOCK),
  );
  assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'), undefined);
  let stored = await started.service.repository.getSiloAccount(account.id);
  assert.equal(stored?.disabledAt, undefined);
  assert.equal(stored?.credentialError, undefined);

  const post = channelPost(CHANNEL, 10, OWN_URL);
  api.push({ channel_post: post });
  api.push({ message: directComment(post, 501, BOB, 'Bob comments while the menu is broken') });
  const requestsBefore = started.transport.requests.length;
  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1, 'comment admission still works');
  assert.equal(started.transport.requests.length, requestsBefore + 1, 'delivery still works');
  assert.equal(setCalls().length, 2, 'a permanent failure is not retried on every poll');
  await started.service.pipeline.recordPoll(account.id);
  assert.equal(setCalls().length, 2);
  stored = await started.service.repository.getSiloAccount(account.id);
  assert.equal(stored?.disabledAt, undefined);
  assert.equal(stored?.credentialError, undefined);

  const warnings = started.logger.entries.filter(
    (entry) =>
      entry.level === 'warn' &&
      typeof entry.message === 'string' &&
      entry.message.includes('extension registration failed'),
  );
  assert.ok(warnings.length >= 1, 'the permanent failure is logged for operator action');
  assert.ok(
    warnings.some(
      (entry) => (entry.data as { key?: unknown } | undefined)?.key === 'zh',
    ),
    'the failed registration key is logged',
  );
  const logs = logText(started.logger);
  assert.equal(logs.includes(TOKEN), false, 'the bot token never appears in logs');
  assert.equal(logs.includes('[redacted]'), true, 'the error diagnostic is token-redacted');
  assert.equal(logs.includes('Bob comments while the menu is broken'), false);
  assert.equal(logs.includes(`rejected token ${TOKEN}`), false);

  await started.service.stop();
  const callsBeforeRestart = setCalls().length;
  await running.start();
  const restartCalls = setCalls().slice(callsBeforeRestart);
  assert.deepEqual(
    restartCalls.map((call) => call.params.get('language_code') ?? null),
    [null, 'zh'],
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
    'restart resets the permanent failure state and registers zh again',
  );
});

test('transient, rate-limited, network and malformed menu failures retry only the failed language on later polls while comments and delivery continue', async (t) => {
  const failures = [
    {
      name: 'server error 500',
      failure: { kind: 'http' as const, status: 500 },
    },
    {
      name: 'network transport failure',
      failure: { kind: 'network' as const },
    },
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
    {
      name: 'malformed response',
      failure: { kind: 'malformed' as const },
    },
    {
      name: 'malformed successful result',
      failure: { kind: 'http' as const, status: 200, body: { ok: true, result: null } },
    },
  ];
  for (const testCase of failures) {
    await t.test(testCase.name, async (st) => {
      const api = await startFakeTelegramBotApi(st);
      api.failNext('setMyCommands', {
        ...testCase.failure,
        languageCode: 'zh',
        times: 2,
      });
      const running = runningTelegramService(st, api, {
        commandMessages: DEFAULT_AND_ZH,
      });
      const started = await running.start();
      const account = await started.service.pipeline.connectAccount({
        extensionId: 'telegram',
        credential: TOKEN,
      });
      const setCalls = () => api.calls.filter((call) => call.method === 'setMyCommands');
      assert.equal(setCalls().length, 2);
      assert.deepEqual(
        api.menuState.get(TOKEN, { type: 'all_private_chats' }),
        commandsFor(DEFAULT_BLOCK),
      );
      assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'), undefined);

      const post = channelPost(CHANNEL, 10, OWN_URL);
      api.push({ channel_post: post });
      api.push({ message: directComment(post, 501, BOB, 'Bob comments during a menu outage') });
      const requestsBefore = started.transport.requests.length;
      const firstPoll = await started.service.pipeline.recordPoll(account.id);
      assert.equal(firstPoll.created, 1, 'polling and comments continue');
      assert.equal(started.transport.requests.length, requestsBefore + 1, 'delivery continues');
      assert.equal(
        setCalls().length,
        3,
        'only the failed zh language is retried on the first later poll',
      );
      assert.equal(
        setCalls()[2]?.params.get('language_code'),
        'zh',
        'the retry targets only the failed language',
      );
      let stored = await started.service.repository.getSiloAccount(account.id);
      assert.equal(stored?.disabledAt, undefined);
      assert.equal(stored?.credentialError, undefined);

      const secondPoll = await started.service.pipeline.recordPoll(account.id);
      assert.equal(secondPoll.created, 0);
      assert.equal(setCalls().length, 4, 'the zh retry succeeds on the next poll');
      assert.deepEqual(
        api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
        commandsFor(ZH_BLOCK),
      );
      const defaultCallCount = setCalls().filter(
        (call) => call.params.get('language_code') === null,
      ).length;
      assert.equal(defaultCallCount, 1, 'the successful default language is never resent');
      await started.service.pipeline.recordPoll(account.id);
      assert.equal(setCalls().length, 4, 'successful retry is remembered in-process');
      stored = await started.service.repository.getSiloAccount(account.id);
      assert.equal(stored?.disabledAt, undefined);
      assert.equal(logText(started.logger).includes(TOKEN), false);
      assert.ok(
        started.logger.entries.some(
          (entry) =>
            entry.level === 'warn' &&
            typeof entry.message === 'string' &&
            entry.message.includes('will be retried on a later poll') &&
            (entry.data as { key?: unknown } | undefined)?.key === 'zh',
        ),
      );
    });
  }
});

test('a 403 menu failure is permanent for the menu only: the account stays enabled, later polls skip it, and reconnect retries with the new token', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  api.failNext('setMyCommands', {
    kind: 'http',
    status: 403,
    body: {
      ok: false,
      error_code: 403,
      description: 'Forbidden: bot was blocked by the user',
    },
    languageCode: 'zh',
    times: 1,
  });
  const running = runningTelegramService(t, api, { commandMessages: DEFAULT_AND_ZH });
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const setCalls = () => api.calls.filter((call) => call.method === 'setMyCommands');
  assert.equal(setCalls().length, 2);
  assert.equal(api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'), undefined);
  let stored = await started.service.repository.getSiloAccount(account.id);
  assert.equal(stored?.disabledAt, undefined, '401/403 auth classification never disables the account');
  assert.equal(stored?.credentialError, undefined);

  await started.service.pipeline.recordPoll(account.id);
  await started.service.pipeline.recordPoll(account.id);
  assert.equal(setCalls().length, 2, 'a permanent failure does not retry on later polls');

  const reconnected = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: ROTATED_TOKEN,
  });
  assert.equal(reconnected.id, account.id);
  const reconnectCalls = setCalls().slice(2);
  assert.deepEqual(
    reconnectCalls.map((call) => [call.token, call.params.get('language_code') ?? null]),
    [
      [ROTATED_TOKEN, null],
      [ROTATED_TOKEN, 'zh'],
    ],
  );
  assert.deepEqual(
    api.menuState.get(ROTATED_TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  stored = await started.service.repository.getSiloAccount(account.id);
  assert.equal(stored?.disabledAt, undefined);
  await started.service.pipeline.recordPoll(account.id);
  assert.equal(setCalls().length, 4, 'the reconnected languages are not resent on polls');
});

test('each configured primary language and every fallback case selects one complete block for all four confirmation outcomes and both status replies', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, {
    commandMessages: NON_ENGLISH_FALLBACK,
  });
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });

  const cases: ReadonlyArray<{
    readonly name: string;
    readonly languageCode?: string;
    readonly block: TelegramCommandMessages['default'];
    readonly user: TelegramUser;
  }> = [
    { name: 'zh', languageCode: 'zh', block: ZH_BLOCK, user: { id: 2001, is_bot: false, first_name: 'Zh' } },
    { name: 'zh-hans', languageCode: 'zh-hans', block: ZH_BLOCK, user: { id: 2002, is_bot: false, first_name: 'ZhHans' } },
    { name: 'ZH-HANT', languageCode: 'ZH-HANT', block: ZH_BLOCK, user: { id: 2003, is_bot: false, first_name: 'ZhHant' } },
    { name: 'zh_CN', languageCode: 'zh_CN', block: ZH_BLOCK, user: { id: 2004, is_bot: false, first_name: 'ZhCN' } },
    { name: 'en-GB', languageCode: 'en-GB', block: EN_BLOCK, user: { id: 2005, is_bot: false, first_name: 'EnGB' } },
    { name: 'EN-us', languageCode: 'EN-us', block: EN_BLOCK, user: { id: 2006, is_bot: false, first_name: 'EnUS' } },
    { name: 'unconfigured fr', languageCode: 'fr', block: NON_ENGLISH_DEFAULT_BLOCK, user: { id: 2007, is_bot: false, first_name: 'Fr' } },
    { name: 'unrecognized xx', languageCode: 'xx', block: NON_ENGLISH_DEFAULT_BLOCK, user: { id: 2008, is_bot: false, first_name: 'Xx' } },
    { name: 'missing language_code', block: NON_ENGLISH_DEFAULT_BLOCK, user: { id: 2009, is_bot: false, first_name: 'Missing' } },
    { name: 'malformed tag', languageCode: 'e1', block: NON_ENGLISH_DEFAULT_BLOCK, user: { id: 2010, is_bot: false, first_name: 'Malformed' } },
  ];
  const outcomeOrder = [
    { command: '/webmention_off', reply: 'webmentionDisabled' },
    { command: '/webmention_status', reply: 'webmentionStatusDisabled' },
    { command: '/webmention_off', reply: 'webmentionAlreadyDisabled' },
    { command: '/webmention_status', reply: 'webmentionStatusDisabled' },
    { command: '/webmention_on', reply: 'webmentionEnabled' },
    { command: '/webmention_status', reply: 'webmentionStatusEnabled' },
    { command: '/webmention_on', reply: 'webmentionAlreadyEnabled' },
    { command: '/webmention_status', reply: 'webmentionStatusEnabled' },
  ] as const;
  let messageId = 3_000;
  for (const entry of cases) {
    for (const outcome of outcomeOrder) {
      messageId += 1;
      api.push({
        message: privateMessage(entry.user, outcome.command, entry.languageCode, messageId),
      });
    }
  }

  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 0);
  assert.equal(poll.created, 0);
  assert.equal(poll.suppressed, 0);
  const sends = sendMessageCalls(api);
  const expected = cases.flatMap((entry) =>
    outcomeOrder.map((outcome) => [
      String(entry.user.id),
      entry.block.replies[outcome.reply],
    ]),
  );
  assert.deepEqual(
    sends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    expected,
  );
  for (const call of sends) {
    assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
    assert.equal(call.params.has('parse_mode'), false);
  }
  assert.ok(
    sends.some(
      (call) =>
        call.params.get('chat_id') === '2001' &&
        call.params.get('text') === '中文：已关闭。\n第二行',
    ),
    'the configured text is sent verbatim, including newlines',
  );
  assert.ok(
    sends.some(
      (call) =>
        call.params.get('chat_id') === '2007' &&
        call.params.get('text') === NON_ENGLISH_DEFAULT_BLOCK.replies.webmentionDisabled,
    ),
    'an unconfigured language falls back to the non-English default block',
  );
});

test('language is read afresh for each command and never stored on the author', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, {
    commandMessages: NON_ENGLISH_FALLBACK,
  });
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const commands: ReadonlyArray<{
    readonly text: string;
    readonly languageCode?: string;
    readonly expected: string;
  }> = [
    { text: '/webmention_off', languageCode: 'zh-hans', expected: ZH_BLOCK.replies.webmentionDisabled },
    { text: '/webmention_status', languageCode: 'en-GB', expected: EN_BLOCK.replies.webmentionStatusDisabled },
    { text: '/webmention_off', languageCode: 'en-GB', expected: EN_BLOCK.replies.webmentionAlreadyDisabled },
    { text: '/webmention_status', languageCode: 'zh', expected: ZH_BLOCK.replies.webmentionStatusDisabled },
    { text: '/webmention_on', expected: NON_ENGLISH_DEFAULT_BLOCK.replies.webmentionEnabled },
    { text: '/webmention_status', languageCode: 'fr', expected: NON_ENGLISH_DEFAULT_BLOCK.replies.webmentionStatusEnabled },
    { text: '/webmention_on', languageCode: 'fr', expected: NON_ENGLISH_DEFAULT_BLOCK.replies.webmentionAlreadyEnabled },
    { text: '/webmention_status', languageCode: 'zh-hans', expected: ZH_BLOCK.replies.webmentionStatusEnabled },
  ];
  let messageId = 4_000;
  for (const command of commands) {
    messageId += 1;
    api.push({
      message: privateMessage(BOB, command.text, command.languageCode, messageId),
    });
  }
  await started.service.pipeline.recordPoll(account.id);
  const sends = sendMessageCalls(api);
  assert.deepEqual(
    sends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    commands.map((command) => [String(BOB.id), command.expected]),
  );
  assert.deepEqual(await started.service.repository.listBlocklistEntries(), []);
});

test('command tokens /webmention_off and /webmention_on stay fixed English syntax in configured languages and translated verbs stay silent', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, { commandMessages: MULTILINGUAL });
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  let messageId = 5_000;
  const push = (from: TelegramUser, text: string, languageCode?: string): void => {
    messageId += 1;
    api.push({ message: privateMessage(from, text, languageCode, messageId) });
  };
  push(BOB, '/webmention_off', 'zh-hans');
  push(CAROL, '/webmention 关闭', 'zh');
  push(CAROL, '/webmention 开启', 'en');
  push(CAROL, '/webmention 关', 'zh');
  push(CAROL, '/webmention_关闭', 'zh');
  push(CAROL, '/webmention_开启', 'en');
  push(CAROL, '/webmention_关', 'zh');
  push(CAROL, '/webmention off', 'zh');
  push(DAVE, '/WEBMENTION_OFF', 'en-GB');
  await started.service.pipeline.recordPoll(account.id);
  assert.deepEqual(
    sendMessageCalls(api).map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), ZH_BLOCK.replies.webmentionDisabled],
      [String(DAVE.id), EN_BLOCK.replies.webmentionDisabled],
    ],
    'only the fixed English command tokens are recognized in any language',
  );
  const entries = await started.service.repository.listBlocklistEntries();
  assert.deepEqual(
    entries
      .map((entry) => `${entry.scope.extensionId}:${entry.scope.channelKey} ${entry.authorIdentity}`)
      .sort(),
    [`telegram:* telegram:private:${BOB.id}`, `telegram:* telegram:private:${DAVE.id}`].sort(),
  );
  assert.equal(
    entries.some((entry) => entry.authorIdentity === `telegram:private:${CAROL.id}`),
    false,
    'translated verbs change nothing',
  );

  push(BOB, '/webmention_on', 'zh-hans');
  push(DAVE, '/WEBMENTION_ON', 'en-GB');
  push(CAROL, '/webmention_on', 'zh');
  await started.service.pipeline.recordPoll(account.id);
  const after = sendMessageCalls(api).slice(2);
  assert.deepEqual(
    after.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), ZH_BLOCK.replies.webmentionEnabled],
      [String(DAVE.id), EN_BLOCK.replies.webmentionEnabled],
      [String(CAROL.id), ZH_BLOCK.replies.webmentionAlreadyEnabled],
    ],
  );
  assert.deepEqual(await started.service.repository.listBlocklistEntries(), []);
});

test('/help selects the same localized block as menu descriptions and confirmations, with primary subtags, default fallback and fresh selection per request', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, {
    commandMessages: NON_ENGLISH_FALLBACK,
  });
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.equal(
    new Set([
      NON_ENGLISH_DEFAULT_BLOCK.helpText,
      ZH_BLOCK.helpText,
      EN_BLOCK.helpText,
    ]).size,
    3,
    'the three configured blocks carry distinct help text',
  );
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly languageCode?: string;
    readonly block: TelegramCommandMessages['default'];
    readonly user: TelegramUser;
  }> = [
    { name: 'zh', languageCode: 'zh', block: ZH_BLOCK, user: { id: 2001, is_bot: false, first_name: 'Zh' } },
    { name: 'zh-hans', languageCode: 'zh-hans', block: ZH_BLOCK, user: { id: 2002, is_bot: false, first_name: 'ZhHans' } },
    { name: 'ZH-HANT', languageCode: 'ZH-HANT', block: ZH_BLOCK, user: { id: 2003, is_bot: false, first_name: 'ZhHant' } },
    { name: 'zh_CN', languageCode: 'zh_CN', block: ZH_BLOCK, user: { id: 2004, is_bot: false, first_name: 'ZhCN' } },
    { name: 'en-GB', languageCode: 'en-GB', block: EN_BLOCK, user: { id: 2005, is_bot: false, first_name: 'EnGB' } },
    { name: 'EN-us', languageCode: 'EN-us', block: EN_BLOCK, user: { id: 2006, is_bot: false, first_name: 'EnUS' } },
    { name: 'unconfigured fr', languageCode: 'fr', block: NON_ENGLISH_DEFAULT_BLOCK, user: { id: 2007, is_bot: false, first_name: 'Fr' } },
    { name: 'unrecognized xx', languageCode: 'xx', block: NON_ENGLISH_DEFAULT_BLOCK, user: { id: 2008, is_bot: false, first_name: 'Xx' } },
    { name: 'missing language_code', block: NON_ENGLISH_DEFAULT_BLOCK, user: { id: 2009, is_bot: false, first_name: 'Missing' } },
    { name: 'malformed tag', languageCode: 'e1', block: NON_ENGLISH_DEFAULT_BLOCK, user: { id: 2010, is_bot: false, first_name: 'Malformed' } },
  ];
  let messageId = 6_000;
  for (const entry of cases) {
    messageId += 1;
    api.push({
      message: privateMessage(entry.user, '/help', entry.languageCode, messageId),
    });
  }
  // The same author's language is read fresh for every help request.
  const repeated: ReadonlyArray<{
    readonly languageCode?: string;
    readonly block: TelegramCommandMessages['default'];
  }> = [
    { languageCode: 'zh-hans', block: ZH_BLOCK },
    { languageCode: 'en-GB', block: EN_BLOCK },
    { block: NON_ENGLISH_DEFAULT_BLOCK },
  ];
  for (const entry of repeated) {
    messageId += 1;
    api.push({
      message: privateMessage(BOB, '/help', entry.languageCode, messageId),
    });
  }
  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 0);
  assert.equal(poll.created, 0);
  assert.equal(poll.suppressed, 0);
  assert.deepEqual(await started.service.repository.listBlocklistEntries(), []);
  const sends = sendMessageCalls(api);
  const expected = [
    ...cases.map((entry) => [String(entry.user.id), entry.block.helpText]),
    ...repeated.map((entry) => [String(BOB.id), entry.block.helpText]),
  ];
  assert.deepEqual(
    sends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    expected,
  );
  for (const call of sends) {
    assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
    assert.equal(call.params.has('parse_mode'), false);
    assert.equal(call.params.has('reply_to_message_id'), false);
  }
  assert.ok(
    sends.some(
      (call) =>
        call.params.get('chat_id') === '2001' &&
        call.params.get('text') === ZH_BLOCK.helpText,
    ),
    'the zh block help text is sent verbatim including newlines and punctuation',
  );
  assert.ok(
    sends.some(
      (call) =>
        call.params.get('chat_id') === '2007' &&
        call.params.get('text') === NON_ENGLISH_DEFAULT_BLOCK.helpText,
    ),
    'an unconfigured language falls back to the non-English default block help text',
  );
  // The menu registrations use the same selected block's help description.
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    commandsFor(NON_ENGLISH_DEFAULT_BLOCK),
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'zh'),
    commandsFor(ZH_BLOCK),
  );
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }, 'en'),
    commandsFor(EN_BLOCK),
  );
});
