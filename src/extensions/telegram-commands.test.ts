import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { telegramExtension } from './telegram.ts';
import { createExtensionRegistry } from './index.ts';
import { parseConfiguration } from '../config/configuration.ts';
import type {
  TelegramChat,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramUser,
} from './telegram.ts';
import { REQUIRED_COMMAND_MESSAGES } from './command-message-fixtures.ts';
import { startFakeTelegramBotApi } from './fake-telegram-bot-api.ts';
import type { FakeTelegramBotApi } from './fake-telegram-bot-api.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { authHeaders, runningService } from '../fixtures/running-service.ts';
import {
  ScriptedTransport,
  erroredOutcome,
  failedOutcome,
  fields,
  sentOutcome,
} from '../fixtures/test-doubles.ts';
import type { OutcomeScript } from '../fixtures/test-doubles.ts';

/**
 * Ticket #3: Telegram private-chat `/webmention off` through the highest-level
 * acceptance seam: a real running service over real SQLite, the loopback admin
 * listener, the shipped Telegram extension, the real pipeline, a local fake
 * Telegram Bot API reached over real HTTP, and the scripted Webmention
 * transport. Assertions observe stored entries, interactions/pages/targets,
 * Webmention requests and the exact Bot API calls.
 */

const TOKEN = '123456:TEST-bot-token';
const BOB: TelegramUser = { id: 501, is_bot: false, first_name: 'Bob' };
const CAROL: TelegramUser = { id: 502, is_bot: false, first_name: 'Carol' };
const DAVE: TelegramUser = { id: 777, is_bot: false, first_name: 'Dave' };
const BOB_IDENTITY = 'telegram:501';
const CAROL_IDENTITY = 'telegram:502';
const DAVE_IDENTITY = 'telegram:777';
const CHANNEL_A: TelegramChat = {
  id: -1001111,
  type: 'channel',
  title: 'Channel A',
  username: 'channel_a',
};
const CHANNEL_B: TelegramChat = {
  id: -1005555,
  type: 'channel',
  title: 'Channel B',
  username: 'channel_b',
};
const GROUP_A: TelegramChat = { id: -1002222, type: 'supergroup', title: 'Discussion A' };
const GROUP_B: TelegramChat = { id: -1006666, type: 'supergroup', title: 'Discussion B' };
const OWN_A = 'https://own.example/posts/1';
const OWN_B = 'https://own.example/posts/2';
const SCOPE_A = 'telegram:channel:-1001111';
const SCOPE_B = 'telegram:channel:-1005555';
const NOW = '2026-01-01T00:00:00.000Z';
const REPLY_DISABLED = REQUIRED_COMMAND_MESSAGES.default.replies.webmentionDisabled;
const REPLY_ALREADY_DISABLED = REQUIRED_COMMAND_MESSAGES.default.replies.webmentionAlreadyDisabled;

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

function automaticForward(
  channel: TelegramChat,
  post: TelegramMessage,
  forwardMessageId: number,
  group: TelegramChat,
): TelegramMessage {
  return {
    message_id: forwardMessageId,
    date: post.date + 1,
    chat: group,
    sender_chat: channel,
    is_automatic_forward: true,
    forward_origin: {
      type: 'channel',
      date: post.date,
      chat: channel,
      message_id: post.message_id,
    },
    text: post.text,
    entities: post.entities,
  };
}

interface ChannelFixture {
  readonly channel: TelegramChat;
  readonly group: TelegramChat;
  readonly post: TelegramMessage;
  readonly forwardMessageId: number;
  readonly ownUrl: string;
}

const CHANNEL_FIXTURES: Readonly<Record<'a' | 'b', ChannelFixture>> = {
  a: {
    channel: CHANNEL_A,
    group: GROUP_A,
    post: channelPost(CHANNEL_A, 10, OWN_A),
    forwardMessageId: 500,
    ownUrl: OWN_A,
  },
  b: {
    channel: CHANNEL_B,
    group: GROUP_B,
    post: channelPost(CHANNEL_B, 20, OWN_B),
    forwardMessageId: 600,
    ownUrl: OWN_B,
  },
};

function directComment(
  fixture: ChannelFixture,
  messageId: number,
  from: TelegramUser,
  text: string,
): TelegramMessage {
  return {
    message_id: messageId,
    date: 1_002,
    chat: fixture.group,
    from,
    text,
    reply_to_message: automaticForward(
      fixture.channel,
      fixture.post,
      fixture.forwardMessageId,
      fixture.group,
    ),
    message_thread_id: fixture.forwardMessageId,
  };
}

function privateMessage(from: TelegramUser, text: string, overrides: Partial<TelegramMessage> = {}): TelegramMessage {
  return {
    message_id: 9_001,
    date: 1_003,
    chat: { id: from.id, type: 'private' },
    from,
    text,
    ...overrides,
  };
}

function runningTelegramService(
  t: TestContext,
  botApi: FakeTelegramBotApi,
  options: {
    readonly commandMessages?: typeof REQUIRED_COMMAND_MESSAGES;
    readonly script?: OutcomeScript;
  } = {},
) {
  return runningService(t, {
    prefix: 'luigi-telegram-commands-',
    dormant: true,
    // The extension talks to the local fake Bot API over loopback; Webmention
    // delivery stays the scripted fixture transport.
    service: {
      deliveryIntervalMs: 60_000,
      fetch: globalThis.fetch,
      ...(options.script === undefined ? {} : { transport: new ScriptedTransport(options.script) }),
    },
    extensions: ({ items }) => ({
      fake: fakeExtension({ id: 'fake', items }),
      telegram: telegramExtension({
        apiBaseUrl: botApi.origin,
        longPollTimeoutSeconds: 0,
        now: () => new Date(NOW),
        commandMessages: options.commandMessages ?? REQUIRED_COMMAND_MESSAGES,
      }),
    }),
  });
}

