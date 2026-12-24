import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { createExtensionRegistry } from '../../src/extensions/index.ts';
import { parseConfiguration } from '../../src/config/configuration.ts';
import type { TelegramChat, TelegramUser } from '../../src/extensions/telegram.ts';
import { REQUIRED_COMMAND_MESSAGES } from '../support/fixtures/command-message-fixtures.ts';
import {
  channelPostWithLink as channelPost,
  directCommentOnPost as directComment,
  startFakeTelegramBotApi,
  startTelegramAcceptance,
  telegramChannelFixture,
  telegramPrivateMessage as privateMessage,
} from '../support/harness/telegram-acceptance.ts';
import type {
  FakeTelegramBotApi,
  TelegramChannelFixture as ChannelFixture,
} from '../support/harness/telegram-acceptance.ts';
import { adminEnvironment } from '../support/harness/harness.ts';
import { authHeaders } from '../support/harness/running-service.ts';
import type { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import {
  erroredOutcome,
  failedOutcome,
  fields,
  sentOutcome,
} from '../support/doubles/test-doubles.ts';
import type { OutcomeScript } from '../support/doubles/test-doubles.ts';

/**
 * Telegram private-chat control commands through the real Telegram extension
 * and pipeline. Pure state scenarios use the in-memory adapter; persistence,
 * restart and admin-edge coverage stay on the running-service adapter.
 */

const TOKEN = '123456:TEST-bot-token';
const BOB: TelegramUser = { id: 501, is_bot: false, first_name: 'Bob' };
const CAROL: TelegramUser = { id: 502, is_bot: false, first_name: 'Carol' };
const DAVE: TelegramUser = { id: 777, is_bot: false, first_name: 'Dave' };
const BOB_IDENTITY = 'telegram:private:501';
const CAROL_IDENTITY = 'telegram:private:502';
const DAVE_IDENTITY = 'telegram:private:777';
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
const REPLY_ENABLED = REQUIRED_COMMAND_MESSAGES.default.replies.webmentionEnabled;
const REPLY_ALREADY_ENABLED = REQUIRED_COMMAND_MESSAGES.default.replies.webmentionAlreadyEnabled;
const REPLY_STATUS_DISABLED =
  REQUIRED_COMMAND_MESSAGES.default.replies.webmentionStatusDisabled;
const REPLY_STATUS_ENABLED = REQUIRED_COMMAND_MESSAGES.default.replies.webmentionStatusEnabled;
const HELP_TEXT = REQUIRED_COMMAND_MESSAGES.default.helpText;

const CHANNEL_FIXTURES: Readonly<Record<'a' | 'b', ChannelFixture>> = {
  a: telegramChannelFixture({
    channel: CHANNEL_A,
    group: GROUP_A,
    postId: 10,
    forwardMessageId: 500,
    ownUrl: OWN_A,
  }),
  b: telegramChannelFixture({
    channel: CHANNEL_B,
    group: GROUP_B,
    postId: 20,
    forwardMessageId: 600,
    ownUrl: OWN_B,
  }),
};

interface EntryJson {
  readonly scope: string;
  readonly extensionId: string;
  readonly channelKey: string;
  readonly authorIdentity: string;
  readonly createdAt: string;
}

async function apiList(base: string, query = ''): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/admin/api/blocklist-entries${query}`, {
    headers: authHeaders(),
  });
  const payload = (await response.json()) as { items?: EntryJson[]; message?: string };
  if (response.ok) {
    const items = payload.items ?? [];
    return { status: 200, body: { count: items.length, entries: items } };
  }
  return { status: response.status, body: payload };
}

async function apiAdd(
  base: string,
  scope: string,
  authorIdentity: string,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/admin/api/blocklist-entries`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ scope, authorIdentity }),
  });
  const payload = await response.json();
  if (response.ok) return { status: 200, body: { entry: payload } };
  return { status: response.status, body: payload };
}

async function entryLabels(base: string): Promise<string[]> {
  const listed = await apiList(base);
  assert.equal(listed.status, 200);
  return (listed.body.entries as EntryJson[])
    .map((entry) => `${entry.scope} ${entry.authorIdentity}`)
    .sort();
}

async function memoryEntries(repository: InMemoryRepository) {
  const records = await repository.listBlocklistEntries();
  const entries: EntryJson[] = records.map((entry) => ({
    scope: `${entry.scope.extensionId}:${entry.scope.channelKey}`,
    extensionId: entry.scope.extensionId,
    channelKey: entry.scope.channelKey,
    authorIdentity: entry.authorIdentity,
    createdAt: entry.createdAt.toISOString(),
  }));
  return { status: 200, body: { count: entries.length, entries } };
}

async function memoryAdd(
  repository: InMemoryRepository,
  scope: string,
  authorIdentity: string,
) {
  const colon = scope.indexOf(':');
  const stored = await repository.addBlocklistEntry({
    scope: {
      extensionId: scope.slice(0, colon),
      channelKey: scope.slice(colon + 1),
    },
    authorIdentity,
  });
  return {
    status: 200,
    body: {
      entry: {
        scope,
        extensionId: stored.entry.scope.extensionId,
        channelKey: stored.entry.scope.channelKey,
        authorIdentity: stored.entry.authorIdentity,
        createdAt: stored.entry.createdAt.toISOString(),
      } satisfies EntryJson,
    },
  };
}

async function memoryLabels(repository: InMemoryRepository): Promise<string[]> {
  return (await memoryEntries(repository)).body.entries
    .map((entry) => `${entry.scope} ${entry.authorIdentity}`)
    .sort();
}

function sendMessageCalls(api: FakeTelegramBotApi) {
  return api.calls.filter((call) => call.method === 'sendMessage');
}

interface CommandMessageCase {
  readonly text: string;
  readonly id: number;
}

/**
 * The accepted ASCII spellings shared by every clickable command: bare and
 * mixed-case forms, surrounding whitespace and newlines, and lower-, upper-
 * and mixed-case bot-username suffixes.
 */
function acceptedCommandForms(
  command: string,
  mixedCase: string,
  firstId: number,
): readonly CommandMessageCase[] {
  const upper = command.toUpperCase();
  return [
    { text: `/${command}`, id: firstId },
    { text: `/${upper}`, id: firstId + 1 },
    { text: `/${mixedCase}`, id: firstId + 2 },
    { text: `  /${command}  `, id: firstId + 3 },
    { text: `\n/${command}\n`, id: firstId + 4 },
    { text: `/${command}@luigi_test_bot`, id: firstId + 5 },
    { text: `/${command}@LUIGI_TEST_BOT`, id: firstId + 6 },
    { text: `/${upper}@Luigi_Test_Bot`, id: firstId + 7 },
    { text: `/${mixedCase}@Luigi_Test_Bot`, id: firstId + 8 },
    { text: `  /${command}@Luigi_Test_Bot  `, id: firstId + 9 },
    { text: `\n/${command}@LUIGI_TEST_BOT\n`, id: firstId + 10 },
  ];
}

/**
 * The trailing-text forms `/start` ignores: any content after the command
 * token, including Telegram deep-link payloads, multiple words and newlines.
 */
function acceptedStartTrailingTextForms(firstId: number): readonly CommandMessageCase[] {
  return [
    { text: '/start abc', id: firstId },
    { text: '/start a b', id: firstId + 1 },
    { text: '/start  spaced\tpayload', id: firstId + 2 },
    { text: '/start\nnew line\npayload', id: firstId + 3 },
    { text: '  /START  multi-line\npayload  ', id: firstId + 4 },
    { text: '\t/StArT\t47\t--flag=1', id: firstId + 5 },
    { text: '/start 你好', id: firstId + 6 },
    { text: '/start https://example.com/x?y=1', id: firstId + 7 },
    { text: '/start@luigi_test_bot deep-link_payload', id: firstId + 8 },
    { text: '/START@Luigi_Test_Bot a b c', id: firstId + 9 },
    { text: '  /start@LUIGI_TEST_BOT  x-y_z  ', id: firstId + 10 },
    { text: '\n/start@Luigi_Test_Bot\npayload with spaces and /help\n', id: firstId + 11 },
  ];
}

function pushPrivateMessages(
  api: FakeTelegramBotApi,
  cases: readonly CommandMessageCase[],
  namePrefix: string,
): void {
  for (const entry of cases) {
    api.push({
      message: privateMessage(
        { id: entry.id, is_bot: false, first_name: `${namePrefix} ${entry.id}` },
        entry.text,
        { message_id: entry.id },
      ),
    });
  }
}

interface AcceptedCommandGrammarSpec {
  readonly command: string;
  readonly mixedCase: string;
  readonly firstId: number;
  readonly reply: string;
  readonly effect: 'disables' | 'enables' | 'reports-status' | 'no-blocklist-change';
  /** Adds the leading command's ignored trailing-text forms to the batch. */
  readonly acceptsIgnoredTrailingText?: boolean;
}

async function runAcceptedCommandGrammar(
  t: TestContext,
  spec: AcceptedCommandGrammarSpec,
): Promise<void> {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await running.connect(TOKEN);
  const cases = [
    ...acceptedCommandForms(spec.command, spec.mixedCase, spec.firstId),
    ...(spec.acceptsIgnoredTrailingText === true
      ? acceptedStartTrailingTextForms(spec.firstId + 100)
      : []),
  ];
  if (spec.effect === 'enables' || spec.effect === 'reports-status') {
    for (const entry of cases) {
      await started.repo.addBlocklistEntry({
        scope: { extensionId: 'telegram', channelKey: '*' },
        authorIdentity: `telegram:private:${entry.id}`,
      });
      assert.ok(
        (await memoryLabels(started.repo)).includes(`telegram:* telegram:private:${entry.id}`),
        `${entry.text}: seeds the sender's wildcard entry`,
      );
    }
  }
  pushPrivateMessages(api, cases, `${spec.command} accepted`);

  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 0, `${spec.command}: commands are never fetched items`);
  assert.equal(poll.created, 0, `${spec.command}: commands never become interactions`);
  assert.equal(poll.suppressed, 0, `${spec.command}: commands never suppress an item`);

  const sends = sendMessageCalls(api);
  assert.equal(sends.length, cases.length, `${spec.command}: every accepted form gets one reply`);
  for (const [index, entry] of cases.entries()) {
    const label = `${spec.command} ${JSON.stringify(entry.text)}`;
    const call = sends[index];
    assert.ok(call !== undefined, `${label}: reply exists`);
    assert.equal(call.params.get('chat_id'), String(entry.id), `${label}: replies to its own sender`);
    assert.equal(call.params.get('text'), spec.reply, `${label}: sends the configured plain text`);
    assert.deepEqual(
      [...call.params.keys()].sort(),
      ['chat_id', 'text'],
      `${label}: sends only chat_id and text`,
    );
  }

  if (spec.effect === 'disables') {
    const entries = await memoryEntries(started.repo);
    assert.equal(entries.status, 200);
    assert.deepEqual(
      (entries.body.entries as EntryJson[])
        .map((entry) => `${entry.scope} ${entry.authorIdentity} ${entry.createdAt}`)
        .sort(),
      cases.map((entry) => `telegram:* telegram:private:${entry.id} ${NOW}`).sort(),
      `${spec.command}: each accepted form disables its own sender`,
    );
  } else if (spec.effect === 'reports-status') {
    assert.deepEqual(
      await memoryLabels(started.repo),
      cases.map((entry) => `telegram:* telegram:private:${entry.id}`).sort(),
      `${spec.command}: reading status leaves every sender's entry unchanged`,
    );
  } else {
    assert.deepEqual(
      await memoryLabels(started.repo),
      [],
      spec.effect === 'enables'
        ? `${spec.command}: each accepted form enables its own sender`
        : `${spec.command}: help changes no blocklist state`,
    );
  }
  assert.equal(
    (await started.repo.listInteractions(account.id)).length,
    0,
    `${spec.command}: no interaction is recorded`,
  );
  assert.equal(
    api.calls.filter((call) => call.method === 'getMe').length,
    2,
    `${spec.command}: connect plus one memoized username lookup for the suffixed batch`,
  );
  if (spec.effect === 'no-blocklist-change' || spec.effect === 'reports-status') {
    const idle = await started.pipeline.recordPoll(account.id);
    assert.equal(idle.fetched, 0, `${spec.command}: an idle poll fetches nothing`);
    assert.equal(sendMessageCalls(api).length, cases.length, `${spec.command}: replies are consumed`);
  }
}

interface InvalidCommandGrammarSpec {
  readonly commandLabel: string;
  readonly texts: readonly string[];
  readonly firstId: number;
  readonly seedEntries?: readonly {
    readonly scope: string;
    readonly authorIdentity: string;
  }[];
}

async function runInvalidCommandGrammar(
  t: TestContext,
  spec: InvalidCommandGrammarSpec,
): Promise<void> {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await running.connect(TOKEN);
  const seedEntries = spec.seedEntries ?? [];
  for (const entry of seedEntries) {
    const added = await memoryAdd(started.repo, entry.scope, entry.authorIdentity);
    assert.equal(
      added.status,
      200,
      `${spec.commandLabel}: seeds ${entry.scope} ${entry.authorIdentity}`,
    );
  }
  const cases = spec.texts.map((text, index) => ({ text, id: spec.firstId + index }));
  pushPrivateMessages(api, cases, `${spec.commandLabel} invalid`);

  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 0, `${spec.commandLabel}: invalid private text is never fetched`);
  assert.equal(poll.created, 0, `${spec.commandLabel}: invalid private text creates no interaction`);
  assert.equal(
    poll.suppressed,
    0,
    `${spec.commandLabel}: invalid private text suppresses nothing`,
  );
  assert.equal(sendMessageCalls(api).length, 0, `${spec.commandLabel}: invalid text is silent`);
  assert.deepEqual(
    await memoryLabels(started.repo),
    seedEntries.map((entry) => `${entry.scope} ${entry.authorIdentity}`).sort(),
    `${spec.commandLabel}: no blocklist state changed`,
  );
  assert.equal(
    (await started.repo.listInteractions(account.id)).length,
    0,
    `${spec.commandLabel}: no interaction is recorded`,
  );
  assert.equal(
    api.calls.filter((call) => call.method === 'getMe').length,
    2,
    `${spec.commandLabel}: connect plus one memoized username lookup for the suffixed batch`,
  );
  const idle = await started.pipeline.recordPoll(account.id);
  assert.equal(idle.fetched, 0, `${spec.commandLabel}: every invalid private message was consumed`);
  assert.equal(sendMessageCalls(api).length, 0, `${spec.commandLabel}: an idle poll stays silent`);
}


test('a fresh /webmention_off adds only the sender extension-wide entry, confirms with the configured text, and refuses that author future comments in every channel', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const repository = started.repo;
  const commentInteractions = async () =>
    (await repository.listInteractions(account.id));
  const a = CHANNEL_FIXTURES.a;
  const b = CHANNEL_FIXTURES.b;

  api.push({ channel_post: a.post });
  api.push({ channel_post: b.post });
  api.push({ message: directComment(a, 501, BOB, 'Bob before opting out') });
  const before = await started.pipeline.recordPoll(account.id);
  assert.equal(before.siloPosts, 2);
  assert.equal(before.created, 1, 'the default-empty blocklist admits a new comment');
  assert.equal(before.suppressed, 0);
  assert.equal(started.transport.requests.length, 1);
  assert.equal(started.transport.requests[0]?.target, OWN_A);
  assert.equal((await commentInteractions()).length, 1);

  const commandId = api.push({ message: privateMessage(BOB, '/webmention_off') });
  const afterCommand = await started.pipeline.recordPoll(account.id);
  assert.equal(afterCommand.fetched, 0, 'a control event is not an ordinary fetched item');
  assert.equal(afterCommand.created, 0, 'a private command never becomes an interaction');
  assert.equal(afterCommand.suppressed, 0);
  assert.equal(started.transport.requests.length, 1, 'the command sends no Webmention');
  const entries = await memoryEntries(started.repo);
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
  const idle = await started.pipeline.recordPoll(account.id);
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
  const refused = await started.pipeline.recordPoll(account.id);
  assert.equal(refused.created, 1, 'only Carol is admitted');
  assert.equal(refused.suppressed, 2);
  assert.equal(started.transport.requests.length, requestsBefore + 1);
  assert.equal(started.transport.requests.at(-1)?.target, OWN_A);
  assert.equal((await commentInteractions()).length, 2);
  const examined = started.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 2);
  for (const entry of examined) {
    assert.equal(entry.authorIdentity, BOB_IDENTITY);
    assert.equal(entry.reason, 'author is blocklisted for this channel');
    assert.notEqual(entry.channelScope, 'telegram:*');
  }
  assert.equal(sendMessageCalls(api).length, 1, 'only the command produced a reply');
});

test('repeating /webmention_off and an operator-created wildcard report already disabled without rewriting creation time, while per-channel, other-author and other-extension entries stay untouched', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.push({ channel_post: CHANNEL_FIXTURES.a.post });
  api.push({ channel_post: CHANNEL_FIXTURES.b.post });
  await started.pipeline.recordPoll(account.id);

  const partial = await memoryAdd(started.repo, SCOPE_B, BOB_IDENTITY);
  assert.equal(partial.status, 200);
  const operatorWildcard = await memoryAdd(started.repo, 'telegram:*', DAVE_IDENTITY);
  assert.equal(operatorWildcard.status, 200);
  const otherExtension = await memoryAdd(started.repo, 'fake:channel:-1001111', BOB_IDENTITY);
  assert.equal(otherExtension.status, 200);
  const otherAuthor = await memoryAdd(started.repo, SCOPE_A, CAROL_IDENTITY);
  assert.equal(otherAuthor.status, 200);
  const before = await memoryEntries(started.repo);
  assert.equal(before.status, 200);
  assert.equal(before.body.count, 4);

  api.push({ message: privateMessage(BOB, '/webmention_off') });
  await started.pipeline.recordPoll(account.id);
  assert.equal(sendMessageCalls(api).at(-1)?.params.get('text'), REPLY_DISABLED);
  assert.equal(sendMessageCalls(api).at(-1)?.params.get('chat_id'), String(BOB.id));
  const afterFirst = await memoryEntries(started.repo);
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
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  api.push({ message: privateMessage(DAVE, '/webmention_off') });
  const sendsBefore = sendMessageCalls(api).length;
  await started.pipeline.recordPoll(account.id);
  const repeatedSends = sendMessageCalls(api).slice(sendsBefore);
  assert.equal(repeatedSends.length, 2);
  assert.deepEqual(
    repeatedSends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), REPLY_ALREADY_DISABLED],
      [String(DAVE.id), REPLY_ALREADY_DISABLED],
    ],
  );
  const afterRepeat = await memoryEntries(started.repo);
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
  await runAcceptedCommandGrammar(t, {
    command: 'webmention_off',
    mixedCase: 'WebMention_Off',
    firstId: 1001,
    reply: REPLY_DISABLED,
    effect: 'disables',
  });
});

test('every accepted ASCII case, whitespace and bot-username spelling enables its own sender and receives the plain configured text', async (t) => {
  await runAcceptedCommandGrammar(t, {
    command: 'webmention_on',
    mixedCase: 'WebMention_On',
    firstId: 1101,
    reply: REPLY_ENABLED,
    effect: 'enables',
  });
});

test('invalid private text for /webmention_off and /webmention_on never emits a control request or reply, changes no state and is consumed', async (t) => {
  await runInvalidCommandGrammar(t, {
    commandLabel: '/webmention_off and /webmention_on',
    firstId: 2000,
    texts: [
      // Old two-token and bare forms are no longer control commands.
      '/webmention',
      '/webmention ',
      '/webmention off',
      '/webmention on',
      '/webmention  off',
      '/WebMention Off',
      '/WEBMENTION ON',
      '/webmention@luigi_test_bot off',
      '/webmention@LUIGI_TEST_BOT ON',
      '  /webmention   off  ',
      '\n/webmention\toff\n',
      'on /webmention',
      'off /webmention',
      // Extra tokens and arguments.
      '/webmention_off now',
      '/webmention_off please',
      '/webmention_off  now\n',
      '/webmention_off extra tokens',
      '/webmention_on now',
      '/webmention_on please',
      '/webmention_on extra tokens',
      '/webmention_off@luigi_test_bot extra',
      '/webmention_on@luigi_test_bot extra',
      '/webmention_off off@luigi_test_bot',
      '/webmention_on on@luigi_test_bot',
      // Punctuation and quotes.
      '/webmention_off!',
      '/webmention_off.',
      '/webmention_off,',
      '/webmention_off?',
      '/webmention_off:',
      '/webmention_off;',
      "/webmention_off'",
      '"/webmention_off"',
      '/webmention_on!',
      '/webmention_on.',
      '/webmention_on,',
      '/webmention_on?',
      "/webmention_on'",
      // Abbreviations and near spellings.
      '/webmention_of',
      '/webmention_o',
      '/webmention_on_',
      '/webmention_off_',
      '/webmention_offs',
      '/webmention_offx',
      '/webmention_onn',
      '/webmention_onx',
      '/webmention_off_on',
      '/webmentionoff',
      '/webmention_onoff',
      '/webmention_off@luigi_test_bots',
      '/webmention_on@luigi_test_bots',
      // Hyphen spellings reach no control path.
      '/webmention-off',
      '/webmention-on',
      '/webmention-off@luigi_test_bot',
      '/webmention-on@luigi_test_bot',
      // Wrong bot suffixes and malformed suffixes.
      '/webmention_off@other_bot',
      '/webmention_off@luigi_test_bot_extra',
      '/webmention_off@',
      '/webmention_off@@luigi_test_bot',
      '/webmention_off@luigi_test_bot@luigi_test_bot',
      '/webmention_on@other_bot',
      '/webmention_on@',
      '/webmention_on@@luigi_test_bot',
      '/webmention_on@luigi_test_bot@luigi_test_bot',
      '/webmention@luigi_test_bot on',
      // Translated command verbs stay silent in every language.
      '/webmention_aus',
      '/webmention_an',
      '/webmention_关闭',
      '/webmention_开启',
      '/webmention_关',
      '/webmention_開',
      '/webmention_off 关闭',
      '/webmention_on 开启',
      '/webmention_off aus',
      '/webmention_on an',
      '/webmention_off apagar',
      '/webmention_on encender',
      '/mention off',
      '/webmentionx off',
      // Unrelated text and missing command slashes.
      'webmention_off',
      'webmention_on',
      'off',
      'on',
      'hello',
      '',
      '   ',
      '\n\t\n',
    ],
  });
});

test('bots, edits, forwards, group and channel command lookalikes and non-message updates for /webmention_off and /webmention_on never emit a control request or reply', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.push({ channel_post: CHANNEL_FIXTURES.a.post });
  api.push({ channel_post: CHANNEL_FIXTURES.b.post });
  await started.pipeline.recordPoll(account.id);

  // A bot sender is never eligible even with the exact private command text.
  api.push({
    message: privateMessage(
      { id: 2900, is_bot: true, first_name: 'Other bot', username: 'other_bot' },
      '/webmention_off',
    ),
  });
  api.push({
    message: privateMessage(
      { id: 2905, is_bot: true, first_name: 'Other bot', username: 'other_bot' },
      '/webmention_on',
    ),
  });
  // A private message edited into a command stays silent.
  api.push({
    edited_message: privateMessage(
      { id: 2901, is_bot: false, first_name: 'Edited' },
      '/webmention_off',
    ),
  });
  // Forwarded copies are ignored, both the current and legacy Bot API shapes.
  api.push({
    message: privateMessage(
      { id: 2902, is_bot: false, first_name: 'Forwarder' },
      '/webmention_off',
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
      '/webmention_off',
      { forward_from: BOB },
    ),
  });
  // A group message that looks like a command remains an ordinary direct comment.
  api.push({ message: directComment(CHANNEL_FIXTURES.a, 701, BOB, '/webmention_off') });
  // A channel post that looks like a command remains an ordinary silo post.
  api.push({
    channel_post: {
      message_id: 21,
      date: 1_000,
      chat: CHANNEL_B,
      sender_chat: CHANNEL_B,
      text: '/webmention_off',
    },
  });
  // Other update kinds never produce a control request.
  api.push({ callback_query: { id: 'callback-1', from: BOB, data: '/webmention_off' } });
  api.push({ my_chat_member: { chat: { id: BOB.id, type: 'private' }, from: BOB } });
  // A synthetic message without a real from user is not eligible either.
  api.push({
    message: {
      message_id: 702,
      date: 1_003,
      chat: { id: 2904, type: 'private' },
      text: '/webmention_off',
    },
  });

  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1, 'the group command lookalike is recorded as the ordinary comment it is');
  assert.equal(poll.siloPosts, 1, 'the channel command lookalike is an ordinary silo post');
  assert.equal(sendMessageCalls(api).length, 0, 'invalid private text is silent');
  const entries = await memoryEntries(started.repo);
  assert.equal(entries.status, 200);
  assert.deepEqual(entries.body, { count: 0, entries: [] });
  const interactionBodies = (await started.repo.listInteractions(account.id))

    .map((interaction) => interaction.body)
    .filter((body) => body === '/webmention_off');
  assert.equal(interactionBodies.length, 1, 'only the group lookalike was recorded as a comment');
  assert.equal(started.transport.requests.length, 1);
  assert.equal(started.transport.requests[0]?.target, OWN_A);
  assert.equal(
    api.calls.filter((call) => call.method === 'getMe').length,
    1,
    'bare lookalike commands carry no username suffix, so only connect reads the bot identity',
  );
  const idle = await started.pipeline.recordPoll(account.id);
  assert.equal(idle.fetched, 0, 'every lookalike was consumed');
  assert.equal(sendMessageCalls(api).length, 0);
});

test('the bot username is fetched lazily only for a command token carrying a non-empty @ suffix', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const getMeCalls = () => api.calls.filter((call) => call.method === 'getMe').length;
  assert.equal(getMeCalls(), 1, 'connect reads the bot identity once');

  api.push({ message: privateMessage(BOB, '/webmention_off') });
  api.push({ message: privateMessage(CAROL, '/WEBMENTION_ON') });
  api.push({ message: privateMessage(DAVE, '/webmention_off extra') });
  const plainInvalid = [
    '/webmention-off',
    '/webmention off',
    '/webmention',
    '/webmention_off@',
    '/webmention_off@luigi_test_bot extra',
    '/webmention_off!',
  ];
  for (const [index, text] of plainInvalid.entries()) {
    api.push({
      message: privateMessage(
        { id: 3201 + index, is_bot: false, first_name: `Plain ${index}` },
        text,
        { message_id: 3201 + index },
      ),
    });
  }
  await started.pipeline.recordPoll(account.id);
  assert.equal(
    getMeCalls(),
    1,
    'bare commands and text without a usable @ suffix fetch no username',
  );

  const sendsBefore = sendMessageCalls(api).length;
  api.push({ message: privateMessage(BOB, '/webmention_on@luigi_test_bot') });
  api.push({ message: privateMessage(CAROL, '/webmention_off@OTHER_BOT') });
  await started.pipeline.recordPoll(account.id);
  assert.equal(getMeCalls(), 2, 'the suffixed batch fetches the username once');
  assert.equal(
    sendMessageCalls(api).length,
    sendsBefore + 1,
    'only the suffix matching this bot controls state',
  );
});

test('a bot without a username accepts only the bare command and rejects the suffixed form silently', async (t) => {
  const running = await startTelegramAcceptance(t, {
    bot: { id: 900, is_bot: true, first_name: 'Nameless' },
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.push({
    message: privateMessage({ id: 3001, is_bot: false, first_name: 'Bare' }, '/webmention_off'),
  });
  api.push({
    message: privateMessage(
      { id: 3002, is_bot: false, first_name: 'Suffixed' },
      '/webmention_off@luigi_test_bot',
    ),
  });
  api.push({
    message: privateMessage(
      { id: 3002, is_bot: false, first_name: 'Suffixed' },
      '/webmention_on@luigi_test_bot',
    ),
  });
  api.push({
    message: privateMessage({ id: 3003, is_bot: false, first_name: 'Bare on' }, '/webmention_on'),
  });
  await started.pipeline.recordPoll(account.id);
  const entries = await memoryEntries(started.repo);
  assert.equal(entries.status, 200);
  assert.deepEqual(
    (entries.body.entries as EntryJson[]).map(
      (entry) => `${entry.scope} ${entry.authorIdentity}`,
    ),
    ['telegram:* telegram:private:3001'],
  );
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 2);
  assert.equal(sends[0]?.params.get('chat_id'), '3001');
  assert.equal(sends[0]?.params.get('text'), REPLY_DISABLED);
  assert.equal(sends[1]?.params.get('chat_id'), '3003');
  assert.equal(sends[1]?.params.get('text'), REPLY_ALREADY_ENABLED);
});

test('within one Telegram batch a comment before /webmention_off is admitted under the old state and a later comment is refused', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.pipeline.recordPoll(account.id);

  api.push({ message: directComment(a, 801, BOB, 'Bob before the command in the batch') });
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  api.push({ message: directComment(a, 802, BOB, 'Bob after the command in the batch') });
  api.push({ message: directComment(a, 803, CAROL, 'Carol after the command in the batch') });
  const requestsBefore = started.transport.requests.length;
  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 3);
  assert.equal(poll.created, 2, 'the earlier comment and Carol are admitted');
  assert.equal(poll.suppressed, 1, 'only the comment after the command is refused');
  assert.equal(started.transport.requests.length, requestsBefore + 2);
  const recorded = (await started.repo.listInteractions(account.id))

    .map((interaction) => interaction.body);
  assert.ok(recorded.includes('Bob before the command in the batch'));
  assert.ok(recorded.includes('Carol after the command in the batch'));
  assert.equal(recorded.includes('Bob after the command in the batch'), false);
  const examined = started.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.body, 'Bob after the command in the batch');
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('text'), REPLY_DISABLED);
  const entries = await memoryEntries(started.repo);
  assert.deepEqual(
    (entries.body.entries as EntryJson[]).map(
      (entry) => `${entry.scope} ${entry.authorIdentity}`,
    ),
    ['telegram:* telegram:private:501'],
  );
});