interface EntryJson {
  readonly scope: string;
  readonly extensionId: string;
  readonly channelKey: string;
  readonly authorIdentity: string;
  readonly createdAt: string;
}

async function apiList(base: string, query = ''): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/admin/api/blocklist${query}`, {
    headers: authHeaders(),
  });
  return { status: response.status, body: await response.json() };
}

async function apiAdd(
  base: string,
  scope: string,
  authorIdentity: string,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/admin/api/blocklist`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ scope, authorIdentity }),
  });
  return { status: response.status, body: await response.json() };
}

function sendMessageCalls(api: FakeTelegramBotApi) {
  return api.calls.filter((call) => call.method === 'sendMessage');
}

test('a fresh /webmention off adds only the sender extension-wide entry, confirms with the configured text, and refuses that author future comments in every channel', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const repository = started.service.repository;
  const commentInteractions = async () =>
    (await repository.listInteractions(account.id)).filter(
      (interaction) => interaction.kind !== 'own-post',
    );
  const a = CHANNEL_FIXTURES.a;
  const b = CHANNEL_FIXTURES.b;

  api.push({ channel_post: a.post });
  api.push({ channel_post: b.post });
  api.push({ message: directComment(a, 501, BOB, 'Bob before opting out') });
  const before = await started.service.pipeline.recordPoll(account.id);
  assert.equal(before.ownPosts, 2);
  assert.equal(before.created, 1, 'the default-empty blocklist admits a new comment');
  assert.equal(before.suppressed, 0);
  assert.equal(started.transport.requests.length, 1);
  assert.equal(started.transport.requests[0]?.target, OWN_A);
  assert.equal((await commentInteractions()).length, 1);

  const commandId = api.push({ message: privateMessage(BOB, '/webmention off') });
  const afterCommand = await started.service.pipeline.recordPoll(account.id);
  assert.equal(afterCommand.fetched, 0, 'a control event is not an ordinary fetched item');
  assert.equal(afterCommand.created, 0, 'a private command never becomes an interaction');
  assert.equal(afterCommand.suppressed, 0);
  assert.equal(started.transport.requests.length, 1, 'the command sends no Webmention');
  const entries = await apiList(started.base);
  assert.equal(entries.status, 200);
  assert.deepEqual(entries.body, {
    count: 1,
    entries: [
      {
        scope: 'telegram:*',
        extensionId: 'telegram',
        channelKey: '*',
        authorIdentity: BOB_IDENTITY,
        createdAt: NOW,
      },
    ],
  });

  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  const send = sends[0];
  assert.ok(send !== undefined);
  assert.equal(send.token, TOKEN);
  assert.deepEqual([...send.params.keys()].sort(), ['chat_id', 'text']);
  assert.equal(send.params.get('chat_id'), String(BOB.id));
  assert.equal(send.params.get('text'), REPLY_DISABLED);
  assert.equal(send.params.has('parse_mode'), false);
  assert.equal(send.params.has('reply_to_message_id'), false);

  // The consumed command advanced the cursor: another poll fetches nothing and
  // never resends a confirmation.
  const idle = await started.service.pipeline.recordPoll(account.id);
  assert.equal(idle.fetched, 0);
  assert.equal(sendMessageCalls(api).length, 1);
  const getUpdates = api.calls.filter((call) => call.method === 'getUpdates');
  const lastGetUpdates = getUpdates.at(-1);
  assert.ok(lastGetUpdates !== undefined);
  assert.equal(lastGetUpdates.params.get('offset'), String(commandId + 1));

  // A comment after the instruction is refused in every tracked channel with
  // no interaction, source page, target or Webmention.
  api.push({ message: directComment(a, 502, BOB, 'Bob after opting out in A') });
  api.push({ message: directComment(b, 601, BOB, 'Bob after opting out in B') });
  api.push({ message: directComment(a, 503, CAROL, 'Carol remains enabled') });
  const requestsBefore = started.transport.requests.length;
  const refused = await started.service.pipeline.recordPoll(account.id);
  assert.equal(refused.created, 1, 'only Carol is admitted');
  assert.equal(refused.suppressed, 2);
  assert.equal(started.transport.requests.length, requestsBefore + 1);
  assert.equal(started.transport.requests.at(-1)?.target, OWN_A);
  assert.equal((await commentInteractions()).length, 2);
  const examined = started.service.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 2);
  for (const entry of examined) {
    assert.equal(entry.authorIdentity, BOB_IDENTITY);
    assert.equal(entry.reason, 'author is blocklisted for this channel');
    assert.notEqual(entry.channelScope, 'telegram:*');
  }
  assert.equal(sendMessageCalls(api).length, 1, 'only the command produced a reply');
});