test('within one batch /webmention_off before a comment refuses that comment, and later elements still progress', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.pipeline.recordPoll(account.id);

  api.push({ message: privateMessage(DAVE, '/webmention_off') });
  api.push({ message: directComment(a, 811, DAVE, 'Dave after his command in the batch') });
  api.push({ message: directComment(a, 812, CAROL, 'Carol later in the batch') });
  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 2);
  assert.equal(poll.created, 1, 'Carol later in the batch is still admitted');
  assert.equal(poll.suppressed, 1);
  assert.equal(started.transport.requests.length, 1);
  assert.equal(started.transport.requests[0]?.target, OWN_A);
  const recorded = (await started.repo.listInteractions(account.id))

    .map((interaction) => interaction.body);
  assert.deepEqual(recorded, ['Carol later in the batch']);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), String(DAVE.id));
  assert.equal(sends[0]?.params.get('text'), REPLY_DISABLED);
});

test('within one batch a comment refused before /webmention_on becomes admitted at its later edited update position', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.pipeline.recordPoll(account.id);
  assert.equal((await memoryAdd(started.repo, SCOPE_A, BOB_IDENTITY)).status, 200);

  const original = directComment(a, 831, BOB, 'Bob is refused at this earlier update');
  api.push({ message: original });
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  api.push({
    edited_message: { ...original, text: 'Bob edits the comment after enabling in the same batch' },
  });
  const requestsBefore = started.transport.requests.length;
  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 2, 'the comment is evaluated once at each of its update positions');
  assert.equal(poll.created, 1, 'the later edit is admitted after /webmention_on removed every row');
  assert.equal(poll.suppressed, 1, 'only the occurrence before the command is refused');
  assert.equal(started.transport.requests.length, requestsBefore + 1);
  assert.equal(started.transport.requests.at(-1)?.target, OWN_A);
  const interactions = (await started.repo.listInteractions(account.id));
  assert.deepEqual(
    interactions.map((interaction) => interaction.body),
    ['Bob edits the comment after enabling in the same batch'],
  );
  assert.deepEqual(await memoryLabels(started.repo), []);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[0]?.params.get('text'), REPLY_ENABLED);
});

test('within one batch a comment admitted before /webmention_off keeps its existing interaction lifecycle when edited later in the batch', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  const original = directComment(a, 841, BOB, 'Bob is admitted at this earlier update');
  api.push({ message: original });
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  api.push({
    edited_message: { ...original, text: 'Bob edits the comment after turning Webmentions off' },
  });
  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 2, 'the comment is evaluated once at each of its update positions');
  assert.equal(poll.created, 1, 'the earlier observation is admitted under the old state');
  assert.equal(poll.updated, 1, 'the later edit updates the existing interaction');
  assert.equal(poll.suppressed, 0, 'the later edit is never retroactively refused by the command');
  assert.equal(started.transport.requests.length, 1);
  assert.equal(started.transport.requests[0]?.target, OWN_A);
  const interactions = (await started.service.repository.listInteractions(account.id));
  assert.deepEqual(
    interactions.map((interaction) => interaction.body),
    ['Bob edits the comment after turning Webmentions off'],
  );
  assert.ok(await started.service.repository.findSourcePageByInteraction(interactions[0]!.id));
  assert.deepEqual(await entryLabels(started.base), [`telegram:* ${BOB_IDENTITY}`]);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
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
    const running = await startTelegramAcceptance(t, {
      mode: 'service',
      prefix: 'luigi-telegram-commands-',
    });
    const api = running.api;
    const started = await running.start();
    const account = await started.service.pipeline.connectAccount({
      extensionId: 'telegram',
      credential: TOKEN,
    });
    const a = CHANNEL_FIXTURES.a;
    api.push({ channel_post: a.post });
    await started.service.pipeline.recordPoll(account.id);

    api.failNext('sendMessage', confirmationFailure.failure);
    api.push({ message: privateMessage(BOB, '/webmention_off') });
    api.push({ message: directComment(a, 821, BOB, 'Bob after the failed confirmation') });
    // Invalid private text with a distinctive marker must never be logged.
    api.push({
      message: privateMessage(DAVE, 'PRIVATE-SECRET-PHRASE /webmention_off'),
    });
    api.push({ message: privateMessage(CAROL, '/webmention_off') });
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
    assert.equal(logText.includes('/webmention_off'), false, 'raw private text never appears in logs');
    assert.equal(logText.includes('PRIVATE-SECRET-PHRASE'), false);
    assert.equal(logText.includes(REPLY_DISABLED), false);
    assert.equal(logText.includes(REPLY_ALREADY_DISABLED), false);

    // The failed update was consumed: an idle poll repeats nothing.
    assert.equal((await started.service.pipeline.recordPoll(account.id)).fetched, 0);
    assert.equal(sendMessageCalls(api).length, 2);

    // Repeating the command reports the now-current state and tries a fresh reply.
    api.push({ message: privateMessage(BOB, '/webmention_off') });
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

for (const confirmationFailure of CONFIRMATION_FAILURES) {
  test(`a sendMessage ${confirmationFailure.name} after /webmention_on commit keeps the removal, consumes the update, logs a sanitized warning and lets later elements and a repeat succeed`, async (t) => {
    const running = await startTelegramAcceptance(t, {
      mode: 'service',
      prefix: 'luigi-telegram-commands-',
    });
    const api = running.api;
    const started = await running.start();
    const account = await started.service.pipeline.connectAccount({
      extensionId: 'telegram',
      credential: TOKEN,
    });
    const a = CHANNEL_FIXTURES.a;
    api.push({ channel_post: a.post });
    await started.service.pipeline.recordPoll(account.id);
    api.push({ message: privateMessage(BOB, '/webmention_off') });
    await started.service.pipeline.recordPoll(account.id);
    assert.deepEqual(await entryLabels(started.base), [`telegram:* ${BOB_IDENTITY}`]);
    assert.equal(sendMessageCalls(api).length, 1);
    assert.equal(sendMessageCalls(api)[0]?.params.get('text'), REPLY_DISABLED);

    api.failNext('sendMessage', confirmationFailure.failure);
    api.push({ message: privateMessage(BOB, '/webmention_on') });
    api.push({ message: directComment(a, 921, BOB, 'Bob after the failed enable confirmation') });
    // Invalid private text with a distinctive marker must never be logged.
    api.push({
      message: privateMessage(DAVE, 'PRIVATE-SECRET-PHRASE /webmention_on'),
    });
    api.push({ message: privateMessage(CAROL, '/webmention_on') });
    const poll = await started.service.pipeline.recordPoll(account.id);
    assert.equal(poll.created, 1, 'Bob is enabled even though his confirmation failed');
    assert.equal(poll.suppressed, 0);
    assert.equal(started.transport.requests.length, 1);
    assert.equal(started.transport.requests[0]?.target, OWN_A);

    assert.deepEqual(await entryLabels(started.base), [], 'the removal stays committed');
    const sends = sendMessageCalls(api);
    assert.equal(sends.length, 3, 'Bob attempted, Carol succeeded');
    assert.equal(sends[1]?.params.get('chat_id'), String(BOB.id));
    assert.equal(sends[1]?.params.get('text'), REPLY_ENABLED);
    assert.equal(sends[2]?.params.get('chat_id'), String(CAROL.id));
    assert.equal(sends[2]?.params.get('text'), REPLY_ALREADY_ENABLED);
    for (const call of sends) {
      assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
    }

    const warnings = started.logger.entries.filter(
      (entry) => entry.message === 'Telegram command confirmation failed',
    );
    assert.equal(warnings.length, 1);
    const warningFields = fields(warnings[0]!);
    assert.equal(warningFields['authorIdentity'], BOB_IDENTITY);
    assert.equal(warningFields['outcome'], 'newlyEnabled');
    assert.equal(typeof warningFields['error'], 'string');
    assert.equal(String(warningFields['error']).includes(TOKEN), false);
    assert.equal(String(warningFields['error']).includes(encodeURIComponent(TOKEN)), false);

    const logText = JSON.stringify(started.logger.entries);
    assert.equal(logText.includes(TOKEN), false);
    assert.equal(logText.includes(encodeURIComponent(TOKEN)), false);
    assert.equal(logText.includes('/webmention_on'), false);
    assert.equal(logText.includes('/webmention_off'), false);
    assert.equal(logText.includes('PRIVATE-SECRET-PHRASE'), false);
    assert.equal(logText.includes(REPLY_ENABLED), false);
    assert.equal(logText.includes(REPLY_ALREADY_ENABLED), false);

    // The failed update was consumed: an idle poll repeats nothing.
    assert.equal((await started.service.pipeline.recordPoll(account.id)).fetched, 0);
    assert.equal(sendMessageCalls(api).length, 3);

    // Repeating the command reports the now-current state and tries a fresh reply.
    api.push({ message: privateMessage(BOB, '/webmention_on') });
    await started.service.pipeline.recordPoll(account.id);
    const repeated = sendMessageCalls(api);
    assert.equal(repeated.length, 4);
    assert.equal(repeated[3]?.params.get('chat_id'), String(BOB.id));
    assert.equal(repeated[3]?.params.get('text'), REPLY_ALREADY_ENABLED);
    assert.deepEqual(await entryLabels(started.base), []);
  });
}

test('a blocklist transition write failure sends no confirmation, leaves the cursor unadvanced and retries the whole batch on the next poll', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  const originalAdd = repository.addBlocklistEntry.bind(repository);
  let failOnce = true;
  const patched = repository as unknown as {
    addBlocklistEntry: typeof repository.addBlocklistEntry;
  };
  patched.addBlocklistEntry = async (key) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated blocklist write failure');
    }
    return originalAdd(key);
  };

  const cursorBefore = (await repository.getSiloAccount(account.id))?.cursor;
  api.push({ message: privateMessage(BOB, '/webmention_off') });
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
    (await repository.listInteractions(account.id)).length,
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
    ['telegram:* telegram:private:501'],
  );
});

test('an enable transition failure sends no confirmation, keeps every entry and the cursor unchanged, and retries the whole batch on the next poll', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);
  for (const scope of ['telegram:*', SCOPE_A, SCOPE_B]) {
    assert.equal((await apiAdd(started.base, scope, BOB_IDENTITY)).status, 200);
  }

  const originalRemove = repository.removeAllBlocklistEntriesForExtensionAuthor.bind(repository);
  let failOnce = true;
  const patched = repository as unknown as {
    removeAllBlocklistEntriesForExtensionAuthor: typeof repository.removeAllBlocklistEntriesForExtensionAuthor;
  };
  patched.removeAllBlocklistEntriesForExtensionAuthor = async (extensionId, authorIdentity) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated blocklist removal failure');
    }
    return originalRemove(extensionId, authorIdentity);
  };

  const entriesBefore = await entryLabels(started.base);
  const cursorBefore = (await repository.getSiloAccount(account.id))?.cursor;
  const requestsBefore = started.transport.requests.length;
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  api.push({ message: directComment(a, 931, BOB, 'Bob after the failed enable transition') });
  api.push({ message: directComment(a, 932, CAROL, 'Carol after the failed enable transition') });
  await assert.rejects(
    () => started.service.pipeline.recordPoll(account.id),
    /simulated blocklist removal failure/,
  );
  assert.equal(sendMessageCalls(api).length, 0, 'no success confirmation for a failed transition');
  assert.deepEqual(await entryLabels(started.base), entriesBefore);
  assert.equal((await repository.getSiloAccount(account.id))?.cursor, cursorBefore);
  assert.equal(
    (await repository.listInteractions(account.id)).length,
    0,
    'no later item in the batch was processed while the transition failed',
  );
  assert.equal(started.transport.requests.length, requestsBefore);

  const retried = await started.service.pipeline.recordPoll(account.id);
  assert.equal(retried.created, 2, 'both comments after the retried enable are admitted');
  assert.equal(retried.suppressed, 0, 'the enable committed before the later items');
  assert.equal(started.transport.requests.length, requestsBefore + 2);
  assert.deepEqual(
    started.transport.requests.slice(requestsBefore).map((request) => request.target),
    [OWN_A, OWN_A],
  );
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[0]?.params.get('text'), REPLY_ENABLED);
  assert.notEqual((await repository.getSiloAccount(account.id))?.cursor, cursorBefore);
  assert.deepEqual(await entryLabels(started.base), [], 'the retried transition removed every Bob row');
});

test('a replay after a committed command and a failed cursor save reports already disabled and sends a fresh confirmation', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  api.push({ message: privateMessage(BOB, '/webmention_off') });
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
    (await repository.listInteractions(account.id)).length,
    0,
  );
});

test('configured confirmation text with newlines, markup-like punctuation and surrounding spaces is sent verbatim as plain text', async (t) => {
  const commandMessages = {
    default: {
      menuDescriptions: {
        webmentionOff: '  Turn off: /webmention_off\n*not markup*  ',
        webmentionOn: '  Turn on: /webmention_on\n*not markup*  ',
        webmentionStatus: '  Check status: /webmention_status\n*not markup*  ',
        help: '  Show help: /help\n*not markup*  ',
      },
      helpText: '  Help line one.\nHelp line two with *stars*.\n  ',
      replies: {
        webmentionDisabled: '  *Off* <b>plain</b>\nline two\n  ',
        webmentionAlreadyDisabled: '\nAlready off: {name} $1 _under_\n',
        webmentionEnabled: 'On: **not bold**',
        webmentionAlreadyEnabled: 'Already on: <i>plain</i>',
        webmentionStatusDisabled: '  Status off: <b>plain</b>\nsecond line  ',
        webmentionStatusEnabled: 'Status on: *plain*',
      },
    },
  };
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
    commandMessages,
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  await started.pipeline.recordPoll(account.id);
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
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await first.service.pipeline.recordPoll(account.id);
  api.push({ message: privateMessage(BOB, '/webmention_off') });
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
  assert.equal(poll.siloPosts, 1);
  assert.equal(poll.created, 1, 'only Carol is admitted in the newly tracked channel');
  assert.equal(poll.suppressed, 1);
  assert.equal(second.transport.requests.length, 1);
  assert.equal(second.transport.requests[0]?.target, ownC);
  const entriesAfterPoll = await apiList(second.base);
  assert.deepEqual(entriesAfterPoll.body, entriesBefore.body);
});

test('disabling leaves a recorded interaction, its page, ETag and target intact while manual resend and edit redelivery continue and later comments stay refused', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
    script: (_request: Parameters<OutcomeScript>[0], attempt: number) =>
      attempt === 1 ? failedOutcome(404) : sentOutcome(),
  });
  const api = running.api;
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

  const recorded = (await repository.listInteractions(account.id))[0];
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

  api.push({ message: privateMessage(BOB, '/webmention_off') });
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
  assert.equal((await repository.listInteractions(account.id)).length, 1);
  assert.equal(
    (await repository.listInteractions(account.id)).some(
      (interaction) => interaction.body === 'Bob new comment after opting out',
    ),
    false,
  );
});

test('structured logs identify the author, outcome, scope and entry while excluding raw private text, configured reply text and the bot token', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.pipeline.recordPoll(account.id);
  api.push({ message: privateMessage(DAVE, 'PRIVATE-SECRET-PHRASE /webmention_off') });
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  await started.pipeline.recordPoll(account.id);

  const logText = JSON.stringify(started.logger.entries);
  assert.equal(logText.includes('/webmention_off'), false);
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
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
    script: (_request: Parameters<OutcomeScript>[0], attempt: number) =>
      attempt === 1 ? erroredOutcome('server-error') : sentOutcome(),
  });
  const api = running.api;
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
  const recorded = (await repository.listInteractions(account.id))[0];
  assert.ok(recorded !== undefined);
  const page = await repository.findSourcePageByInteraction(recorded.id);
  assert.ok(page !== undefined);
  const [target] = await repository.listTargets(page.id);
  assert.ok(target !== undefined);
  assert.equal(target.state, 'error');
  const renderedBefore = await started.service.pipeline.renderSourcePage(page.opaqueId);

  api.push({ message: privateMessage(BOB, '/webmention_off') });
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
      menuDescriptions: {
        webmentionOff: 'Shipped registry off description',
        webmentionOn: 'Shipped registry on description',
        webmentionStatus: 'Shipped registry status description',
        help: 'Shipped registry help description',
      },
      helpText: 'Shipped registry help text.\nSecond line.',
      replies: {
        webmentionDisabled: 'Shipped registry: off now.',
        webmentionAlreadyDisabled: 'Shipped registry: already off.',
        webmentionEnabled: 'Shipped registry: on now.',
        webmentionAlreadyEnabled: 'Shipped registry: already on.',
        webmentionStatusDisabled: 'Shipped registry: status off.',
        webmentionStatusEnabled: 'Shipped registry: status on.',
      },
    },
  };
  const config = parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: '/tmp/unused-config-data',
      listen: '127.0.0.1:0',
      extensions: { telegram: { apiBaseUrl: api.origin, commandMessages } },
    }),
    { env: adminEnvironment() },
  );
  const registry = createExtensionRegistry(config.extensions);
  const extension = registry.get('telegram');
  assert.ok(extension !== undefined);
  const logger = { debug(): void {}, warn(): void {} };
  const ctx = { fetch: globalThis.fetch, signal: new AbortController().signal, logger };
  const identity = await extension.deriveIdentity(ctx, TOKEN);
  api.push({ message: privateMessage(BOB, '/webmention_off') });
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

test('newly enabled and already enabled confirmation text with newlines, markup-like punctuation and surrounding spaces is sent verbatim as plain text', async (t) => {
  const commandMessages = {
    default: {
      menuDescriptions: {
        webmentionOff: 'Menu off description',
        webmentionOn: 'Menu on description',
        webmentionStatus: 'Status menu description',
        help: 'Help menu description',
      },
      helpText: 'Help text for the verbatim test.',
      replies: {
        webmentionDisabled: 'Off text',
        webmentionAlreadyDisabled: 'Already off text',
        webmentionEnabled: '  **On** <b>plain</b>\nline two {name} $1 _under_\n  ',
        webmentionAlreadyEnabled: '\nAlready on: <i>plain</i> *stars*\n',
        webmentionStatusDisabled: 'Status off text',
        webmentionStatusEnabled: 'Status on text',
      },
    },
  };
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
    commandMessages,
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  assert.equal((await memoryAdd(started.repo, 'telegram:*', BOB_IDENTITY)).status, 200);
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  await started.pipeline.recordPoll(account.id);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 2);
  assert.deepEqual(
    sends.map((call) => call.params.get('text')),
    [
      commandMessages.default.replies.webmentionEnabled,
      commandMessages.default.replies.webmentionAlreadyEnabled,
    ],
  );
  for (const call of sends) {
    assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
    assert.equal(call.params.get('chat_id'), String(BOB.id));
    assert.equal(call.params.has('parse_mode'), false);
    assert.equal(call.params.has('reply_to_message_id'), false);
    assert.equal(call.params.has('reply_markup'), false);
  }
  assert.deepEqual(await memoryLabels(started.repo), []);
});

test('re-enabling admits only newly observed comments while recorded interactions keep their pages, ETags, targets, error-state retry, manual resend and edit redelivery', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
    script: (request: Parameters<OutcomeScript>[0]) => {
      if (request.target === OWN_A) {
        ownAAttempts += 1;
        return ownAAttempts === 1 ? failedOutcome(404) : sentOutcome();
      }
      if (request.target === OWN_B) {
        ownBAttempts += 1;
        return ownBAttempts === 1 ? erroredOutcome('server-error') : sentOutcome();
      }
      return failedOutcome(404);
    },
  });
  const api = running.api;
  let ownAAttempts = 0;
  let ownBAttempts = 0;
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  const b = CHANNEL_FIXTURES.b;
  api.push({ channel_post: a.post });
  api.push({ channel_post: b.post });
  await started.service.pipeline.recordPoll(account.id);

  const commentA = directComment(a, 941, BOB, 'Bob first interaction in A');
  const commentB = directComment(b, 951, BOB, 'Bob first interaction in B');
  api.push({ message: commentA });
  api.push({ message: commentB });
  const recordedPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(recordedPoll.created, 2);
  assert.equal(started.transport.requests.length, 2);
  const comments = async () =>
    (await repository.listInteractions(account.id));
  const interactionA = (await comments()).find((entry) => entry.body === commentA.text);
  const interactionB = (await comments()).find((entry) => entry.body === commentB.text);
  assert.ok(interactionA !== undefined && interactionB !== undefined);
  const pageA = await repository.findSourcePageByInteraction(interactionA.id);
  const pageB = await repository.findSourcePageByInteraction(interactionB.id);
  assert.ok(pageA !== undefined && pageB !== undefined);
  const [targetA] = await repository.listTargets(pageA.id);
  const [targetB] = await repository.listTargets(pageB.id);
  assert.ok(targetA !== undefined && targetB !== undefined);
  assert.equal(targetA.state, 'failed');
  assert.equal(targetB.state, 'error');
  const renderedA = await started.service.pipeline.renderSourcePage(pageA.opaqueId);
  const renderedB = await started.service.pipeline.renderSourcePage(pageB.opaqueId);
  assert.ok(renderedA?.etag !== undefined && renderedB?.etag !== undefined);
  const beforeDisable = {
    interactions: await Promise.all([repository.getInteraction(interactionA.id), repository.getInteraction(interactionB.id)]),
    pages: await Promise.all([repository.getSourcePage(pageA.id), repository.getSourcePage(pageB.id)]),
    targets: await Promise.all([
      repository.getTarget(targetA.id),
      repository.getTarget(targetB.id),
    ]),
  };

  api.push({ message: privateMessage(BOB, '/webmention_off') });
  await started.service.pipeline.recordPoll(account.id);
  assert.deepEqual(await entryLabels(started.base), [`telegram:* ${BOB_IDENTITY}`]);
  // A comment observed while disabled is refused and creates nothing.
  const refusedComment = directComment(a, 942, BOB, 'Bob refused while off');
  api.push({ message: refusedComment });
  const refusedPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(refusedPoll.created, 0);
  assert.equal(refusedPoll.suppressed, 1);
  assert.equal(started.transport.requests.length, 2, 'disabling and refusing sent no Webmention');
  assert.equal(
    (await comments()).some((entry) => entry.body === refusedComment.text),
    false,
  );
  assert.deepEqual(started.service.pipeline.examinedWithoutWebmention().map((entry) => entry.body), [
    refusedComment.text,
  ]);

  api.push({ message: privateMessage(BOB, '/webmention_on') });
  const enabledPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(enabledPoll.created, 0);
  assert.equal(enabledPoll.suppressed, 0);
  assert.deepEqual(await entryLabels(started.base), []);
  assert.equal(sendMessageCalls(api).at(-1)?.params.get('text'), REPLY_ENABLED);
  assert.equal(started.transport.requests.length, 2, 're-enabling triggers no resend by itself');
  assert.equal(
    (await comments()).some((entry) => entry.body === refusedComment.text),
    false,
    'the refused comment is not backfilled on re-enable',
  );
  assert.deepEqual(
    await Promise.all([repository.getInteraction(interactionA.id), repository.getInteraction(interactionB.id)]),
    beforeDisable.interactions,
  );
  assert.deepEqual(
    await Promise.all([repository.getSourcePage(pageA.id), repository.getSourcePage(pageB.id)]),
    beforeDisable.pages,
  );
  assert.deepEqual(
    await Promise.all([repository.getTarget(targetA.id), repository.getTarget(targetB.id)]),
    beforeDisable.targets,
  );
  assert.equal(
    (await started.service.pipeline.renderSourcePage(pageA.opaqueId))?.etag,
    renderedA.etag,
  );
  assert.equal(
    (await started.service.pipeline.renderSourcePage(pageB.opaqueId))?.etag,
    renderedB.etag,
  );
  assert.equal((await started.service.pipeline.recordPoll(account.id)).fetched, 0);
  assert.equal(started.transport.requests.length, 2, 'consumed updates are not replayed');

  // A previously failed target can still be manually resent after re-enabling.
  const resent = await started.service.pipeline.resendTarget(targetA.id);
  assert.equal(resent?.state, 'sent');
  assert.equal(started.transport.requests.length, 3);
  assert.equal(
    (await started.service.pipeline.renderSourcePage(pageA.opaqueId))?.etag,
    renderedA.etag,
  );

  // A previously errored target still retries through the ordinary due path.
  const delivery = await started.service.pipeline.deliverPending({ force: true });
  assert.equal(started.transport.requests.length, 4);
  assert.equal((await repository.getTarget(targetB.id))?.state, 'sent');
  assert.ok(delivery.attempted >= 1);
  assert.equal(
    (await started.service.pipeline.renderSourcePage(pageB.opaqueId))?.etag,
    renderedB.etag,
  );

  // Edit-triggered redelivery of the recorded interaction keeps working.
  api.push({
    edited_message: { ...commentA, text: 'Bob edited after re-enabling' },
  });
  const editPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(editPoll.updated, 1);
  assert.equal(editPoll.suppressed, 0);
  assert.equal(started.transport.requests.length, 5);
  const edited = await repository.getInteraction(interactionA.id);
  assert.equal(edited?.body, 'Bob edited after re-enabling');
  assert.equal(
    (await repository.findSourcePageByInteraction(interactionA.id))?.opaqueId,
    pageA.opaqueId,
  );

  // Only a newly observed comment after enable is admitted; nothing else is backfilled.
  api.push({ message: directComment(a, 943, BOB, 'Bob newly observed after re-enable') });
  const afterEnablePoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(afterEnablePoll.created, 1);
  assert.equal(afterEnablePoll.suppressed, 0);
  assert.equal(started.transport.requests.length, 6);
  assert.equal(started.transport.requests.at(-1)?.target, OWN_A);
  assert.deepEqual(
    (await comments()).map((entry) => entry.body).sort(),
    [
      'Bob edited after re-enabling',
      'Bob first interaction in B',
      'Bob newly observed after re-enable',
    ].sort(),
  );
  const idle = await started.service.pipeline.recordPoll(account.id);
  assert.equal(idle.fetched, 0);
  assert.equal(started.transport.requests.length, 6);
});

test('an enabled state persists across service restart and token replacement, so a newly observed comment is admitted and the previously refused one stays absent', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await first.service.pipeline.recordPoll(account.id);

  api.push({ message: privateMessage(BOB, '/webmention_off') });
  await first.service.pipeline.recordPoll(account.id);
  api.push({ message: directComment(a, 961, BOB, 'Bob refused before restart') });
  const refused = await first.service.pipeline.recordPoll(account.id);
  assert.equal(refused.suppressed, 1);
  // Keep other authors' entries in place to show persistence is row-level.
  assert.equal((await apiAdd(first.base, 'telegram:*', DAVE_IDENTITY)).status, 200);
  assert.equal((await apiAdd(first.base, SCOPE_A, CAROL_IDENTITY)).status, 200);
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  await first.service.pipeline.recordPoll(account.id);
  const entriesAfterEnable = await entryLabels(first.base);
  assert.deepEqual(entriesAfterEnable, [
    `telegram:* ${DAVE_IDENTITY}`,
    `${SCOPE_A} ${CAROL_IDENTITY}`,
  ].sort());
  assert.equal(sendMessageCalls(api).at(-1)?.params.get('text'), REPLY_ENABLED);
  await first.service.stop();

  const second = await running.start();
  assert.deepEqual(await entryLabels(second.base), entriesAfterEnable);
  const reconnected = await second.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: '654321:ROTATED-bot-token',
  });
  assert.equal(reconnected.id, account.id);
  assert.deepEqual(await entryLabels(second.base), entriesAfterEnable);

  const sendsBefore = sendMessageCalls(api).length;
  api.push({ message: directComment(a, 962, BOB, 'Bob newly observed after restart') });
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  const poll = await second.service.pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1, 'only the new comment after the durable enable is admitted');
  assert.equal(poll.suppressed, 0);
  assert.equal(second.transport.requests.length, 1);
  assert.equal(second.transport.requests[0]?.target, OWN_A);
  const bodies = (await second.service.repository.listInteractions(account.id))

    .map((interaction) => interaction.body);
  assert.deepEqual(bodies, ['Bob newly observed after restart']);
  const sends = sendMessageCalls(api).slice(sendsBefore);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('text'), REPLY_ALREADY_ENABLED);
  assert.equal(sends[0]?.token, '654321:ROTATED-bot-token');
  assert.deepEqual(await entryLabels(second.base), entriesAfterEnable);
});