test('repeating /webmention off and an operator-created wildcard report already disabled without rewriting creation time, while per-channel, other-author and other-extension entries stay untouched', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.push({ channel_post: CHANNEL_FIXTURES.a.post });
  api.push({ channel_post: CHANNEL_FIXTURES.b.post });
  await started.service.pipeline.recordPoll(account.id);

  const partial = await apiAdd(started.base, SCOPE_B, BOB_IDENTITY);
  assert.equal(partial.status, 200);
  const operatorWildcard = await apiAdd(started.base, 'telegram:*', DAVE_IDENTITY);
  assert.equal(operatorWildcard.status, 200);
  const otherExtension = await apiAdd(started.base, 'fake:channel:-1001111', BOB_IDENTITY);
  assert.equal(otherExtension.status, 200);
  const otherAuthor = await apiAdd(started.base, SCOPE_A, CAROL_IDENTITY);
  assert.equal(otherAuthor.status, 200);
  const before = await apiList(started.base);
  assert.equal(before.status, 200);
  assert.equal(before.body.count, 4);

  api.push({ message: privateMessage(BOB, '/webmention off') });
  await started.service.pipeline.recordPoll(account.id);
  assert.equal(sendMessageCalls(api).at(-1)?.params.get('text'), REPLY_DISABLED);
  assert.equal(sendMessageCalls(api).at(-1)?.params.get('chat_id'), String(BOB.id));
  const afterFirst = await apiList(started.base);
  assert.equal(afterFirst.body.count, 5);
  const bobWildcard = (afterFirst.body.entries as EntryJson[]).find(
    (entry) => entry.scope === 'telegram:*' && entry.authorIdentity === BOB_IDENTITY,
  );
  assert.ok(bobWildcard !== undefined);
  assert.equal(bobWildcard.createdAt, NOW);
  assert.ok(
    (afterFirst.body.entries as EntryJson[]).some(
      (entry) => entry.scope === SCOPE_B && entry.authorIdentity === BOB_IDENTITY,
    ),
    'the pre-existing per-channel entry remains after off',
  );
  assert.ok(
    (afterFirst.body.entries as EntryJson[]).some(
      (entry) => entry.scope === 'fake:channel:-1001111' && entry.authorIdentity === BOB_IDENTITY,
    ),
  );
  assert.ok(
    (afterFirst.body.entries as EntryJson[]).some(
      (entry) => entry.scope === SCOPE_A && entry.authorIdentity === CAROL_IDENTITY,
    ),
  );

  // Move the clock so a rewritten or newly created row would show a new time.
  started.clock.advance(60_000);
  api.push({ message: privateMessage(BOB, '/webmention off') });
  api.push({ message: privateMessage(DAVE, '/webmention off') });
  const sendsBefore = sendMessageCalls(api).length;
  await started.service.pipeline.recordPoll(account.id);
  const repeatedSends = sendMessageCalls(api).slice(sendsBefore);
  assert.equal(repeatedSends.length, 2);
  assert.deepEqual(
    repeatedSends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), REPLY_ALREADY_DISABLED],
      [String(DAVE.id), REPLY_ALREADY_DISABLED],
    ],
  );
  const afterRepeat = await apiList(started.base);
  assert.equal(afterRepeat.body.count, 5, 'already-disabled commands add no rows');
  assert.deepEqual(
    (afterRepeat.body.entries as EntryJson[]).find(
      (entry) => entry.scope === 'telegram:*' && entry.authorIdentity === BOB_IDENTITY,
    ),
    bobWildcard,
    'the existing wildcard row keeps its original creation time',
  );
  assert.deepEqual(
    (afterRepeat.body.entries as EntryJson[]).find(
      (entry) => entry.scope === 'telegram:*' && entry.authorIdentity === DAVE_IDENTITY,
    ),
    operatorWildcard.body.entry,
    'an operator-created wildcard row is already disabled and keeps its time',
  );
});

test('every accepted ASCII case, whitespace and bot-username spelling disables its own sender and receives the plain configured text', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const cases: ReadonlyArray<{ readonly text: string; readonly id: number }> = [
    { text: '/webmention off', id: 1001 },
    { text: '/WEBMENTION OFF', id: 1002 },
    { text: '/WebMention Off', id: 1003 },
    { text: '  /webmention   off  ', id: 1004 },
    { text: '\n/webmention\toff\n', id: 1005 },
    { text: '/webmention@luigi_test_bot off', id: 1006 },
    { text: '/webmention@LUIGI_TEST_BOT OFF', id: 1007 },
    { text: '/WEBMENTION@Luigi_Test_Bot off', id: 1008 },
  ];
  for (const entry of cases) {
    api.push({
      message: privateMessage(
        { id: entry.id, is_bot: false, first_name: `User ${entry.id}` },
        entry.text,
        { message_id: entry.id },
      ),
    });
  }
  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.created, 0);
  assert.equal(poll.suppressed, 0);

  const entries = await apiList(started.base);
  assert.equal(entries.status, 200);
  assert.deepEqual(
    (entries.body.entries as EntryJson[])
      .map((entry) => `${entry.scope} ${entry.authorIdentity} ${entry.createdAt}`)
      .sort(),
    cases.map((entry) => `telegram:* telegram:${entry.id} ${NOW}`).sort(),
  );
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, cases.length);
  assert.deepEqual(
    sends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    cases.map((entry) => [String(entry.id), REPLY_DISABLED]),
  );
  for (const call of sends) {
    assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
  }
  assert.equal(
    api.calls.filter((call) => call.method === 'getMe').length,
    2,
    'the bot username is fetched once for connect and once for the whole suffixed batch',
  );
});