test('the same Telegram author extension-wide entry covers two connected bot accounts, and either bot can remove it for both', async (t) => {
  const FIRST_TOKEN = '111111:FIRST-bot-token';
  const SECOND_TOKEN = '222222:SECOND-bot-token';
  const running = await startTelegramAcceptance(t, {
    botsByToken: {
      [FIRST_TOKEN]: { id: 900, is_bot: true, first_name: 'First', username: 'first_bot' },
      [SECOND_TOKEN]: { id: 901, is_bot: true, first_name: 'Second', username: 'second_bot' },
    },
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const firstAccount = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: FIRST_TOKEN,
  });
  const secondAccount = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: SECOND_TOKEN,
  });
  assert.notEqual(firstAccount.id, secondAccount.id);
  const a = CHANNEL_FIXTURES.a;

  // Each bot connection observes the channel post in its own update stream.
  api.push({ channel_post: a.post });
  assert.equal((await started.pipeline.recordPoll(firstAccount.id)).siloPosts, 1);
  assert.equal((await started.pipeline.recordPoll(secondAccount.id)).siloPosts, 1);

  // Bob sends off only to the first bot.
  api.push({ message: privateMessage(BOB, '/webmention_off') }, FIRST_TOKEN);
  await started.pipeline.recordPoll(firstAccount.id);
  assert.deepEqual(await memoryLabels(started.repo), [`telegram:* ${BOB_IDENTITY}`]);
  let sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.token, FIRST_TOKEN);
  assert.equal(sends[0]?.params.get('text'), REPLY_DISABLED);
  // The second bot neither sees the first bot's command nor resends its reply.
  const secondIdle = await started.pipeline.recordPoll(secondAccount.id);
  assert.equal(secondIdle.fetched, 0);
  assert.equal(sendMessageCalls(api).length, 1);

  // The same shared entry makes the second bot report the disabled state that
  // the first bot's author command created.
  api.push({ message: privateMessage(BOB, '/webmention_status') }, SECOND_TOKEN);
  const secondStatus = await started.pipeline.recordPoll(secondAccount.id);
  assert.equal(secondStatus.fetched, 0);
  sends = sendMessageCalls(api);
  assert.equal(sends.length, 2);
  assert.equal(sends[1]?.token, SECOND_TOKEN);
  assert.equal(sends[1]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[1]?.params.get('text'), REPLY_STATUS_DISABLED);

  // A comment seen through the second bot is refused by the wildcard the first bot's author added.
  api.push(
    { message: directComment(a, 971, BOB, 'Bob comment seen by the second bot while off') },
    SECOND_TOKEN,
  );
  const secondRefused = await started.pipeline.recordPoll(secondAccount.id);
  assert.equal(secondRefused.created, 0);
  assert.equal(secondRefused.suppressed, 1);
  assert.equal(
    started.pipeline.examinedWithoutWebmention().at(-1)?.authorIdentity,
    BOB_IDENTITY,
  );

  // Bob sends on only to the second bot; it removes the entry for both connections.
  api.push({ message: privateMessage(BOB, '/webmention_on') }, SECOND_TOKEN);
  await started.pipeline.recordPoll(secondAccount.id);
  assert.deepEqual(await memoryLabels(started.repo), []);
  sends = sendMessageCalls(api);
  assert.equal(sends.length, 3);
  assert.equal(sends[2]?.token, SECOND_TOKEN);
  assert.equal(sends[2]?.params.get('text'), REPLY_ENABLED);

  // After the second bot removed the entry, the first bot reports enabled too.
  api.push({ message: privateMessage(BOB, '/webmention_status') }, FIRST_TOKEN);
  const firstStatus = await started.pipeline.recordPoll(firstAccount.id);
  assert.equal(firstStatus.fetched, 0);
  sends = sendMessageCalls(api);
  assert.equal(sends.length, 4);
  assert.equal(sends[3]?.token, FIRST_TOKEN);
  assert.equal(sends[3]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[3]?.params.get('text'), REPLY_STATUS_ENABLED);

  // The first bot now admits Bob's next newly observed comment.
  api.push(
    { message: directComment(a, 972, BOB, 'Bob comment seen by the first bot after enable') },
    FIRST_TOKEN,
  );
  const firstAdmitted = await started.pipeline.recordPoll(firstAccount.id);
  assert.equal(firstAdmitted.created, 1);
  assert.equal(firstAdmitted.suppressed, 0);
  assert.equal(started.transport.requests.length, 1);
  assert.equal(sendMessageCalls(api).length, 4, 'the comment sends no extra status reply');
  assert.deepEqual(
    (await started.repo.listInteractions(firstAccount.id))

      .map((interaction) => interaction.body),
    ['Bob comment seen by the first bot after enable'],
  );
});

test('every transition in the four-row table reports and confirms its outcome, including alternating commands and a partial per-channel state', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });

  const entriesAsText = async (): Promise<string[]> => {
    const listed = await memoryEntries(started.repo);
    assert.equal(listed.status, 200);
    return (listed.body.entries as EntryJson[])
      .map((entry) => `${entry.scope} ${entry.authorIdentity}`)
      .sort();
  };
  const lastSend = () => {
    const sends = sendMessageCalls(api);
    const send = sends.at(-1);
    assert.ok(send !== undefined);
    assert.deepEqual([...send.params.keys()].sort(), ['chat_id', 'text']);
    assert.equal(send.params.get('chat_id'), String(BOB.id));
    return send.params.get('text');
  };

  // Row 4: no Telegram entry exists, so on changes nothing and reports already enabled.
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  const freshOn = await started.pipeline.recordPoll(account.id);
  assert.equal(freshOn.fetched, 0);
  assert.equal(freshOn.created, 0);
  assert.deepEqual(await entriesAsText(), []);
  assert.equal(lastSend(), REPLY_ALREADY_ENABLED);
  assert.equal(sendMessageCalls(api).length, 1);

  const sequence: ReadonlyArray<{
    readonly text: string;
    readonly reply: string;
    readonly entries: readonly string[];
  }> = [
    { text: '/webmention_off', reply: REPLY_DISABLED, entries: ['telegram:* telegram:private:501'] },
    {
      text: '/webmention_off',
      reply: REPLY_ALREADY_DISABLED,
      entries: ['telegram:* telegram:private:501'],
    },
    { text: '/webmention_on', reply: REPLY_ENABLED, entries: [] },
    { text: '/webmention_on', reply: REPLY_ALREADY_ENABLED, entries: [] },
    { text: '/webmention_off', reply: REPLY_DISABLED, entries: ['telegram:* telegram:private:501'] },
    { text: '/webmention_on', reply: REPLY_ENABLED, entries: [] },
  ];
  for (const step of sequence) {
    const sendsBefore = sendMessageCalls(api).length;
    api.push({ message: privateMessage(BOB, step.text) });
    const poll = await started.pipeline.recordPoll(account.id);
    assert.equal(poll.created, 0, `${step.text} is never an interaction`);
    assert.equal(poll.suppressed, 0, step.text);
    assert.deepEqual(await entriesAsText(), step.entries, step.text);
    assert.equal(sendMessageCalls(api).length, sendsBefore + 1, step.text);
    assert.equal(lastSend(), step.reply, step.text);
  }

  // Off with only per-channel entries still adds the wildcard and reports newly
  // disabled; on then removes the wildcard and every per-channel row together.
  assert.equal((await memoryAdd(started.repo, SCOPE_A, BOB_IDENTITY)).status, 200);
  assert.equal((await memoryAdd(started.repo, SCOPE_B, BOB_IDENTITY)).status, 200);
  assert.deepEqual(await entriesAsText(), [
    `${SCOPE_A} ${BOB_IDENTITY}`,
    `${SCOPE_B} ${BOB_IDENTITY}`,
  ]);
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  await started.pipeline.recordPoll(account.id);
  assert.equal(lastSend(), REPLY_DISABLED);
  assert.deepEqual(await entriesAsText(), [
    `telegram:* ${BOB_IDENTITY}`,
    `${SCOPE_A} ${BOB_IDENTITY}`,
    `${SCOPE_B} ${BOB_IDENTITY}`,
  ]);
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  await started.pipeline.recordPoll(account.id);
  assert.equal(lastSend(), REPLY_ENABLED);
  assert.deepEqual(await entriesAsText(), []);
  const idle = await started.pipeline.recordPoll(account.id);
  assert.equal(idle.fetched, 0, 'every command update was consumed once');
});

test('on removes the sender wildcard and every per-channel Telegram row, including operator-added ones, while other authors, extensions and identities keep their entries', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const repository = started.repo;
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const added = async (scope: string, authorIdentity: string) => {
    const response = await memoryAdd(started.repo, scope, authorIdentity);
    assert.equal(response.status, 200, `${scope} ${authorIdentity}`);
  };
  // Operator-added Telegram rows for the sender: one wildcard through the
  // admin API and two per-channel rows.
  await added('telegram:*', BOB_IDENTITY);
  await added(SCOPE_A, BOB_IDENTITY);
  await added(SCOPE_B, BOB_IDENTITY);
  // Rows that must survive the sender's enable command.
  await added('telegram:*', DAVE_IDENTITY);
  await added(SCOPE_A, CAROL_IDENTITY);
  await added('telegram:*', 'telegram:private:5010');
  await added('telegram:*', 'Telegram:501');
  await added('fake:channel:-1001111', BOB_IDENTITY);
  await repository.addBlocklistEntry({
    scope: { extensionId: 'mastodon', channelKey: 'mastodon:instance.example:123' },
    authorIdentity: BOB_IDENTITY,
  });
  const kept = [
    `telegram:* ${DAVE_IDENTITY}`,
    `telegram:* Telegram:501`,
    `telegram:* telegram:private:5010`,
    `${SCOPE_A} ${CAROL_IDENTITY}`,
    `fake:channel:-1001111 ${BOB_IDENTITY}`,
    `mastodon:mastodon:instance.example:123 ${BOB_IDENTITY}`,
  ].sort();
  const before = await memoryEntries(started.repo);
  assert.equal(before.body.count, 9);

  api.push({ message: privateMessage(BOB, '/webmention_on') });
  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.created, 0);
  assert.equal(poll.suppressed, 0);
  assert.deepEqual(await memoryLabels(started.repo), kept);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.token, TOKEN);
  assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[0]?.params.get('text'), REPLY_ENABLED);
  assert.deepEqual([...sends[0]!.params.keys()].sort(), ['chat_id', 'text']);
  const blocklistLog = started.logger.entries.find(
    (entry) => entry.message === 'account blocklist control applied',
  );
  assert.ok(blocklistLog !== undefined);
  const blocklistFields = fields(blocklistLog);
  assert.equal(blocklistFields['intent'], 'enable');
  assert.equal(blocklistFields['outcome'], 'newlyEnabled');
  assert.equal(blocklistFields['authorIdentity'], BOB_IDENTITY);
  assert.equal(blocklistFields['channelScope'], 'telegram:*');
  assert.deepEqual(
    (blocklistFields['removed'] as EntryJson[])
      .map((entry) => `${entry.scope} ${entry.authorIdentity}`)
      .sort(),
    [
      `telegram:* ${BOB_IDENTITY}`,
      `${SCOPE_A} ${BOB_IDENTITY}`,
      `${SCOPE_B} ${BOB_IDENTITY}`,
    ].sort(),
  );
  const eventLog = started.logger.entries.find(
    (entry) => entry.message === 'account control event applied',
  );
  assert.ok(eventLog !== undefined);
  const eventFields = fields(eventLog);
  assert.equal(eventFields['intent'], 'enable');
  assert.equal(eventFields['outcome'], 'newlyEnabled');
  assert.equal(eventFields['authorIdentity'], BOB_IDENTITY);
  assert.equal(eventFields['channelScope'], 'telegram:*');
  assert.equal(JSON.stringify(started.logger.entries).includes('/webmention_on'), false);
  assert.equal(JSON.stringify(started.logger.entries).includes(REPLY_ENABLED), false);

  // Repeating reports already enabled and removes nothing further.
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  await started.pipeline.recordPoll(account.id);
  assert.equal(sendMessageCalls(api).at(-1)?.params.get('text'), REPLY_ALREADY_ENABLED);
  assert.deepEqual(await memoryLabels(started.repo), kept);
  const matched = (before.body.entries as EntryJson[]).filter((entry) =>
    kept.includes(`${entry.scope} ${entry.authorIdentity}`),
  );
  const after = await memoryEntries(started.repo);
  for (const entry of matched) {
    assert.deepEqual(
      (after.body.entries as EntryJson[]).find(
        (candidate) =>
          candidate.scope === entry.scope && candidate.authorIdentity === entry.authorIdentity,
      ),
      entry,
      'a kept row is neither removed nor rewritten',
    );
  }
});

test('within one batch a comment before /webmention_on stays refused under the off state while a later comment is admitted, and nothing refused is backfilled', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.pipeline.recordPoll(account.id);
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  await started.pipeline.recordPoll(account.id);
  assert.deepEqual(await memoryLabels(started.repo), [`telegram:* ${BOB_IDENTITY}`]);

  api.push({ message: directComment(a, 901, BOB, 'Bob between off and on') });
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  api.push({ message: directComment(a, 902, BOB, 'Bob after on in the batch') });
  api.push({ message: directComment(a, 903, CAROL, 'Carol after on in the batch') });
  const requestsBefore = started.transport.requests.length;
  const sendsBefore = sendMessageCalls(api).length;
  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 3);
  assert.equal(poll.created, 2, 'only the comments after on are admitted');
  assert.equal(poll.suppressed, 1, 'the comment before on still sees the disabled state');
  const recorded = (await started.repo.listInteractions(account.id))

    .map((interaction) => interaction.body);
  assert.deepEqual(
    recorded.sort(),
    ['Bob after on in the batch', 'Carol after on in the batch'].sort(),
  );
  const examined = started.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.body, 'Bob between off and on');
  assert.equal(examined[0]?.authorIdentity, BOB_IDENTITY);
  assert.equal(examined[0]?.reason, 'author is blocklisted for this channel');
  assert.equal(started.transport.requests.length, requestsBefore + 2);
  assert.deepEqual(
    started.transport.requests.slice(requestsBefore).map((request) => request.target),
    [OWN_A, OWN_A],
  );
  assert.deepEqual(await memoryLabels(started.repo), []);
  const sends = sendMessageCalls(api).slice(sendsBefore);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[0]?.params.get('text'), REPLY_ENABLED);

  // The consumed updates are not replayed: an idle poll backfills nothing.
  const idle = await started.pipeline.recordPoll(account.id);
  assert.equal(idle.fetched, 0);
  assert.equal(idle.created, 0);
  assert.equal(
    (await started.repo.listInteractions(account.id)).length,
    2,
  );
});