test('invalid private text, on, bots, edits, forwards, group and channel command lookalikes and non-message updates never emit a control request or reply', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.push({ channel_post: CHANNEL_FIXTURES.a.post });
  api.push({ channel_post: CHANNEL_FIXTURES.b.post });
  await started.service.pipeline.recordPoll(account.id);

  const invalidTexts = [
    '/webmention on',
    '/webmention ON',
    '/webmention@luigi_test_bot on',
    '/webmention',
    '/webmention ',
    '/webmention off now',
    '/webmention off please',
    '/webmention  off\nnow',
    '/webmention off!',
    '/webmention off.',
    '/webmention. off',
    '/webmention, off',
    "/webmention 'off'",
    '/webmention@other_bot off',
    '/webmention@luigi_test_bots off',
    '/webmention@ off',
    '/webmention off@luigi_test_bot',
    '/mention off',
    '/webmentionx off',
    '/webmention o',
    '/webmention of',
    '/webmention offs',
    '/webmention aus',
    '/webmention apagar',
    '/webmention 关',
    'off /webmention',
    'off',
    'hello',
    '',
  ];
  for (const [index, text] of invalidTexts.entries()) {
    api.push({
      message: privateMessage(
        { id: 2000 + index, is_bot: false, first_name: `Invalid ${index}` },
        text,
        { message_id: 2000 + index },
      ),
    });
  }
  // A bot sender is never eligible even with the exact private command text.
  api.push({
    message: privateMessage(
      { id: 2900, is_bot: true, first_name: 'Other bot', username: 'other_bot' },
      '/webmention off',
    ),
  });
  // A private message edited into a command stays silent.
  api.push({
    edited_message: privateMessage(
      { id: 2901, is_bot: false, first_name: 'Edited' },
      '/webmention off',
    ),
  });
  // Forwarded copies are ignored, both the current and legacy Bot API shapes.
  api.push({
    message: privateMessage(
      { id: 2902, is_bot: false, first_name: 'Forwarder' },
      '/webmention off',
      {
        forward_origin: {
          type: 'user',
          date: 1_000,
          sender_user: BOB,
        },
      },
    ),
  });
  api.push({
    message: privateMessage(
      { id: 2903, is_bot: false, first_name: 'Legacy forwarder' },
      '/webmention off',
      { forward_from: BOB },
    ),
  });
  // A group message that looks like a command remains an ordinary direct comment.
  api.push({ message: directComment(CHANNEL_FIXTURES.a, 701, BOB, '/webmention off') });
  // A channel post that looks like a command remains an ordinary own post.
  api.push({
    channel_post: {
      message_id: 21,
      date: 1_000,
      chat: CHANNEL_B,
      sender_chat: CHANNEL_B,
      text: '/webmention off',
    },
  });
  // Other update kinds never produce a control request.
  api.push({ callback_query: { id: 'callback-1', from: BOB, data: '/webmention off' } });
  api.push({ my_chat_member: { chat: { id: BOB.id, type: 'private' }, from: BOB } });
  // A synthetic message without a real from user is not eligible either.
  api.push({
    message: {
      message_id: 702,
      date: 1_003,
      chat: { id: 2904, type: 'private' },
      text: '/webmention off',
    },
  });

  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1, 'the group command lookalike is recorded as the ordinary comment it is');
  assert.equal(poll.ownPosts, 1, 'the channel command lookalike is an ordinary own post');
  assert.equal(sendMessageCalls(api).length, 0, 'invalid private text is silent');
  const entries = await apiList(started.base);
  assert.equal(entries.status, 200);
  assert.deepEqual(entries.body, { count: 0, entries: [] });
  const interactionBodies = (await started.service.repository.listInteractions(account.id))
    .filter((interaction) => interaction.kind !== 'own-post')
    .map((interaction) => interaction.body)
    .filter((body) => body === '/webmention off');
  assert.equal(interactionBodies.length, 1, 'only the group lookalike was recorded as a comment');
  assert.equal(started.transport.requests.length, 1);
  assert.equal(started.transport.requests[0]?.target, OWN_A);
});

test('a bot without a username accepts only the bare command and rejects the suffixed form silently', async (t) => {
  const api = await startFakeTelegramBotApi(t, {
    bot: { id: 900, is_bot: true, first_name: 'Nameless' },
  });
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.push({
    message: privateMessage({ id: 3001, is_bot: false, first_name: 'Bare' }, '/webmention off'),
  });
  api.push({
    message: privateMessage(
      { id: 3002, is_bot: false, first_name: 'Suffixed' },
      '/webmention@luigi_test_bot off',
    ),
  });
  await started.service.pipeline.recordPoll(account.id);
  const entries = await apiList(started.base);
  assert.equal(entries.status, 200);
  assert.deepEqual(
    (entries.body.entries as EntryJson[]).map(
      (entry) => `${entry.scope} ${entry.authorIdentity}`,
    ),
    ['telegram:* telegram:3001'],
  );
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), '3001');
  assert.equal(sends[0]?.params.get('text'), REPLY_DISABLED);
});

test('within one Telegram batch a comment before /webmention off is admitted under the old state and a later comment is refused', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  api.push({ message: directComment(a, 801, BOB, 'Bob before the command in the batch') });
  api.push({ message: privateMessage(BOB, '/webmention off') });
  api.push({ message: directComment(a, 802, BOB, 'Bob after the command in the batch') });
  api.push({ message: directComment(a, 803, CAROL, 'Carol after the command in the batch') });
  const requestsBefore = started.transport.requests.length;
  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 3);
  assert.equal(poll.created, 2, 'the earlier comment and Carol are admitted');
  assert.equal(poll.suppressed, 1, 'only the comment after the command is refused');
  assert.equal(started.transport.requests.length, requestsBefore + 2);
  const recorded = (await started.service.repository.listInteractions(account.id))
    .filter((interaction) => interaction.kind !== 'own-post')
    .map((interaction) => interaction.body);
  assert.ok(recorded.includes('Bob before the command in the batch'));
  assert.ok(recorded.includes('Carol after the command in the batch'));
  assert.equal(recorded.includes('Bob after the command in the batch'), false);
  const examined = started.service.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.body, 'Bob after the command in the batch');
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('text'), REPLY_DISABLED);
  const entries = await apiList(started.base);
  assert.deepEqual(
    (entries.body.entries as EntryJson[]).map(
      (entry) => `${entry.scope} ${entry.authorIdentity}`,
    ),
    ['telegram:* telegram:501'],
  );
});

test('within one batch /webmention off before a comment refuses that comment, and later elements still progress', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  api.push({ message: privateMessage(DAVE, '/webmention off') });
  api.push({ message: directComment(a, 811, DAVE, 'Dave after his command in the batch') });
  api.push({ message: directComment(a, 812, CAROL, 'Carol later in the batch') });
  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 2);
  assert.equal(poll.created, 1, 'Carol later in the batch is still admitted');
  assert.equal(poll.suppressed, 1);
  assert.equal(started.transport.requests.length, 1);
  assert.equal(started.transport.requests[0]?.target, OWN_A);
  const recorded = (await started.service.repository.listInteractions(account.id))
    .filter((interaction) => interaction.kind !== 'own-post')
    .map((interaction) => interaction.body);
  assert.deepEqual(recorded, ['Carol later in the batch']);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), String(DAVE.id));
  assert.equal(sends[0]?.params.get('text'), REPLY_DISABLED);
});

const CONFIRMATION_FAILURES = [
  { name: 'network failure', failure: { kind: 'network' } },
  {
    name: 'HTTP 429 rate limit',
    failure: {
      kind: 'http',
      status: 429,
      body: {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests: retry after 1',
        parameters: { retry_after: 1 },
      },
    },
  },
  {
    name: 'Bot API rejection',
    failure: {
      kind: 'http',
      status: 400,
      body: { ok: false, error_code: 400, description: 'Bad Request: chat not found' },
    },
  },
] as const;

for (const confirmationFailure of CONFIRMATION_FAILURES) {
  test(`a sendMessage ${confirmationFailure.name} after commit keeps the blocklist change, consumes the update, logs a sanitized warning and lets later elements and a repeat succeed`, async (t) => {
    const api = await startFakeTelegramBotApi(t);
    const running = runningTelegramService(t, api);
    const started = await running.start();
    const account = await started.service.pipeline.connectAccount({
      extensionId: 'telegram',
      credential: TOKEN,
    });
    const a = CHANNEL_FIXTURES.a;
    api.push({ channel_post: a.post });
    await started.service.pipeline.recordPoll(account.id);

    api.failNext('sendMessage', confirmationFailure.failure);
    api.push({ message: privateMessage(BOB, '/webmention off') });
    api.push({ message: directComment(a, 821, BOB, 'Bob after the failed confirmation') });
    // Invalid private text with a distinctive marker must never be logged.
    api.push({
      message: privateMessage(DAVE, 'PRIVATE-SECRET-PHRASE /webmention off'),
    });
    api.push({ message: privateMessage(CAROL, '/webmention off') });
    const poll = await started.service.pipeline.recordPoll(account.id);
    assert.equal(poll.created, 0);
    assert.equal(poll.suppressed, 1, 'Bob is blocked even though his confirmation failed');
    assert.equal(started.transport.requests.length, 0);

    const entries = await apiList(started.base);
    assert.equal(entries.status, 200);
    assert.deepEqual(
      (entries.body.entries as EntryJson[])
        .map((entry) => `${entry.scope} ${entry.authorIdentity} ${entry.createdAt}`)
        .sort(),
      [`telegram:* ${BOB_IDENTITY} ${NOW}`, `telegram:* ${CAROL_IDENTITY} ${NOW}`].sort(),
    );
    const sends = sendMessageCalls(api);
    assert.equal(sends.length, 2, 'Bob attempted, Carol succeeded');
    assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
    assert.equal(sends[0]?.params.get('text'), REPLY_DISABLED);
    assert.equal(sends[1]?.params.get('chat_id'), String(CAROL.id));
    assert.equal(sends[1]?.params.get('text'), REPLY_DISABLED);

    const warnings = started.logger.entries.filter(
      (entry) => entry.message === 'Telegram command confirmation failed',
    );
    assert.equal(warnings.length, 1);
    const warning = warnings[0];
    assert.ok(warning !== undefined);
    const warningFields = fields(warning);
    assert.equal(warningFields['authorIdentity'], BOB_IDENTITY);
    assert.equal(warningFields['outcome'], 'newlyDisabled');
    assert.equal(typeof warningFields['error'], 'string');
    assert.equal(String(warningFields['error']).includes(TOKEN), false);
    assert.equal(String(warningFields['error']).includes(encodeURIComponent(TOKEN)), false);

    const logText = JSON.stringify(started.logger.entries);
    assert.equal(logText.includes(TOKEN), false, 'the bot token never appears in logs');
    assert.equal(logText.includes(encodeURIComponent(TOKEN)), false);
    assert.equal(logText.includes('/webmention off'), false, 'raw private text never appears in logs');
    assert.equal(logText.includes('PRIVATE-SECRET-PHRASE'), false);
    assert.equal(logText.includes(REPLY_DISABLED), false);
    assert.equal(logText.includes(REPLY_ALREADY_DISABLED), false);

    // The failed update was consumed: an idle poll repeats nothing.
    assert.equal((await started.service.pipeline.recordPoll(account.id)).fetched, 0);
    assert.equal(sendMessageCalls(api).length, 2);

    // Repeating the command reports the now-current state and tries a fresh reply.
    api.push({ message: privateMessage(BOB, '/webmention off') });
    await started.service.pipeline.recordPoll(account.id);
    const repeated = sendMessageCalls(api);
    assert.equal(repeated.length, 3);
    assert.equal(repeated[2]?.params.get('chat_id'), String(BOB.id));
    assert.equal(repeated[2]?.params.get('text'), REPLY_ALREADY_DISABLED);
    const entriesAfter = await apiList(started.base);
    assert.equal(entriesAfter.body.count, 2);
    assert.equal(
      (entriesAfter.body.entries as EntryJson[]).find(
        (entry) => entry.authorIdentity === BOB_IDENTITY,
      )?.createdAt,
      NOW,
    );
  });
}