test('a batch containing off then on applies both in order: a comment before off is admitted, the one between commands is refused, and the one after on is admitted', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.pipeline.recordPoll(account.id);

  api.push({ message: directComment(a, 911, BOB, 'Bob before off in the batch') });
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  api.push({ message: directComment(a, 912, BOB, 'Bob between off and on in the batch') });
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  api.push({ message: directComment(a, 913, BOB, 'Bob after on in the batch') });
  const requestsBefore = started.transport.requests.length;
  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 3);
  assert.equal(poll.created, 2);
  assert.equal(poll.suppressed, 1);
  const recorded = (await started.repo.listInteractions(account.id))

    .map((interaction) => interaction.body);
  assert.deepEqual(
    recorded.sort(),
    ['Bob after on in the batch', 'Bob before off in the batch'].sort(),
  );
  const examined = started.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 1);
  assert.equal(examined[0]?.body, 'Bob between off and on in the batch');
  assert.equal(started.transport.requests.length, requestsBefore + 2);
  assert.deepEqual(
    started.transport.requests.slice(requestsBefore).map((request) => request.target),
    [OWN_A, OWN_A],
  );
  assert.deepEqual(await memoryLabels(started.repo), [], 'the final state is enabled');
  assert.deepEqual(
    sendMessageCalls(api).map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), REPLY_DISABLED],
      [String(BOB.id), REPLY_ENABLED],
    ],
  );
});

test('/help sends exactly one verbatim plain-text help reply before any comment and for enabled or disabled authors, changing no blocklist, interaction, page, target or delivery state', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });

  // Before the author's first comment: no interaction, author record or entry exists.
  api.push({ message: privateMessage(BOB, '/help') });
  const first = await started.service.pipeline.recordPoll(account.id);
  assert.equal(first.fetched, 0, 'help is never counted as a fetched item');
  assert.equal(first.siloPosts, 0);
  assert.equal(first.created, 0);
  assert.equal(first.suppressed, 0);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.deepEqual([...sends[0]!.params.keys()].sort(), ['chat_id', 'text']);
  assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[0]?.params.get('text'), HELP_TEXT);
  assert.equal(sends[0]?.params.has('parse_mode'), false);
  assert.equal(sends[0]?.params.has('reply_to_message_id'), false);
  assert.equal(sends[0]?.params.has('reply_markup'), false);
  assert.deepEqual(await repository.listInteractions(account.id), []);
  assert.deepEqual(await repository.listBlocklistEntries(), []);
  assert.equal(started.transport.requests.length, 0);

  // A tracked post and a recorded interaction give later checks real state to preserve.
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  api.push({ message: directComment(a, 951, CAROL, 'Carol recorded before help') });
  await started.service.pipeline.recordPoll(account.id);
  assert.equal(started.transport.requests.length, 1);

  // Disable BOB so one help sender is disabled and one is enabled.
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  await started.service.pipeline.recordPoll(account.id);
  assert.deepEqual(await entryLabels(started.base), [`telegram:* ${BOB_IDENTITY}`]);
  // A second disabled author gets their entry from the operator's admin API.
  assert.equal((await apiAdd(started.base, 'telegram:*', DAVE_IDENTITY)).status, 200);

  const entriesBefore = await apiList(started.base);
  const interactionsBefore = structuredClone(await repository.listInteractions(account.id));
  const recordedInteractions = interactionsBefore;
  assert.equal(recordedInteractions.length, 1);
  const pagesBefore = structuredClone(
    await Promise.all(
      recordedInteractions.map(async (interaction) => {
        const page = await repository.findSourcePageByInteraction(interaction.id);
        assert.ok(page !== undefined);
        return { page, targets: await repository.listTargets(page.id) };
      }),
    ),
  );
  const requestsBefore = started.transport.requests.length;
  const sendsBefore = sendMessageCalls(api).length;

  api.push({ message: privateMessage(BOB, '/help') });
  api.push({ message: privateMessage(CAROL, '/help') });
  api.push({ message: privateMessage(DAVE, '/help') });
  api.push({
    message: privateMessage(
      { id: 4700, is_bot: false, first_name: 'Secret' },
      'PRIVATE-SECRET-PHRASE /help',
    ),
  });
  const helpPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(helpPoll.fetched, 0);
  assert.equal(helpPoll.created, 0);
  assert.equal(helpPoll.suppressed, 0);
  const helpSends = sendMessageCalls(api).slice(sendsBefore);
  assert.deepEqual(
    helpSends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), HELP_TEXT],
      [String(CAROL.id), HELP_TEXT],
      [String(DAVE.id), HELP_TEXT],
    ],
  );
  for (const call of helpSends) {
    assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
    assert.equal(call.params.has('parse_mode'), false);
  }

  // Read-only: no stored state moved, and no delivery happened.
  assert.deepEqual(await apiList(started.base), entriesBefore);
  assert.deepEqual(
    await repository.listInteractions(account.id),
    interactionsBefore,
  );
  const pagesAfter = await Promise.all(
    recordedInteractions.map(async (interaction) => {
      const page = await repository.findSourcePageByInteraction(interaction.id);
      assert.ok(page !== undefined);
      return { page, targets: await repository.listTargets(page.id) };
    }),
  );
  assert.deepEqual(pagesAfter, pagesBefore);
  assert.equal(started.transport.requests.length, requestsBefore);

  const logText = JSON.stringify(started.logger.entries);
  assert.equal(logText.includes(TOKEN), false);
  assert.equal(logText.includes(encodeURIComponent(TOKEN)), false);
  assert.equal(logText.includes('/help'), false, 'raw private text never appears in logs');
  assert.equal(logText.includes('PRIVATE-SECRET-PHRASE'), false);
  assert.equal(logText.includes(HELP_TEXT), false, 'configured help text never appears in logs');
  const received = started.logger.entries.filter(
    (entry) => entry.message === 'configured reply event received',
  );
  assert.equal(received.length, 4, 'each eligible /help logs one configured-reply event');
  for (const entry of received) {
    const data = fields(entry);
    assert.equal(data['replyKind'], 'help');
    assert.equal(data['extensionId'], 'telegram');
    assert.equal(typeof data['authorIdentity'], 'string');
    assert.ok(
      [BOB_IDENTITY, CAROL_IDENTITY, DAVE_IDENTITY].includes(String(data['authorIdentity'])),
    );
  }

  // Consumed: an idle poll resends nothing.
  const idle = await started.service.pipeline.recordPoll(account.id);
  assert.equal(idle.fetched, 0);
  assert.equal(sendMessageCalls(api).length, sendsBefore + 3);
});

test('every accepted ASCII case, whitespace and matching bot-username spelling of /help sends one help reply and changes no blocklist state', async (t) => {
  await runAcceptedCommandGrammar(t, {
    command: 'help',
    mixedCase: 'HeLp',
    firstId: 4101,
    reply: HELP_TEXT,
    effect: 'no-blocklist-change',
  });
});

test('every accepted ASCII case, whitespace, bot-username and trailing-text spelling of /start sends the same configured help reply and changes no blocklist state', async (t) => {
  await runAcceptedCommandGrammar(t, {
    command: 'start',
    mixedCase: 'StArT',
    firstId: 4001,
    reply: HELP_TEXT,
    effect: 'no-blocklist-change',
    acceptsIgnoredTrailingText: true,
  });
});

test('texts without a closed /start command token, wrong suffixes and punctuation-heavy spellings of /start stay silent, change nothing and are consumed', async (t) => {
  await runInvalidCommandGrammar(t, {
    commandLabel: '/start lookalikes',
    firstId: 4400,
    seedEntries: [{ scope: 'telegram:*', authorIdentity: DAVE_IDENTITY }],
    texts: [
      'start',
      'start abc',
      '/startfoo',
      '/startfoo abc',
      '/start_extra',
      '/start_extra abc',
      '/starting',
      '/start-extra',
      '/start!',
      '/start! payload',
      '/start.',
      '/start,',
      '/start:',
      '/start?',
      '/start/start',
      '/start/payload',
      '/StartMe',
      '/START!',
      '/start@',
      '/start@@luigi_test_bot',
      '/start@luigi_test_bot@luigi_test_bot',
      '/start@luigi_test_bot@luigi_test_bot payload',
      '/start@other_bot',
      '/start@other_bot payload',
      '/start@luigi_test_bot_extra',
      '/start@luigi_test_bot_extra payload',
      'foo /start',
      'foo /start payload',
      '/webmention_off /start',
      '/help start',
      '/help /start',
      '/help@luigi_test_bot /start',
      '/帮助',
      '/начать',
      'PRIVATE-SECRET-PHRASE /start payload',
      '',
      '   ',
      '\n\t\n',
    ],
  });
});

test('edited, forwarded, bot, group and channel /start payload lookalikes never receive help while group and private non-command text stays ordinary items', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await running.connect(TOKEN);
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  // Group lookalike stays an ordinary direct comment.
  api.push({ message: directComment(a, 970, BOB, '/start payload') });
  // Channel post lookalike stays an ordinary silo post.
  api.push({
    channel_post: { ...CHANNEL_FIXTURES.b.post, text: '/start payload' },
  });
  // A private non-command message replying to the tracked post keeps the ordinary comment path.
  api.push({
    message: {
      message_id: 971,
      date: 1_002,
      chat: { id: CAROL.id, type: 'private' },
      from: CAROL,
      text: 'A private note, not a command.',
      reply_to_message: a.post,
      message_thread_id: 500,
    },
  });
  // A recognized /start with trailing text replying to the tracked post is still only a help request.
  api.push({
    message: {
      message_id: 972,
      date: 1_002,
      chat: { id: CAROL.id, type: 'private' },
      from: CAROL,
      text: '/start payload',
      reply_to_message: a.post,
      message_thread_id: 500,
    },
  });
  // An edited private message never becomes a help request.
  api.push({
    edited_message: privateMessage(
      { id: 4601, is_bot: false, first_name: 'Edited' },
      '/start payload',
      { message_id: 4601 },
    ),
  });
  // A forwarded copy with payload is ignored.
  api.push({
    message: privateMessage(
      { id: 4602, is_bot: false, first_name: 'Forwarded' },
      '/start payload',
      {
        forward_origin: { type: 'user', date: 1_000, sender_user: BOB },
        message_id: 4602,
      },
    ),
  });
  // A bot sender is never eligible.
  api.push({
    message: privateMessage(
      { id: 4603, is_bot: true, first_name: 'Other bot', username: 'other_bot' },
      '/start payload',
      { message_id: 4603 },
    ),
  });
  // Other update kinds never become help requests.
  api.push({ callback_query: { id: 'start-callback', from: BOB, data: '/start payload' } });
  api.push({ my_chat_member: { chat: { id: BOB.id, type: 'private' }, from: BOB } });
  // A synthetic private message without a real from user is not eligible.
  api.push({
    message: {
      message_id: 973,
      date: 1_003,
      chat: { id: 4604, type: 'private' },
      text: '/start payload',
    },
  });

  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.siloPosts, 2, 'both channel lookalikes are ordinary silo posts');
  assert.equal(
    poll.created,
    2,
    'the group lookalike and the private non-command comment are admitted as ordinary comments',
  );
  assert.equal(poll.suppressed, 0);
  assert.equal(poll.fetched, 4, 'two comments and two channel posts are fetched items');
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1, 'only the eligible private /start receives a reply');
  assert.equal(sends[0]?.params.get('chat_id'), String(CAROL.id));
  assert.equal(sends[0]?.params.get('text'), HELP_TEXT);
  const bodies = (await started.repo.listInteractions(account.id))
    .map((interaction) => interaction.body)
    .sort();
  assert.deepEqual(
    bodies,
    ['/start payload', 'A private note, not a command.'].sort(),
    'group text stays an ordinary comment and the recognized private command never becomes one',
  );
  assert.deepEqual(await started.repo.listBlocklistEntries(), []);
});

test('wrong suffixes, extra tokens, punctuation, abbreviations, translated and hyphen spellings of /help stay silent, change nothing and are consumed', async (t) => {
  await runInvalidCommandGrammar(t, {
    commandLabel: '/help',
    firstId: 4200,
    seedEntries: [{ scope: 'telegram:*', authorIdentity: DAVE_IDENTITY }],
    texts: [
      '/help me',
      '/help now',
      '/help extra tokens',
      '/help@luigi_test_bot extra',
      '/help@luigi_test_bot me',
      'help',
      'help me',
      '/Help Me',
      '/HELP!',
      '/help!',
      '/help.',
      '/help,',
      '/help?',
      '/help:',
      '/help;',
      "/help'",
      '"/help"',
      '/hel',
      '/h',
      '/helpp',
      '/helps',
      '/help_',
      '/_help',
      '/help-help',
      '/help-off',
      '/help@other_bot',
      '/help@luigi_test_bot_extra',
      '/help@',
      '/help@@luigi_test_bot',
      '/help@luigi_test_bot@luigi_test_bot',
      '/帮助',
      '/帮助我',
      '/ayuda',
      '/aide',
      '/hilfe',
      '/aiuto',
      '/помощь',
      '/hjelp',
      '/ヘルプ',
      '/webmention help',
      '/webmention_help',
      '/webmention-help',
      '/help /help',
      '/help/help',
      'PRIVATE-SECRET-PHRASE /help',
      '',
      '   ',
      '\n\t\n',
    ],
  });
});