test('a blocklist transition write failure sends no confirmation, leaves the cursor unadvanced and retries the whole batch on the next poll', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  const originalAdd = repository.addBlocklistEntryIfAbsent.bind(repository);
  let failOnce = true;
  const patched = repository as unknown as {
    addBlocklistEntryIfAbsent: typeof repository.addBlocklistEntryIfAbsent;
  };
  patched.addBlocklistEntryIfAbsent = async (key) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated blocklist write failure');
    }
    return originalAdd(key);
  };

  const cursorBefore = (await repository.getSiloAccount(account.id))?.cursor;
  api.push({ message: privateMessage(BOB, '/webmention off') });
  api.push({ message: directComment(a, 831, BOB, 'Bob after the failed transition') });
  api.push({ message: directComment(a, 832, CAROL, 'Carol after the failed transition') });
  await assert.rejects(
    () => started.service.pipeline.recordPoll(account.id),
    /simulated blocklist write failure/,
  );
  assert.equal(sendMessageCalls(api).length, 0, 'no success confirmation for a failed transition');
  assert.deepEqual((await apiList(started.base)).body, { count: 0, entries: [] });
  assert.equal((await repository.getSiloAccount(account.id))?.cursor, cursorBefore);
  assert.equal(
    (await repository.listInteractions(account.id)).filter(
      (interaction) => interaction.kind !== 'own-post',
    ).length,
    0,
    'no later item in the batch was processed while the transition failed',
  );
  assert.equal(started.transport.requests.length, 0);

  const retried = await started.service.pipeline.recordPoll(account.id);
  assert.equal(retried.created, 1, 'Carol is admitted after the retried command');
  assert.equal(retried.suppressed, 1, 'Bob is refused after the retried command');
  assert.equal(started.transport.requests.length, 1);
  assert.equal(started.transport.requests[0]?.target, OWN_A);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[0]?.params.get('text'), REPLY_DISABLED);
  assert.notEqual((await repository.getSiloAccount(account.id))?.cursor, cursorBefore);
  const entries = await apiList(started.base);
  assert.deepEqual(
    (entries.body.entries as EntryJson[]).map(
      (entry) => `${entry.scope} ${entry.authorIdentity}`,
    ),
    ['telegram:* telegram:501'],
  );
});

test('a replay after a committed command and a failed cursor save reports already disabled and sends a fresh confirmation', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  api.push({ message: privateMessage(BOB, '/webmention off') });
  api.push({ message: directComment(a, 841, BOB, 'Bob after the replayed command') });

  const originalUpdate = repository.updateSiloAccount.bind(repository);
  let failOnce = true;
  const patched = repository as unknown as {
    updateSiloAccount: typeof repository.updateSiloAccount;
  };
  patched.updateSiloAccount = async (record) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated cursor save failure');
    }
    return originalUpdate(record);
  };
  await assert.rejects(
    () => started.service.pipeline.recordPoll(account.id),
    /simulated cursor save failure/,
  );
  // The blocklist write and first reply committed before the failed offset save.
  assert.deepEqual(
    (await apiList(started.base)).body.entries.map(
      (entry: EntryJson) => `${entry.scope} ${entry.authorIdentity} ${entry.createdAt}`,
    ),
    [`telegram:* ${BOB_IDENTITY} ${NOW}`],
  );
  assert.deepEqual(
    sendMessageCalls(api).map((call) => call.params.get('text')),
    [REPLY_DISABLED],
  );
  assert.equal(started.transport.requests.length, 0);

  await started.service.pipeline.recordPoll(account.id);
  assert.deepEqual(
    sendMessageCalls(api).map((call) => call.params.get('text')),
    [REPLY_DISABLED, REPLY_ALREADY_DISABLED],
    'the replayed command confirms that the state was already in effect',
  );
  assert.equal((await apiList(started.base)).body.count, 1);
  assert.equal(started.transport.requests.length, 0);
  assert.equal(
    (await repository.listInteractions(account.id)).filter(
      (interaction) => interaction.kind !== 'own-post',
    ).length,
    0,
  );
});

test('configured confirmation text with newlines, markup-like punctuation and surrounding spaces is sent verbatim as plain text', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const commandMessages = {
    default: {
      menuDescription: '  Menu: /webmention off\n*not markup*  ',
      replies: {
        webmentionDisabled: '  *Off* <b>plain</b>\nline two\n  ',
        webmentionAlreadyDisabled: '\nAlready off: {name} $1 _under_\n',
        webmentionEnabled: 'On: **not bold**',
        webmentionAlreadyEnabled: 'Already on: <i>plain</i>',
      },
    },
  };
  const running = runningTelegramService(t, api, { commandMessages });
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.push({ message: privateMessage(BOB, '/webmention off') });
  api.push({ message: privateMessage(BOB, '/webmention off') });
  await started.service.pipeline.recordPoll(account.id);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 2);
  assert.deepEqual(
    sends.map((call) => call.params.get('text')),
    [
      commandMessages.default.replies.webmentionDisabled,
      commandMessages.default.replies.webmentionAlreadyDisabled,
    ],
  );
  for (const call of sends) {
    assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
    assert.equal(call.params.get('chat_id'), String(BOB.id));
    assert.equal(call.params.has('parse_mode'), false);
    assert.equal(call.params.has('reply_to_message_id'), false);
    assert.equal(call.params.has('reply_markup'), false);
  }
});