test('/help for a bot without a username accepts only the bare form while the menu still registers the help command', async (t) => {
  const running = await startTelegramAcceptance(t, {
    bot: { id: 900, is_bot: true, first_name: 'Nameless' },
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  api.push({
    message: privateMessage(
      { id: 4301, is_bot: false, first_name: 'Bare' },
      '/help',
      { message_id: 4301 },
    ),
  });
  api.push({
    message: privateMessage(
      { id: 4302, is_bot: false, first_name: 'Suffixed' },
      '/help@luigi_test_bot',
      { message_id: 4302 },
    ),
  });
  api.push({
    message: privateMessage(
      { id: 4303, is_bot: false, first_name: 'Suffixed caps' },
      '/HELP@LUIGI_TEST_BOT',
      { message_id: 4303 },
    ),
  });
  api.push({
    message: privateMessage(
      { id: 4304, is_bot: false, first_name: 'Empty suffix' },
      '/help@',
      { message_id: 4304 },
    ),
  });
  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 0);
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.params.get('chat_id'), '4301');
  assert.equal(sends[0]?.params.get('text'), HELP_TEXT);
  assert.deepEqual(
    api.menuState.get(TOKEN, { type: 'all_private_chats' }),
    [
      {
        command: 'webmention_off',
        description: REQUIRED_COMMAND_MESSAGES.default.menuDescriptions.webmentionOff,
      },
      {
        command: 'webmention_on',
        description: REQUIRED_COMMAND_MESSAGES.default.menuDescriptions.webmentionOn,
      },
      {
        command: 'webmention_status',
        description: REQUIRED_COMMAND_MESSAGES.default.menuDescriptions.webmentionStatus,
      },
      {
        command: 'help',
        description: REQUIRED_COMMAND_MESSAGES.default.menuDescriptions.help,
      },
    ],
  );
});

test('edited, forwarded, bot, group, channel and non-message /help lookalikes never receive help while group lookalikes and private non-command comments stay ordinary items', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  // Group lookalike stays an ordinary direct comment.
  api.push({ message: directComment(a, 961, BOB, '/help') });
  // Channel post lookalike stays an ordinary silo post.
  api.push({
    channel_post: { ...CHANNEL_FIXTURES.b.post, text: '/help' },
  });
  // A private non-command message replying to the tracked post keeps the ordinary comment path.
  api.push({
    message: {
      message_id: 962,
      date: 1_002,
      chat: { id: CAROL.id, type: 'private' },
      from: CAROL,
      text: 'A private note, not a command.',
      reply_to_message: a.post,
      message_thread_id: 500,
    },
  });
  // A recognized /help replying to the tracked post is still only a help request.
  api.push({
    message: {
      message_id: 963,
      date: 1_002,
      chat: { id: CAROL.id, type: 'private' },
      from: CAROL,
      text: '/help',
      reply_to_message: a.post,
      message_thread_id: 500,
    },
  });
  // An edited private message never becomes a help request.
  api.push({
    edited_message: privateMessage(
      { id: 4501, is_bot: false, first_name: 'Edited' },
      '/help',
      { message_id: 4501 },
    ),
  });
  // Forwarded copies are ignored, both current and legacy shapes.
  api.push({
    message: privateMessage(
      { id: 4502, is_bot: false, first_name: 'Forwarded' },
      '/help',
      {
        forward_origin: { type: 'user', date: 1_000, sender_user: BOB },
        message_id: 4502,
      },
    ),
  });
  api.push({
    message: privateMessage(
      { id: 4503, is_bot: false, first_name: 'Legacy forwarded' },
      '/help',
      { forward_from: BOB, message_id: 4503 },
    ),
  });
  // A bot sender is never eligible.
  api.push({
    message: privateMessage(
      { id: 4504, is_bot: true, first_name: 'Other bot', username: 'other_bot' },
      '/help',
      { message_id: 4504 },
    ),
  });
  // Other update kinds never become help requests.
  api.push({ callback_query: { id: 'help-callback', from: BOB, data: '/help' } });
  api.push({ my_chat_member: { chat: { id: BOB.id, type: 'private' }, from: BOB } });
  // A synthetic private message without a real from user is not eligible.
  api.push({
    message: {
      message_id: 964,
      date: 1_003,
      chat: { id: 4505, type: 'private' },
      text: '/help',
    },
  });

  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.siloPosts, 1, 'the channel lookalike is an ordinary silo post');
  assert.equal(
    poll.created,
    2,
    'the group lookalike and the private non-command comment are admitted as ordinary comments',
  );
  assert.equal(poll.suppressed, 0);
  assert.equal(poll.fetched, 3, 'two comments and the channel post are fetched items');
  const sends = sendMessageCalls(api);
  assert.equal(sends.length, 1, 'only the eligible private /help receives a reply');
  assert.equal(sends[0]?.params.get('chat_id'), String(CAROL.id));
  assert.equal(sends[0]?.params.get('text'), HELP_TEXT);
  const bodies = (await repository.listInteractions(account.id))

    .map((interaction) => interaction.body)
    .sort();
  assert.deepEqual(
    bodies,
    ['/help', 'A private note, not a command.'].sort(),
    'group text stays an ordinary comment and the recognized private command never becomes one',
  );
  assert.deepEqual(await repository.listBlocklistEntries(), []);
});

for (const helpFailure of CONFIRMATION_FAILURES) {
  test(`a /help sendMessage ${helpFailure.name} is caught, logged token-redacted with replyKind, consumes the update, does not retry automatically, lets later elements continue, and a repeat makes a fresh attempt`, async (t) => {
    const running = await startTelegramAcceptance(t, {
      mode: 'service',
      prefix: 'luigi-telegram-commands-',
    });
    const api = running.api;
    const started = await running.start();
    const account = await started.service.pipeline.connectAccount({
      extensionId: 'telegram',
      credential: TOKEN,
    });
    const a = CHANNEL_FIXTURES.a;
    api.push({ channel_post: a.post });
    await started.service.pipeline.recordPoll(account.id);

    api.failNext('sendMessage', helpFailure.failure);
    api.push({ message: privateMessage(BOB, '/help') });
    // Later valid batch elements still process after the failed help send.
    api.push({ message: privateMessage(CAROL, '/help') });
    api.push({ message: privateMessage(DAVE, '/webmention_off') });
    api.push({
      message: directComment(a, 971, CAROL, 'Carol after the failed help send'),
    });
    api.push({
      message: privateMessage(
        { id: 4700, is_bot: false, first_name: 'Secret' },
        'PRIVATE-SECRET-PHRASE /help',
      ),
    });
    const poll = await started.service.pipeline.recordPoll(account.id);
    assert.equal(poll.fetched, 1, 'only the comment is an ordinary fetched item');
    assert.equal(poll.created, 1);
    assert.equal(poll.suppressed, 0);
    assert.equal(started.transport.requests.length, 1);

    const sends = sendMessageCalls(api);
    assert.equal(sends.length, 3, 'Bob attempted help, Carol got help, Dave got his confirmation');
    assert.deepEqual(
      sends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
      [
        [String(BOB.id), HELP_TEXT],
        [String(CAROL.id), HELP_TEXT],
        [String(DAVE.id), REPLY_DISABLED],
      ],
    );
    for (const call of sends) {
      assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
    }

    const warnings = started.logger.entries.filter(
      (entry) => entry.message === 'Telegram help reply failed',
    );
    assert.equal(warnings.length, 1);
    const warning = warnings[0];
    assert.ok(warning !== undefined);
    const warningFields = fields(warning);
    assert.equal(warningFields['authorIdentity'], BOB_IDENTITY);
    assert.equal(warningFields['replyKind'], 'help');
    assert.equal(typeof warningFields['error'], 'string');
    assert.equal(String(warningFields['error']).includes(TOKEN), false);
    assert.equal(String(warningFields['error']).includes(encodeURIComponent(TOKEN)), false);

    const logText = JSON.stringify(started.logger.entries);
    assert.equal(logText.includes(TOKEN), false, 'the bot token never appears in logs');
    assert.equal(logText.includes(encodeURIComponent(TOKEN)), false);
    assert.equal(
      logText.includes('/help'),
      false,
      'raw private text and configured help text never appear in logs',
    );
    assert.equal(logText.includes('PRIVATE-SECRET-PHRASE'), false);
    assert.equal(logText.includes(HELP_TEXT), false);
    assert.equal(logText.includes(REPLY_DISABLED), false);
    const received = started.logger.entries.filter(
      (entry) => entry.message === 'configured reply event received',
    );
    assert.equal(received.length, 2, 'both help requests are consumed as configured-reply events');
    assert.ok(received.every((entry) => fields(entry)['replyKind'] === 'help'));
    assert.ok(
      received.some((entry) => fields(entry)['authorIdentity'] === BOB_IDENTITY),
      'structured logs name the author identity',
    );

    // The failed update was consumed: a later idle poll repeats nothing.
    const idle = await started.service.pipeline.recordPoll(account.id);
    assert.equal(idle.fetched, 0);
    assert.equal(sendMessageCalls(api).length, 3);

    // Repeating /help makes a fresh attempt.
    api.push({ message: privateMessage(BOB, '/help') });
    await started.service.pipeline.recordPoll(account.id);
    const repeated = sendMessageCalls(api);
    assert.equal(repeated.length, 4);
    assert.equal(repeated[3]?.params.get('chat_id'), String(BOB.id));
    assert.equal(repeated[3]?.params.get('text'), HELP_TEXT);
    assert.equal(
      started.logger.entries.filter((entry) => entry.message === 'Telegram help reply failed')
        .length,
      1,
      'the successful repeat adds no failure warning',
    );
    assert.deepEqual(
      await entryLabels(started.base),
      [`telegram:* ${DAVE_IDENTITY}`],
      'the later blocklist command in the same batch committed normally',
    );
  });
}

test('a blocklist transition failure earlier in the same batch leaves a later /help unconsumed with the cursor unchanged until the retry', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  const originalAdd = repository.addBlocklistEntry.bind(repository);
  let failOnce = true;
  const patched = repository as unknown as {
    addBlocklistEntry: typeof repository.addBlocklistEntry;
  };
  patched.addBlocklistEntry = async (entry) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated blocklist write failure');
    }
    return originalAdd(entry);
  };

  const cursorBefore = (await repository.getSiloAccount(account.id))?.cursor;
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  api.push({ message: privateMessage(BOB, '/help') });
  api.push({
    message: directComment(a, 981, CAROL, 'Carol after the failed transition and help'),
  });
  await assert.rejects(
    () => started.service.pipeline.recordPoll(account.id),
    /simulated blocklist write failure/,
  );
  assert.equal(
    sendMessageCalls(api).length,
    0,
    'neither the confirmation nor the later help reply was sent',
  );
  assert.deepEqual(await entryLabels(started.base), []);
  assert.equal((await repository.getSiloAccount(account.id))?.cursor, cursorBefore);
  assert.equal(
    (await repository.listInteractions(account.id)).length,
    0,
    'the later comment was not processed while the transition failed',
  );

  const retried = await started.service.pipeline.recordPoll(account.id);
  assert.equal(retried.fetched, 1);
  assert.equal(retried.created, 1);
  assert.equal(retried.suppressed, 0);
  assert.deepEqual(await entryLabels(started.base), [`telegram:* ${BOB_IDENTITY}`]);
  const sends = sendMessageCalls(api);
  assert.deepEqual(
    sends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), REPLY_DISABLED],
      [String(BOB.id), HELP_TEXT],
    ],
  );
  assert.notEqual((await repository.getSiloAccount(account.id))?.cursor, cursorBefore);
});

test('/help is handled at its own ascending update position alongside comments and blocklist commands', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.pipeline.recordPoll(account.id);

  api.push({ message: directComment(a, 991, BOB, 'Bob before help in the batch') });
  api.push({ message: privateMessage(BOB, '/help') });
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  api.push({ message: directComment(a, 992, BOB, 'Bob after off in the batch') });
  api.push({ message: privateMessage(CAROL, '/help') });
  api.push({ message: directComment(a, 993, CAROL, 'Carol after her help in the batch') });
  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 3, 'only the three comments are ordinary fetched items');
  assert.equal(poll.created, 2, 'Bob before his off command and Carol are admitted');
  assert.equal(poll.suppressed, 1, 'Bob after off is refused');
  assert.deepEqual(
    sendMessageCalls(api).map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), HELP_TEXT],
      [String(BOB.id), REPLY_DISABLED],
      [String(CAROL.id), HELP_TEXT],
    ],
    'replies follow the ascending update positions of the batch',
  );
  assert.deepEqual(await memoryLabels(started.repo), [`telegram:* ${BOB_IDENTITY}`]);
  assert.equal(started.transport.requests.length, 2);
});