test('extension-wide disabling persists across restart and reconnect and still refuses comments in a channel first seen later', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await first.service.pipeline.recordPoll(account.id);
  api.push({ message: privateMessage(BOB, '/webmention off') });
  await first.service.pipeline.recordPoll(account.id);
  const entriesBefore = await apiList(first.base);
  assert.equal(entriesBefore.body.count, 1);
  await first.service.stop();

  const second = await running.start();
  const entriesAfterRestart = await apiList(second.base);
  assert.equal(entriesAfterRestart.status, 200);
  assert.deepEqual(entriesAfterRestart.body, entriesBefore.body);

  // Reconnecting the same bot identity with a replaced credential keeps the entry.
  const reconnected = await second.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: '654321:ROTATED-bot-token',
  });
  assert.equal(reconnected.id, account.id);
  assert.deepEqual((await apiList(second.base)).body, entriesBefore.body);

  const channelC: TelegramChat = {
    id: -1007777,
    type: 'channel',
    title: 'Channel C',
    username: 'channel_c',
  };
  const groupC: TelegramChat = { id: -1008888, type: 'supergroup', title: 'Discussion C' };
  const ownC = 'https://own.example/posts/3';
  const fixtureC: ChannelFixture = {
    channel: channelC,
    group: groupC,
    post: channelPost(channelC, 30, ownC),
    forwardMessageId: 700,
    ownUrl: ownC,
  };
  api.push({ channel_post: fixtureC.post });
  api.push({ message: directComment(fixtureC, 851, BOB, 'Bob in a channel first seen later') });
  api.push({ message: directComment(fixtureC, 852, CAROL, 'Carol in a channel first seen later') });
  const poll = await second.service.pipeline.recordPoll(account.id);
  assert.equal(poll.ownPosts, 1);
  assert.equal(poll.created, 1, 'only Carol is admitted in the newly tracked channel');
  assert.equal(poll.suppressed, 1);
  assert.equal(second.transport.requests.length, 1);
  assert.equal(second.transport.requests[0]?.target, ownC);
  const entriesAfterPoll = await apiList(second.base);
  assert.deepEqual(entriesAfterPoll.body, entriesBefore.body);
});

test('disabling leaves a recorded interaction, its page, ETag and target intact while manual resend and edit redelivery continue and later comments stay refused', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, {
    script: (_request, attempt) => (attempt === 1 ? failedOutcome(404) : sentOutcome()),
  });
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  const originalComment = directComment(a, 861, BOB, 'Bob recorded before opting out');
  api.push({ channel_post: a.post });
  api.push({ message: originalComment });
  const firstPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(firstPoll.created, 1);
  assert.equal(started.transport.requests.length, 1);

  const recorded = (await repository.listInteractions(account.id)).find(
    (interaction) => interaction.kind !== 'own-post',
  );
  assert.ok(recorded !== undefined);
  const recordedPage = await repository.findSourcePageByInteraction(recorded.id);
  assert.ok(recordedPage !== undefined);
  const recordedTargets = await repository.listTargets(recordedPage.id);
  assert.equal(recordedTargets.length, 1);
  const target = recordedTargets[0];
  assert.ok(target !== undefined);
  assert.equal(target.state, 'failed');
  const renderedBefore = await started.service.pipeline.renderSourcePage(recordedPage.opaqueId);
  assert.ok(renderedBefore?.etag !== undefined);

  api.push({ message: privateMessage(BOB, '/webmention off') });
  await started.service.pipeline.recordPoll(account.id);
  assert.equal(started.transport.requests.length, 1, 'disabling sends no new Webmention');
  assert.deepEqual(await repository.getInteraction(recorded.id), recorded);
  assert.deepEqual(await repository.getSourcePage(recordedPage.id), recordedPage);
  assert.deepEqual(await repository.listTargets(recordedPage.id), recordedTargets);
  const renderedAfterDisable = await started.service.pipeline.renderSourcePage(
    recordedPage.opaqueId,
  );
  assert.equal(renderedAfterDisable?.etag, renderedBefore.etag);
  assert.equal(renderedAfterDisable?.html, renderedBefore.html);

  // A recorded failed target can still be manually resent after disabling.
  const resent = await started.service.pipeline.resendTarget(target.id);
  assert.equal(resent?.state, 'sent');
  assert.equal(started.transport.requests.length, 2);
  assert.deepEqual(await repository.getSourcePage(recordedPage.id), recordedPage);
  assert.equal(
    (await started.service.pipeline.renderSourcePage(recordedPage.opaqueId))?.etag,
    renderedBefore.etag,
  );

  // Edit-triggered redelivery keeps working for the recorded interaction, and a
  // newly observed comment from the same disabled author is still refused.
  api.push({
    edited_message: { ...originalComment, text: 'Bob edited after opting out' },
  });
  api.push({ message: directComment(a, 862, BOB, 'Bob new comment after opting out') });
  const editPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(editPoll.updated, 1);
  assert.equal(editPoll.created, 0);
  assert.equal(editPoll.suppressed, 1);
  assert.equal(started.transport.requests.length, 3);
  const updated = await repository.getInteraction(recorded.id);
  assert.equal(updated?.body, 'Bob edited after opting out');
  const pageAfterEdit = await repository.findSourcePageByInteraction(recorded.id);
  assert.equal(pageAfterEdit?.opaqueId, recordedPage.opaqueId);
  assert.equal((await repository.listInteractions(account.id)).filter((i) => i.kind !== 'own-post').length, 1);
  assert.equal(
    (await repository.listInteractions(account.id)).some(
      (interaction) => interaction.body === 'Bob new comment after opting out',
    ),
    false,
  );
});

test('structured logs identify the author, outcome, scope and entry while excluding raw private text, configured reply text and the bot token', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api);
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);
  api.push({ message: privateMessage(DAVE, 'PRIVATE-SECRET-PHRASE /webmention off') });
  api.push({ message: privateMessage(BOB, '/webmention off') });
  await started.service.pipeline.recordPoll(account.id);

  const logText = JSON.stringify(started.logger.entries);
  assert.equal(logText.includes('/webmention off'), false);
  assert.equal(logText.includes('PRIVATE-SECRET-PHRASE'), false);
  assert.equal(logText.includes(TOKEN), false);
  assert.equal(logText.includes(encodeURIComponent(TOKEN)), false);
  assert.equal(logText.includes(REPLY_DISABLED), false);

  const eventLogs = started.logger.entries.filter(
    (entry) => entry.message === 'account control event applied',
  );
  assert.equal(eventLogs.length, 1);
  const eventLog = eventLogs[0];
  assert.ok(eventLog !== undefined);
  const eventFields = fields(eventLog);
  assert.equal(eventFields['authorIdentity'], BOB_IDENTITY);
  assert.equal(eventFields['outcome'], 'newlyDisabled');
  assert.equal(eventFields['channelScope'], 'telegram:*');
  const blocklistLogs = started.logger.entries.filter(
    (entry) => entry.message === 'account blocklist control applied',
  );
  assert.equal(blocklistLogs.length, 1);
  const blocklistLog = blocklistLogs[0];
  assert.ok(blocklistLog !== undefined);
  const blocklistFields = fields(blocklistLog);
  assert.equal(blocklistFields['authorIdentity'], BOB_IDENTITY);
  assert.equal(blocklistFields['outcome'], 'newlyDisabled');
  assert.equal(blocklistFields['channelScope'], 'telegram:*');
  assert.equal((blocklistFields['entry'] as EntryJson).authorIdentity, BOB_IDENTITY);
});

test('an error-state target still retries and delivers after the author turns Webmentions off', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, api, {
    script: (_request, attempt) => (attempt === 1 ? erroredOutcome('server-error') : sentOutcome()),
  });
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  api.push({ message: directComment(a, 871, BOB, 'Bob retried after opting out') });
  const firstPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(firstPoll.created, 1);
  assert.equal(started.transport.requests.length, 1);
  const recorded = (await repository.listInteractions(account.id)).find(
    (interaction) => interaction.kind !== 'own-post',
  );
  assert.ok(recorded !== undefined);
  const page = await repository.findSourcePageByInteraction(recorded.id);
  assert.ok(page !== undefined);
  const [target] = await repository.listTargets(page.id);
  assert.ok(target !== undefined);
  assert.equal(target.state, 'error');
  const renderedBefore = await started.service.pipeline.renderSourcePage(page.opaqueId);

  api.push({ message: privateMessage(BOB, '/webmention off') });
  await started.service.pipeline.recordPoll(account.id);
  assert.equal(started.transport.requests.length, 1, 'disabling does not trigger a resend by itself');
  assert.deepEqual(await repository.getTarget(target.id), target);

  const delivery = await started.service.pipeline.deliverPending({ force: true });
  assert.equal(started.transport.requests.length, 2, 'the pending retry still runs after disabling');
  assert.equal((await repository.getTarget(target.id))?.state, 'sent');
  assert.ok(delivery.attempted >= 1);
  const renderedAfter = await started.service.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(renderedAfter?.etag, renderedBefore?.etag);
  assert.equal(renderedAfter?.html, renderedBefore?.html);
  assert.deepEqual(await repository.getInteraction(recorded.id), recorded);
});

test('the shipped registry receives the parsed default commandMessages and the extension sends that configured text', async (t) => {
  const api = await startFakeTelegramBotApi(t);
  const commandMessages = {
    default: {
      menuDescription: 'Shipped registry menu description',
      replies: {
        webmentionDisabled: 'Shipped registry: off now.',
        webmentionAlreadyDisabled: 'Shipped registry: already off.',
        webmentionEnabled: 'Shipped registry: on now.',
        webmentionAlreadyEnabled: 'Shipped registry: already on.',
      },
    },
  };
  const config = parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: '/tmp/unused-config-data',
      listen: '127.0.0.1:0',
      adminToken: 'management-secret',
      extensions: { telegram: { apiBaseUrl: api.origin, commandMessages } },
    }),
  );
  const registry = createExtensionRegistry(config.extensions);
  const extension = registry.get('telegram');
  assert.ok(extension !== undefined);
  const logger = { debug(): void {}, warn(): void {} };
  const ctx = { fetch: globalThis.fetch, signal: new AbortController().signal, logger };
  const identity = await extension.deriveIdentity(ctx, TOKEN);
  api.push({ message: privateMessage(BOB, '/webmention off') });
  const fetched = await extension.fetchItems(ctx, identity, TOKEN);
  const control = fetched.stream?.find((entry) => entry.kind === 'account-control');
  assert.ok(control !== undefined && control.kind === 'account-control');
  await extension.writeAccountControlConfirmation?.(
    ctx,
    identity,
    control.request,
    'newlyDisabled',
    TOKEN,
  );
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[0]?.params.get('text'), commandMessages.default.replies.webmentionDisabled);
});