test('/webmention_status reports each sender\'s extension-wide state as configured plain text and changes no blocklist, interaction, page, target or delivery state', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const repository = started.repo;
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;

  // Before any comment or entry exists, a real user already learns the enabled state.
  api.push({ message: privateMessage(BOB, '/webmention_status') });
  const fresh = await started.pipeline.recordPoll(account.id);
  assert.equal(fresh.fetched, 0, 'status is never counted as a fetched item');
  assert.equal(fresh.siloPosts, 0);
  assert.equal(fresh.created, 0);
  assert.equal(fresh.suppressed, 0);
  let sends = sendMessageCalls(api);
  assert.equal(sends.length, 1);
  assert.deepEqual([...sends[0]!.params.keys()].sort(), ['chat_id', 'text']);
  assert.equal(sends[0]?.params.get('chat_id'), String(BOB.id));
  assert.equal(sends[0]?.params.get('text'), REPLY_STATUS_ENABLED);
  assert.equal(sends[0]?.params.has('parse_mode'), false);
  assert.deepEqual(await repository.listBlocklistEntries(), []);

  // Give the remaining assertions recorded state to preserve.
  api.push({ channel_post: a.post });
  api.push({ message: directComment(a, 1201, CAROL, 'Carol recorded before status queries') });
  await started.pipeline.recordPoll(account.id);
  assert.equal(started.transport.requests.length, 1);
  assert.equal((await memoryAdd(started.repo, 'telegram:*', BOB_IDENTITY)).status, 200);
  assert.equal((await memoryAdd(started.repo, SCOPE_A, DAVE_IDENTITY)).status, 200);

  const entriesBefore = await memoryEntries(started.repo);
  const interactionsBefore = structuredClone(await repository.listInteractions(account.id));
  assert.equal(interactionsBefore.length, 1);
  const page = await repository.findSourcePageByInteraction(interactionsBefore[0]!.id);
  assert.ok(page !== undefined);
  const pageBefore = structuredClone(page);
  const targetsBefore = structuredClone(await repository.listTargets(page.id));
  const requestsBefore = started.transport.requests.length;
  const sendsBefore = sendMessageCalls(api).length;

  api.push({ message: privateMessage(BOB, '/webmention_status') });
  api.push({ message: privateMessage(CAROL, '/webmention_status') });
  api.push({ message: privateMessage(DAVE, '/webmention_status') });
  api.push({ message: privateMessage(BOB, '/webmention_status', { message_id: 1202 }) });
  api.push({
    message: privateMessage(
      { id: 4799, is_bot: false, first_name: 'Secret' },
      'PRIVATE-SECRET-PHRASE /webmention_status',
    ),
  });
  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 0);
  assert.equal(poll.created, 0);
  assert.equal(poll.suppressed, 0);
  sends = sendMessageCalls(api);
  const statusSends = sends.slice(sendsBefore);
  assert.deepEqual(
    statusSends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), REPLY_STATUS_DISABLED],
      [String(CAROL.id), REPLY_STATUS_ENABLED],
      [String(DAVE.id), REPLY_STATUS_ENABLED],
      [String(BOB.id), REPLY_STATUS_DISABLED],
    ],
    'a wildcard disables only its own author; a per-channel row alone leaves the account-wide status enabled',
  );
  for (const call of statusSends) {
    assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
    assert.equal(call.params.has('parse_mode'), false);
    assert.equal(call.params.has('reply_to_message_id'), false);
    assert.equal(call.params.has('reply_markup'), false);
  }

  // Read-only: entries, interactions, the page, targets and delivery are unchanged.
  assert.deepEqual(await memoryEntries(started.repo), entriesBefore);
  assert.deepEqual(await repository.listInteractions(account.id), interactionsBefore);
  assert.deepEqual(await repository.getSourcePage(page.id), pageBefore);
  assert.deepEqual(await repository.listTargets(page.id), targetsBefore);
  assert.equal(started.transport.requests.length, requestsBefore);

  const logText = JSON.stringify(started.logger.entries);
  assert.equal(logText.includes(TOKEN), false);
  assert.equal(logText.includes(encodeURIComponent(TOKEN)), false);
  assert.equal(logText.includes('/webmention_status'), false, 'raw private text never appears in logs');
  assert.equal(logText.includes('PRIVATE-SECRET-PHRASE'), false);
  assert.equal(logText.includes(REPLY_STATUS_DISABLED), false);
  assert.equal(logText.includes(REPLY_STATUS_ENABLED), false);
  assert.equal(
    started.logger.entries.some((entry) => entry.message === 'account control event applied'),
    false,
  );
  assert.equal(
    started.logger.entries.some((entry) => entry.message === 'account blocklist control applied'),
    false,
  );
  const statusLogs = started.logger.entries.filter(
    (entry) => entry.message === 'account status event read',
  );
  assert.equal(statusLogs.length, 5, 'each eligible status request logs one metadata-only read');
  assert.deepEqual(
    statusLogs.map((entry) => {
      const data = fields(entry);
      return [data['authorIdentity'], data['status'], data['channelScope'], data['extensionId']];
    }),
    [
      [BOB_IDENTITY, 'enabled', 'telegram:*', 'telegram'],
      [BOB_IDENTITY, 'disabled', 'telegram:*', 'telegram'],
      [CAROL_IDENTITY, 'enabled', 'telegram:*', 'telegram'],
      [DAVE_IDENTITY, 'enabled', 'telegram:*', 'telegram'],
      [BOB_IDENTITY, 'disabled', 'telegram:*', 'telegram'],
    ],
  );

  // Consumed: an idle poll resends no status reply.
  const idle = await started.pipeline.recordPoll(account.id);
  assert.equal(idle.fetched, 0);
  assert.equal(sendMessageCalls(api).length, sendsBefore + 4);
});

test('/webmention_status is read at its own ascending update position between comments and state-changing commands', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'memory',
  });
  const api = running.api;
  const started = await running.start();
  const account = await started.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.pipeline.recordPoll(account.id);

  api.push({ message: directComment(a, 1301, BOB, 'Bob before status in the batch') });
  api.push({ message: privateMessage(BOB, '/webmention_status') });
  api.push({ message: privateMessage(BOB, '/webmention_off') });
  api.push({ message: directComment(a, 1302, BOB, 'Bob between off and status in the batch') });
  api.push({ message: privateMessage(BOB, '/webmention_status') });
  api.push({ message: privateMessage(BOB, '/webmention_on') });
  api.push({ message: privateMessage(CAROL, '/webmention_status') });
  api.push({ message: directComment(a, 1303, BOB, 'Bob after on in the batch') });
  const poll = await started.pipeline.recordPoll(account.id);
  assert.equal(poll.fetched, 3, 'only the three comments are ordinary fetched items');
  assert.equal(poll.created, 2, 'the comments before off and after on are admitted');
  assert.equal(poll.suppressed, 1, 'the comment between off and on is refused');
  const bodies = (await started.repo.listInteractions(account.id))
    .map((interaction) => interaction.body)
    .sort();
  assert.deepEqual(
    bodies,
    ['Bob after on in the batch', 'Bob before status in the batch'].sort(),
  );
  assert.deepEqual(await memoryLabels(started.repo), [], 'the final state is enabled');
  assert.deepEqual(
    sendMessageCalls(api).map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), REPLY_STATUS_ENABLED],
      [String(BOB.id), REPLY_DISABLED],
      [String(BOB.id), REPLY_STATUS_DISABLED],
      [String(BOB.id), REPLY_ENABLED],
      [String(CAROL.id), REPLY_STATUS_ENABLED],
    ],
    'each status reply reflects the commands earlier in the stream and precedes later replies',
  );
  assert.equal(started.transport.requests.length, 2);
});

test('every accepted ASCII case, whitespace and bot-username spelling of /webmention_status reports its own sender status and leaves entries unchanged', async (t) => {
  await runAcceptedCommandGrammar(t, {
    command: 'webmention_status',
    mixedCase: 'WebMention_Status',
    firstId: 5101,
    reply: REPLY_STATUS_DISABLED,
    effect: 'reports-status',
  });
});

test('wrong suffixes, extra tokens, punctuation, abbreviations, translated and hyphen spellings of /webmention_status stay silent, change nothing and are consumed', async (t) => {
  await runInvalidCommandGrammar(t, {
    commandLabel: '/webmention_status',
    firstId: 5200,
    seedEntries: [{ scope: 'telegram:*', authorIdentity: DAVE_IDENTITY }],
    texts: [
      '/webmention_status now',
      '/webmention_status please',
      '/webmention_status extra tokens',
      '/webmention_status@luigi_test_bot extra',
      '/webmention_status@luigi_test_bot now',
      'webmention_status',
      'status',
      '/status',
      '/Status Me',
      '/WEBMENTION_STATUS!',
      '/webmention_status!',
      '/webmention_status.',
      '/webmention_status,',
      '/webmention_status?',
      '/webmention_status:',
      '/webmention_status;',
      "/webmention_status'",
      '"/webmention_status"',
      '/webmention_statu',
      '/webmention_stat',
      '/webmention_s',
      '/webmention_statuses',
      '/webmention_statusx',
      '/webmention_status_',
      '/_webmention_status',
      '/webmention_status-on',
      '/webmention_status-off',
      '/webmention-status',
      '/webmention_status@other_bot',
      '/webmention_status@luigi_test_bot_extra',
      '/webmention_status@',
      '/webmention_status@@luigi_test_bot',
      '/webmention_status@luigi_test_bot@luigi_test_bot',
      '/webmention status',
      '/webmention_status/status',
      '/webmention_status /webmention_status',
      '/webmention_状态',
      '/webmention_状态查询',
      '/状态',
      '/statut',
      '/estado',
      '/zustand',
      '/stato',
      '/статус',
      'PRIVATE-SECRET-PHRASE /webmention_status',
      '',
      '   ',
      '\n\t\n',
    ],
  });
});

for (const statusFailure of CONFIRMATION_FAILURES) {
  test(`a /webmention_status sendMessage ${statusFailure.name} is caught, logged token-redacted with status, consumes the update, does not retry automatically, lets later elements continue, and a repeat makes a fresh attempt`, async (t) => {
    const running = await startTelegramAcceptance(t, {
      mode: 'service',
      prefix: 'luigi-telegram-commands-',
    });
    const api = running.api;
    const started = await running.start();
    const account = await started.service.pipeline.connectAccount({
      extensionId: 'telegram',
      credential: TOKEN,
    });
    const a = CHANNEL_FIXTURES.a;
    api.push({ channel_post: a.post });
    await started.service.pipeline.recordPoll(account.id);

    api.failNext('sendMessage', statusFailure.failure);
    api.push({ message: privateMessage(BOB, '/webmention_status') });
    // Later valid batch elements still process after the failed status send.
    api.push({ message: privateMessage(CAROL, '/webmention_status') });
    api.push({ message: privateMessage(DAVE, '/webmention_off') });
    api.push({
      message: directComment(a, 1401, CAROL, 'Carol after the failed status send'),
    });
    api.push({
      message: privateMessage(
        { id: 4800, is_bot: false, first_name: 'Secret' },
        'PRIVATE-SECRET-PHRASE /webmention_status',
      ),
    });
    const poll = await started.service.pipeline.recordPoll(account.id);
    assert.equal(poll.fetched, 1, 'only the comment is an ordinary fetched item');
    assert.equal(poll.created, 1);
    assert.equal(poll.suppressed, 0);
    assert.equal(started.transport.requests.length, 1);

    const sends = sendMessageCalls(api);
    assert.equal(sends.length, 3, 'Bob attempted status, Carol got status, Dave got his confirmation');
    assert.deepEqual(
      sends.map((call) => [call.params.get('chat_id'), call.params.get('text')]),
      [
        [String(BOB.id), REPLY_STATUS_ENABLED],
        [String(CAROL.id), REPLY_STATUS_ENABLED],
        [String(DAVE.id), REPLY_DISABLED],
      ],
    );
    for (const call of sends) {
      assert.deepEqual([...call.params.keys()].sort(), ['chat_id', 'text']);
    }

    const warnings = started.logger.entries.filter(
      (entry) => entry.message === 'Telegram status reply failed',
    );
    assert.equal(warnings.length, 1);
    const warning = warnings[0];
    assert.ok(warning !== undefined);
    const warningFields = fields(warning);
    assert.equal(warningFields['authorIdentity'], BOB_IDENTITY);
    assert.equal(warningFields['status'], 'enabled');
    assert.equal(typeof warningFields['error'], 'string');
    assert.equal(String(warningFields['error']).includes(TOKEN), false);
    assert.equal(String(warningFields['error']).includes(encodeURIComponent(TOKEN)), false);

    const logText = JSON.stringify(started.logger.entries);
    assert.equal(logText.includes(TOKEN), false, 'the bot token never appears in logs');
    assert.equal(logText.includes(encodeURIComponent(TOKEN)), false);
    assert.equal(
      logText.includes('/webmention_status'),
      false,
      'raw private text and configured status text never appear in logs',
    );
    assert.equal(logText.includes('PRIVATE-SECRET-PHRASE'), false);
    assert.equal(logText.includes(REPLY_STATUS_ENABLED), false);
    assert.equal(logText.includes(REPLY_STATUS_DISABLED), false);
    const statusLogs = started.logger.entries.filter(
      (entry) => entry.message === 'account status event read',
    );
    assert.equal(statusLogs.length, 2, 'both status requests are consumed as status events');
    assert.deepEqual(
      statusLogs.map((entry) => [fields(entry)['authorIdentity'], fields(entry)['status']]),
      [
        [BOB_IDENTITY, 'enabled'],
        [CAROL_IDENTITY, 'enabled'],
      ],
    );

    // The failed update was consumed: a later idle poll repeats nothing.
    const idle = await started.service.pipeline.recordPoll(account.id);
    assert.equal(idle.fetched, 0);
    assert.equal(sendMessageCalls(api).length, 3);

    // Repeating /webmention_status makes a fresh attempt.
    api.push({ message: privateMessage(BOB, '/webmention_status') });
    await started.service.pipeline.recordPoll(account.id);
    const repeated = sendMessageCalls(api);
    assert.equal(repeated.length, 4);
    assert.equal(repeated[3]?.params.get('chat_id'), String(BOB.id));
    assert.equal(repeated[3]?.params.get('text'), REPLY_STATUS_ENABLED);
    assert.equal(
      started.logger.entries.filter((entry) => entry.message === 'Telegram status reply failed')
        .length,
      1,
      'the successful repeat adds no failure warning',
    );
    assert.deepEqual(await entryLabels(started.base), [`telegram:* ${DAVE_IDENTITY}`]);
  });
}

test('a status read failure sends no reply and leaves the cursor unchanged so the whole batch retries on the next poll', async (t) => {
  const running = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-commands-',
  });
  const api = running.api;
  const started = await running.start();
  const repository = started.service.repository;
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const a = CHANNEL_FIXTURES.a;
  api.push({ channel_post: a.post });
  await started.service.pipeline.recordPoll(account.id);

  const originalIsBlocklisted = repository.isBlocklisted.bind(repository);
  let failOnce = true;
  const patched = repository as unknown as {
    isBlocklisted: typeof repository.isBlocklisted;
  };
  patched.isBlocklisted = async (entry) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated blocklist read failure');
    }
    return originalIsBlocklisted(entry);
  };

  const cursorBefore = (await repository.getSiloAccount(account.id))?.cursor;
  api.push({ message: privateMessage(BOB, '/webmention_status') });
  api.push({ message: privateMessage(DAVE, '/webmention_off') });
  api.push({ message: directComment(a, 1501, CAROL, 'Carol after the failed status read') });
  await assert.rejects(
    () => started.service.pipeline.recordPoll(account.id),
    /simulated blocklist read failure/,
  );
  assert.equal(sendMessageCalls(api).length, 0, 'no status reply or later confirmation was sent');
  assert.deepEqual(await entryLabels(started.base), []);
  assert.equal((await repository.getSiloAccount(account.id))?.cursor, cursorBefore);
  assert.equal((await repository.listInteractions(account.id)).length, 0);

  const retried = await started.service.pipeline.recordPoll(account.id);
  assert.equal(retried.fetched, 1);
  assert.equal(retried.created, 1);
  assert.deepEqual(await entryLabels(started.base), [`telegram:* ${DAVE_IDENTITY}`]);
  assert.deepEqual(
    sendMessageCalls(api).map((call) => [call.params.get('chat_id'), call.params.get('text')]),
    [
      [String(BOB.id), REPLY_STATUS_ENABLED],
      [String(DAVE.id), REPLY_DISABLED],
    ],
  );
  assert.notEqual((await repository.getSiloAccount(account.id))?.cursor, cursorBefore);
});
