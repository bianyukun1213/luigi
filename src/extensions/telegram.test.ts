import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { runCli } from '../cli.ts';
import { parseConfiguration } from '../config/configuration.ts';
import { ENCRYPTION_KEY_ENV } from '../core/credential-cipher.ts';
import { Pipeline } from '../core/pipeline.ts';
import { SiloError, siloItemId } from '../extension/interface.ts';
import type { ExtensionContext, SiloIdentity } from '../extension/interface.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { CollectingLogger, FakeClock, ScriptedTransport } from '../fixtures/test-doubles.ts';
import {
  countingIds,
  TEST_ENCRYPTION_KEY,
  testCredentialCipher,
} from '../fixtures/harness.ts';
import { startServer } from '../fixtures/local-server.ts';
import type { LocalServer } from '../fixtures/local-server.ts';
import { AdminSurface } from '../http/admin.ts';
import { LuigiHttpServer } from '../http/http-server.ts';
import { InMemoryRepository } from '../repository/memory.ts';
import { SqliteRepository } from '../repository/sqlite.ts';
import { PollScheduler } from '../scheduling/poll-scheduler.ts';
import { startService } from '../service/service.ts';
import {
  TELEGRAM_CAPABILITIES,
  TELEGRAM_LOSS_REASON,
  TELEGRAM_POLL_BOUNDS,
  TELEGRAM_UPDATE_RETENTION_MS,
  canonicalizeTelegramUrl,
  telegramExtension,
} from './telegram.ts';
import type {
  TelegramChat,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramUpdate,
  TelegramUser,
} from './telegram.ts';

/**
 * Ticket 12: the Telegram extension's pure rules, its long-poll cursor, and
 * the full connect/poll/Webmention/admin path. No real channel is contacted:
 * the local server reproduces the Bot API shapes this extension consumes.
 */

const TOKEN = '123456:TEST-bot-token';
const BOT: TelegramUser = {
  id: 900,
  is_bot: true,
  first_name: 'Luigi',
  username: 'luigi_test_bot',
};
const BOB: TelegramUser = {
  id: 501,
  is_bot: false,
  first_name: 'Bob',
  username: 'bob',
};
const CAROL: TelegramUser = {
  id: 502,
  is_bot: false,
  first_name: 'Carol',
  username: 'carol',
};
const CHANNEL: TelegramChat = {
  id: -1001111,
  type: 'channel',
  title: 'Own Channel',
  username: 'own_channel',
};
const GROUP: TelegramChat = {
  id: -1002222,
  type: 'supergroup',
  title: 'Own Channel Discussion',
};
const OWN_POST_URL = 'https://own.example/posts/1';
const LOGGER = { debug(): void {}, warn(): void {} };

interface FakeTelegramState {
  readonly token: string;
  readonly me: TelegramUser;
  updates: TelegramUpdate[];
  rejectToken: boolean;
  forcedError?: {
    readonly method: string;
    readonly status: number;
    readonly body?: unknown;
    remaining: number;
  };
}

interface ApiCall {
  readonly method: string;
  readonly params: URLSearchParams;
}

interface FakeTelegram {
  readonly server: LocalServer;
  readonly state: FakeTelegramState;
  readonly calls: ApiCall[];
}

function respondJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(payload));
}

async function startFakeTelegram(
  t: TestContext,
  overrides: Partial<FakeTelegramState> = {},
): Promise<FakeTelegram> {
  const state: FakeTelegramState = {
    token: TOKEN,
    me: BOT,
    updates: [],
    rejectToken: false,
    ...overrides,
  };
  const calls: ApiCall[] = [];
  let origin = '';
  const server = await startServer((request, response) => {
    if (request.method !== 'POST') {
      respondJson(response, 405, { ok: false, error_code: 405, description: 'Method not allowed' });
      return;
    }
    const path = new URL(request.path, origin).pathname;
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(path);
    if (match === null) {
      respondJson(response, 404, { ok: false, error_code: 404, description: 'Not Found' });
      return;
    }
    let token: string;
    try {
      token = decodeURIComponent(match[1] ?? '');
    } catch {
      token = '';
    }
    const method = match[2] ?? '';
    const params = new URLSearchParams(request.body);
    calls.push({ method, params });

    if (state.rejectToken || token !== state.token) {
      respondJson(response, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
      return;
    }
    const forced = state.forcedError;
    if (forced !== undefined && forced.remaining > 0 && forced.method === method) {
      forced.remaining -= 1;
      respondJson(
        response,
        forced.status,
        forced.body ?? { ok: false, error_code: forced.status, description: 'forced failure' },
      );
      return;
    }
    if (method === 'getMe') {
      respondJson(response, 200, { ok: true, result: state.me });
      return;
    }
    if (method === 'getUpdates') {
      const offsetText = params.get('offset');
      const offset = offsetText === null ? undefined : Number(offsetText);
      const limitText = params.get('limit');
      const limit = limitText === null ? 100 : Number(limitText);
      const updates = state.updates
        .filter(
          (update) =>
            offset === undefined || !Number.isFinite(offset) || update.update_id >= offset,
        )
        .sort((left, right) => left.update_id - right.update_id)
        .slice(0, Number.isFinite(limit) ? limit : 100);
      respondJson(response, 200, { ok: true, result: updates });
      return;
    }
    // Any other Bot API method is recorded above and refused. The extension
    // should only ever call getMe and getUpdates.
    respondJson(response, 400, {
      ok: false,
      error_code: 400,
      description: `unexpected Bot API method ${method}`,
    });
  });
  origin = server.origin;
  t.after(() => server.close());
  return { server, state, calls };
}

function context(): ExtensionContext {
  return {
    fetch: globalThis.fetch,
    signal: new AbortController().signal,
    logger: LOGGER,
  };
}

function localExtension(
  fake: FakeTelegram,
  now: () => Date = () => new Date(),
): ReturnType<typeof telegramExtension> {
  return telegramExtension({
    apiBaseUrl: fake.server.origin,
    longPollTimeoutSeconds: 0,
    now,
  });
}

function entityFor(text: string, url: string, type: 'url' | 'text_link' = 'url'): TelegramMessageEntity[] {
  const offset = text.indexOf(url);
  assert.ok(offset >= 0, `the fixture text contains ${url}`);
  return [
    {
      type,
      offset,
      length: url.length,
      ...(type === 'text_link' ? { url } : {}),
    },
  ];
}

function channelPostMessage(id = 10, overrides: Partial<TelegramMessage> = {}): TelegramMessage {
  const text = `A new article: ${OWN_POST_URL}`;
  return {
    message_id: id,
    date: 1_000,
    chat: CHANNEL,
    sender_chat: CHANNEL,
    text,
    entities: entityFor(text, OWN_POST_URL),
    ...overrides,
  };
}

function autoForwardCopy(id = 500, postId = 10): TelegramMessage {
  const post = channelPostMessage(postId);
  return {
    message_id: id,
    date: 1_001,
    chat: GROUP,
    sender_chat: CHANNEL,
    is_automatic_forward: true,
    forward_origin: {
      type: 'channel',
      date: post.date,
      chat: CHANNEL,
      message_id: postId,
    },
    text: post.text,
    entities: post.entities,
  };
}

function directCommentMessage(
  id = 501,
  overrides: Partial<TelegramMessage> = {},
): TelegramMessage {
  const text = 'Thanks! My notes are at https://example.org/notes/1';
  return {
    message_id: id,
    date: 1_002,
    chat: GROUP,
    from: BOB,
    text,
    entities: entityFor(text, 'https://example.org/notes/1'),
    reply_to_message: autoForwardCopy(),
    message_thread_id: 500,
    ...overrides,
  };
}

function nestedReplyMessage(id = 502): TelegramMessage {
  return {
    message_id: id,
    date: 1_003,
    chat: GROUP,
    from: CAROL,
    text: 'A reply nested under the first comment.',
    reply_to_message: {
      message_id: 501,
      date: 1_002,
      chat: GROUP,
      from: BOB,
      text: 'Thanks!',
    },
    message_thread_id: 500,
  };
}

function standardUpdates(): TelegramUpdate[] {
  return [
    { update_id: 101, channel_post: channelPostMessage() },
    { update_id: 102, message: directCommentMessage() },
    { update_id: 103, message: nestedReplyMessage() },
    {
      update_id: 104,
      message: {
        message_id: 503,
        date: 1_004,
        chat: GROUP,
        from: BOT,
        text: 'A reply written by the bot itself.',
        reply_to_message: {
          message_id: 501,
          date: 1_002,
          chat: GROUP,
          from: BOB,
          text: 'Thanks!',
        },
        message_thread_id: 500,
      },
    },
    {
      update_id: 105,
      message: {
        message_id: 504,
        date: 1_005,
        chat: GROUP,
        from: BOB,
        text: 'A comment that only carries the thread identifier.',
        message_thread_id: 10,
      },
    },
    {
      update_id: 106,
      message: {
        message_id: 600,
        date: 1_006,
        chat: GROUP,
        from: BOB,
        text: 'Ordinary chatter unrelated to a channel post.',
      },
    },
  ];
}

function pipelineFor(
  options: {
    readonly repo: InMemoryRepository | SqliteRepository;
    readonly clock: FakeClock;
    readonly transport: ScriptedTransport;
    readonly registry: ExtensionRegistry;
    readonly mintOpaqueId?: () => string;
  },
): Pipeline {
  return new Pipeline({
    repo: options.repo,
    registry: options.registry,
    transport: options.transport,
    credentialCipher: testCredentialCipher(),
    baseUrl: 'https://luigi.example',
    ownSites: ['own.example'],
    clock: options.clock,
    logger: new CollectingLogger(),
    fetch: globalThis.fetch,
    mintOpaqueId: options.mintOpaqueId ?? countingIds('opaque'),
  });
}

test('the Telegram extension declares a paste-bot-token flow with admin instructions, no reactions or backfill, and its error mapping', () => {
  const extension = telegramExtension();
  assert.equal(extension.id, 'telegram');
  assert.equal(extension.displayName, 'Telegram');
  assert.equal(extension.credentialFlow.kind, 'pasteBotToken');
  if (extension.credentialFlow.kind !== 'pasteBotToken') return;
  assert.match(extension.credentialFlow.label, /bot token/i);
  assert.equal(extension.credentialFlow.registrationUrl, 'https://t.me/BotFather');
  assert.match(extension.credentialFlow.hint ?? '', /channel/i);
  assert.match(extension.credentialFlow.hint ?? '', /linked discussion group/i);
  assert.match(extension.credentialFlow.hint ?? '', /member/i);
  assert.match(extension.credentialFlow.hint ?? '', /administrator/i);
  assert.deepEqual(extension.capabilities, TELEGRAM_CAPABILITIES);
  assert.equal(extension.capabilities.canEnumerateReactions, false);
  assert.equal(extension.capabilities.canBackfillHistory, false);
  assert.equal(extension.capabilities.supportsSingleItemFetch, false);
  assert.deepEqual(extension.pollBounds, TELEGRAM_POLL_BOUNDS);
  assert.ok(TELEGRAM_POLL_BOUNDS.minMs < TELEGRAM_POLL_BOUNDS.maxMs);

  assert.equal(extension.classifyError(new SiloError('unauthorized', 401)), 'disable');
  assert.equal(extension.classifyError(new SiloError('forbidden', 403)), 'disable');
  assert.equal(extension.classifyError(new SiloError('rate limit', 429)), 'rateLimited');
  assert.equal(extension.classifyError(new SiloError('flood wait', 420)), 'rateLimited');
  assert.equal(extension.classifyError(new SiloError('timeout', 408)), 'transient');
  assert.equal(extension.classifyError(new SiloError('conflict', 409)), 'transient');
  assert.equal(extension.classifyError(new SiloError('server error', 500)), 'transient');
  assert.equal(extension.classifyError(new SiloError('bad request', 400)), 'permanent');
  assert.equal(extension.classifyError(new SiloError('not found', 404)), 'permanent');
  assert.equal(extension.classifyError(new Error('connection reset')), 'transient');
});

test('the bot token derives the bot identity, is used only through the injected client, and is not repeated in errors', async (t) => {
  const fake = await startFakeTelegram(t);
  const extension = localExtension(fake);
  const identity = await extension.deriveIdentity(context(), TOKEN);
  assert.equal(identity.accountId, 'telegram:900');
  assert.equal(identity.displayName, '@luigi_test_bot');
  assert.equal(identity.profileUrl, 'https://t.me/luigi_test_bot');
  assert.equal(fake.calls[0]?.method, 'getMe');
  assert.equal(fake.server.requests[0]?.headers.authorization, undefined);

  await assert.rejects(
    () => extension.deriveIdentity(context(), '000:not-this-token'),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 401 &&
      extension.classifyError(error) === 'disable' &&
      !error.message.includes('000:not-this-token'),
  );
  const requestsBeforeMalformed = fake.server.requests.length;
  await assert.rejects(
    () => extension.deriveIdentity(context(), 'malformed/token?leak=1'),
    (error: unknown) => error instanceof SiloError && error.status === 401,
  );
  assert.equal(fake.server.requests.length, requestsBeforeMalformed);
  const failingFetch: typeof globalThis.fetch = async (input) => {
    throw new Error(`request to ${String(input)} failed with ${TOKEN}`);
  };
  await assert.rejects(
    () => extension.deriveIdentity({ ...context(), fetch: failingFetch }, TOKEN),
    (error: unknown) =>
      error instanceof SiloError &&
      error.status === 503 &&
      extension.classifyError(error) === 'transient' &&
      !error.message.includes(TOKEN) &&
      !error.message.includes(encodeURIComponent(TOKEN)),
  );
});

test('a direct reply, a nested reply, and a thread-only reply all normalize as replies to the channel post links', async (t) => {
  const fake = await startFakeTelegram(t, { updates: standardUpdates() });
  const extension = localExtension(fake);
  const identity: SiloIdentity = await extension.deriveIdentity(context(), TOKEN);
  const fetched = await extension.fetchItems(context(), identity, TOKEN);
  const comments = fetched.items.filter((entry) => entry.item.kind === 'comment');
  assert.deepEqual(
    comments.map((entry) => String(entry.itemId)).sort(),
    [
      'comment:-1002222:501',
      'comment:-1002222:502',
      'comment:-1002222:503',
      'comment:-1002222:504',
    ],
  );
  assert.equal(
    fetched.items.some((entry) => String(entry.itemId) === 'comment:-1002222:600'),
    false,
    'unrelated group chatter is ignored',
  );
  assert.equal(
    fetched.items.filter((entry) => String(entry.itemId) === 'comment:-1002222:501').length,
    1,
    'one message reachable by both reply_to_message and message_thread_id is still one item',
  );
  for (const entry of comments) {
    assert.equal(extension.classify(entry.item, identity), 'in-reply-to');
    const normalized = extension.normalize(entry.item, identity);
    assert.equal(normalized.isPublic, true);
    assert.ok(
      normalized.links.some(
        (link) => link.url === 'https://t.me/own_channel/10' && link.role === 'reply-to',
      ),
      'the channel post URL is the reply-to link used by syndication mappings',
    );
    assert.ok(
      normalized.links.some((link) => link.url === OWN_POST_URL),
      'a link in the subject channel post reaches every comment at every depth',
    );
  }

  const direct = comments.find((entry) => String(entry.itemId) === 'comment:-1002222:501');
  const nested = comments.find((entry) => String(entry.itemId) === 'comment:-1002222:502');
  const bot = comments.find((entry) => String(entry.itemId) === 'comment:-1002222:503');
  assert.ok(direct !== undefined && nested !== undefined && bot !== undefined);
  const directNormalized = extension.normalize(direct.item, identity);
  assert.equal(directNormalized.authorIdentity, 'telegram:501');
  assert.equal(directNormalized.body, 'Thanks! My notes are at https://example.org/notes/1');
  assert.equal(directNormalized.publishedAt.toISOString(), new Date(1_002_000).toISOString());
  assert.equal(extension.normalize(nested.item, identity).authorIdentity, 'telegram:502');
  assert.equal(extension.normalize(bot.item, identity).authorIdentity, 'telegram:900');
  assert.ok(
    directNormalized.links.some(
      (link) => link.url === 'https://example.org/notes/1' && link.role === 'in-body',
    ),
  );

  const channelPost = fetched.items.find((entry) => entry.item.kind === 'channel-post');
  assert.ok(channelPost !== undefined);
  assert.equal(extension.classify(channelPost.item, identity), 'own-post');
  assert.equal(
    extension.normalize(channelPost.item, identity).siloUrl,
    'https://t.me/own_channel/10',
  );

  const cursor = fetched.nextCursor ?? '';
  assert.equal(JSON.parse(cursor).nextOffset, 107);
  const callsBeforeSecond = fake.calls.filter((call) => call.method === 'getUpdates').length;
  const second = await extension.fetchItems(
    { ...context(), cursor },
    identity,
    TOKEN,
  );
  assert.deepEqual(second.items, []);
  const updateCalls = fake.calls.filter((call) => call.method === 'getUpdates');
  assert.equal(updateCalls.length, callsBeforeSecond + 1);
  assert.equal(updateCalls.at(-1)?.params.get('offset'), '107');
  assert.equal(updateCalls.at(-1)?.params.get('timeout'), '0');
});

test('Telegram URLs canonicalize only t.me post links, in public and private spellings', () => {
  assert.equal(
    canonicalizeTelegramUrl('https://t.me/Own_Channel/10?single#x'),
    'telegram:@own_channel:10',
  );
  assert.equal(canonicalizeTelegramUrl('https://www.t.me/own_channel/10/'), 'telegram:@own_channel:10');
  assert.equal(canonicalizeTelegramUrl('https://t.me/c/1111/10'), 'telegram:c:1111:10');
  assert.equal(canonicalizeTelegramUrl('https://telegram.me/own_channel/10'), 'telegram:@own_channel:10');
  assert.equal(canonicalizeTelegramUrl('https://example.com/@own_channel/10'), null);
  assert.equal(canonicalizeTelegramUrl('https://t.me/own_channel'), null);
  assert.equal(canonicalizeTelegramUrl('https://t.me/+invite'), null);
  assert.equal(canonicalizeTelegramUrl('not a url'), null);
});

test('an outage after a successful empty first poll still records its loss window when updates resume', async (t) => {
  const fake = await startFakeTelegram(t);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const identity = await extension.deriveIdentity(context(), TOKEN);
  const empty = await extension.fetchItems(context(), identity, TOKEN);
  assert.deepEqual(empty.items, []);
  const startedAt = clock.now();
  assert.ok(empty.nextCursor !== undefined);

  clock.advance(TELEGRAM_UPDATE_RETENTION_MS + 60_000);
  const recoveredAt = clock.now();
  fake.state.updates = [{ update_id: 500, channel_post: channelPostMessage() }];
  const recovered = await extension.fetchItems(
    { ...context(), cursor: empty.nextCursor },
    identity,
    TOKEN,
  );
  assert.equal(recovered.items.length, 1);
  assert.equal(recovered.lossWindows?.length, 1);
  assert.equal(recovered.lossWindows?.[0]?.from.toISOString(), startedAt.toISOString());
  assert.equal(
    recovered.lossWindows?.[0]?.to.toISOString(),
    new Date(recoveredAt.getTime() - TELEGRAM_UPDATE_RETENTION_MS).toISOString(),
  );
  assert.equal(recovered.lossWindows?.[0]?.reason, TELEGRAM_LOSS_REASON);
});

test('the routing snapshots carried in the cursor stay bounded and keep the newest channel posts', async (t) => {
  const updates: TelegramUpdate[] = Array.from({ length: 250 }, (_, index) => ({
    update_id: 100 + index,
    channel_post: channelPostMessage(index + 1, {
      text: `Channel post number ${index + 1}`,
      entities: [],
    }),
  }));
  const fake = await startFakeTelegram(t, { updates });
  const extension = telegramExtension({
    apiBaseUrl: fake.server.origin,
    longPollTimeoutSeconds: 0,
    pageSize: 100,
  });
  const identity = await extension.deriveIdentity(context(), TOKEN);
  let cursor: string | undefined;
  for (let poll = 0; poll < 4; poll += 1) {
    const fetched = await extension.fetchItems(
      { ...context(), ...(cursor === undefined ? {} : { cursor }) },
      identity,
      TOKEN,
    );
    cursor = fetched.nextCursor;
  }
  const state = JSON.parse(cursor ?? '{}') as {
    posts: Record<string, unknown>;
    nextOffset: number;
  };
  assert.ok(Object.keys(state.posts).length <= 200);
  assert.equal(Object.keys(state.posts).length, 200);
  assert.ok(Object.hasOwn(state.posts, '-1001111:250'), 'the newest post snapshot survives');
  assert.equal(Object.hasOwn(state.posts, '-1001111:1'), false, 'the oldest snapshot is evicted');
  assert.equal(state.nextOffset, 350);
});

test('comments reach the own site through the pipeline as replies; the bot comment is dropped and no reaction or history method is called', async (t) => {
  const fake = await startFakeTelegram(t, { updates: standardUpdates() });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const pipeline = pipelineFor({ repo, clock, transport, registry });

  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  assert.equal(account.identity.accountId, 'telegram:900');
  assert.equal(testCredentialCipher().decrypt(account.credential), TOKEN);

  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.ownPosts, 1);
  assert.equal(first.created, 3, 'the direct, nested, and thread-only comments become replies');
  assert.equal(first.suppressed, 1, 'the bot-authored comment is refused by the core own-action policy');
  const recorded = await repo.listInteractions(account.id);
  const interactions = recorded.filter((interaction) => interaction.kind !== 'own-post');
  assert.equal(interactions.length, 3);
  assert.ok(interactions.every((interaction) => interaction.kind === 'in-reply-to'));
  assert.equal(
    interactions.some((interaction) => interaction.authorIdentity === 'telegram:900'),
    false,
    'the bot comment produced no stored interaction',
  );
  assert.equal(transport.requests.length, 3);
  assert.ok(transport.requests.every((request) => request.target === OWN_POST_URL));
  for (const interaction of interactions) {
    const page = await repo.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    const rendered = await pipeline.renderSourcePage(page.opaqueId);
    assert.equal(rendered?.statusCode, 200);
    assert.match(rendered?.html ?? '', /u-in-reply-to/);
    assert.ok((rendered?.html ?? '').includes(OWN_POST_URL));
  }
  assert.ok(
    pipeline
      .examinedWithoutWebmention()
      .some(
        (entry) =>
          entry.siloItemId === 'comment:-1002222:503' &&
          entry.reason === "the user's own action",
      ),
  );
  assert.deepEqual(
    [...new Set(fake.calls.map((call) => call.method))].sort(),
    ['getMe', 'getUpdates'],
    'reaction enumeration and history/back-fill methods are never attempted',
  );
  assert.ok(
    fake.calls.every((call) => call.method === 'getMe' || call.method === 'getUpdates'),
  );
  const requestsBeforeStoredRender = fake.calls.length;
  assert.equal(
    await extension.fetchItem(
      context(),
      account.identity,
      siloItemId('comment:-1002222:501'),
      TOKEN,
    ).then((result) => result.kind),
    'unavailable',
  );
  assert.equal(fake.calls.length, requestsBeforeStoredRender);
  const firstPage = await repo.findSourcePageByInteraction(interactions[0]!.id);
  assert.ok(firstPage !== undefined);
  const renderedAgain = await pipeline.renderSourcePage(firstPage.opaqueId);
  assert.equal(renderedAgain?.statusCode, 200);
  assert.equal(fake.calls.length, requestsBeforeStoredRender, 'rendering does not fetch the Bot API');

  const transportBeforeQuiet = transport.requests.length;
  const second = await pipeline.recordPoll(account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(transport.requests.length, transportBeforeQuiet);
});

test('a replay of the same comment updates nothing and sends nothing twice', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage() },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const pipeline = pipelineFor({ repo, clock, transport, registry });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.created, 1);
  assert.equal(transport.requests.length, 1);

  fake.state.updates.push({
    update_id: 103,
    message: directCommentMessage(501),
  });
  const second = await pipeline.recordPoll(account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(
    (await repo.listInteractions(account.id)).filter((entry) => entry.kind !== 'own-post').length,
    1,
  );
  assert.equal(transport.requests.length, 1);
});

test('a comment reaches the own-site post mapped from its channel-post URL even when the post links nowhere on the own site', async (t) => {
  const plainPost = channelPostMessage(10, {
    text: 'A channel post with no own-site link in it.',
    entities: [],
  });
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: plainPost },
      { update_id: 102, message: directCommentMessage() },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const pipeline = pipelineFor({ repo, clock, transport, registry });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.created, 1);
  assert.equal(transport.requests.length, 0, 'no own-site link means no target yet');

  await pipeline.importSyndicationMappings([
    {
      siloUrl: 'https://t.me/own_channel/10',
      ownSiteUrl: 'https://own.example/posts/mapped',
    },
  ]);
  assert.equal(transport.requests.length, 1);
  assert.equal(transport.requests[0]?.target, 'https://own.example/posts/mapped');
  const interaction = (await repo.listInteractions(account.id)).find(
    (entry) => entry.kind !== 'own-post',
  );
  assert.ok(interaction !== undefined);
  const page = await repo.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  const [target] = await repo.listTargets(page.id);
  assert.equal(target?.targetUrl, 'https://own.example/posts/mapped');
  assert.equal(target?.state, 'sent');
});

test('a restart resumes from the persisted update offset and processes only updates that were not already handled', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage() },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-restart-'));
  let repo = new SqliteRepository({ dataDirectory: directory, clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const mintOpaqueId = countingIds('opaque');
  t.after(async () => {
    await repo.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const registry = new ExtensionRegistry();
  registry.register(localExtension(fake, () => clock.now()));
  let pipeline = pipelineFor({ repo, clock, transport, registry, mintOpaqueId });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.created, 1);
  assert.equal(transport.requests.length, 1);
  const cursor = (await repo.getSiloAccount(account.id))?.cursor ?? '';
  assert.equal(JSON.parse(cursor).nextOffset, 103);

  await repo.close();
  repo = new SqliteRepository({ dataDirectory: directory, clock, newId: countingIds('rec') });
  const restartedRegistry = new ExtensionRegistry();
  restartedRegistry.register(localExtension(fake, () => clock.now()));
  pipeline = pipelineFor({ repo, clock, transport, registry: restartedRegistry, mintOpaqueId });

  const quiet = await pipeline.recordPoll(account.id);
  assert.equal(quiet.created, 0);
  assert.equal(transport.requests.length, 1, 'already processed updates are not replayed');
  assert.equal(fake.calls.at(-1)?.method, 'getUpdates');
  assert.equal(fake.calls.at(-1)?.params.get('offset'), '103');

  fake.state.updates.push({ update_id: 103, message: nestedReplyMessage(505) });
  const resumed = await pipeline.recordPoll(account.id);
  assert.equal(resumed.created, 1);
  assert.equal(transport.requests.length, 2);
  assert.equal(fake.calls.at(-1)?.params.get('offset'), '103');
  assert.equal(JSON.parse((await repo.getSiloAccount(account.id))?.cursor ?? '{}').nextOffset, 104);
});

test('an outage longer than retention records a loss window that survives restart and is visible on the account page and API', async (t) => {
  const fake = await startFakeTelegram(t, {
    updates: [
      { update_id: 101, channel_post: channelPostMessage() },
      { update_id: 102, message: directCommentMessage() },
    ],
  });
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-outage-'));
  let repo = new SqliteRepository({ dataDirectory: directory, clock, newId: countingIds('rec') });
  let http: LuigiHttpServer | undefined;
  t.after(async () => {
    await http?.close();
    await repo.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const registry = new ExtensionRegistry();
  registry.register(localExtension(fake, () => clock.now()));
  const transport = new ScriptedTransport();
  let pipeline = pipelineFor({ repo, clock, transport, registry });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const first = await pipeline.recordPoll(account.id);
  assert.equal(first.created, 1);
  assert.equal((await repo.getSiloAccount(account.id))?.lossWindows, undefined);

  const previousPoll = clock.now();
  clock.advance(TELEGRAM_UPDATE_RETENTION_MS + 60 * 60 * 1_000);
  const recoveredAt = clock.now();
  // The server discarded the old queue; the next surviving update has a jumped id.
  fake.state.updates = [{ update_id: 200, message: nestedReplyMessage(506) }];
  const recovered = await pipeline.recordPoll(account.id);
  assert.equal(recovered.created, 1);
  const afterRecovery = await repo.getSiloAccount(account.id);
  assert.equal(afterRecovery?.lossWindows?.length, 1);
  const [loss] = afterRecovery?.lossWindows ?? [];
  assert.ok(loss !== undefined);
  assert.equal(loss.from.toISOString(), previousPoll.toISOString());
  const lostUntil = new Date(recoveredAt.getTime() - TELEGRAM_UPDATE_RETENTION_MS);
  assert.equal(loss.to.toISOString(), lostUntil.toISOString());
  assert.ok(
    loss.to.getTime() < recoveredAt.getTime(),
    'updates Telegram retained for the recovery poll are outside the loss window',
  );
  assert.equal(loss.reason, TELEGRAM_LOSS_REASON);

  let localBaseUrl = '';
  const admin = new AdminSurface({
    pipeline,
    repository: repo,
    registry,
    token: 'telegram-admin-token',
    ownSites: ['own.example'],
    localBaseUrl: () => localBaseUrl,
  });
  http = new LuigiHttpServer({
    pipeline,
    host: '127.0.0.1',
    port: 0,
    admin,
  });
  const bound = await http.start();
  localBaseUrl = `http://127.0.0.1:${bound.port}`;
  const entry = await fetch(
    `${localBaseUrl}/admin?token=${encodeURIComponent('telegram-admin-token')}`,
    { redirect: 'manual' },
  );
  assert.equal(entry.status, 302);
  const cookie = (entry.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const page = await fetch(`${localBaseUrl}/admin`, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /class="loss-window"/);
  assert.match(html, /Loss window/i);
  assert.ok(html.includes(previousPoll.toISOString()), 'the start of the gap is named');
  assert.ok(html.includes(lostUntil.toISOString()), 'the retention cutoff is named');
  assert.ok(html.includes(TELEGRAM_LOSS_REASON));
  const listed = await fetch(`${localBaseUrl}/admin/api/accounts`, {
    headers: { authorization: 'Bearer telegram-admin-token' },
  });
  assert.equal(listed.status, 200);
  const payload = (await listed.json()) as {
    accounts: { lossWindows?: { from: string; to: string; reason: string }[] }[];
  };
  assert.deepEqual(payload.accounts[0]?.lossWindows, [
    {
      from: previousPoll.toISOString(),
      to: lostUntil.toISOString(),
      reason: TELEGRAM_LOSS_REASON,
    },
  ]);
  const beforeNext = (await repo.getSiloAccount(account.id))?.lossWindows?.length;
  clock.advance(TELEGRAM_POLL_BOUNDS.minMs);
  await pipeline.recordPoll(account.id);
  assert.equal((await repo.getSiloAccount(account.id))?.lossWindows?.length, beforeNext);

  await http.close();
  http = undefined;
  await repo.close();
  repo = new SqliteRepository({ dataDirectory: directory, clock, newId: countingIds('rec') });
  const persisted = await repo.getSiloAccount(account.id);
  assert.deepEqual(persisted?.lossWindows, afterRecovery?.lossWindows);
  const restarted = pipelineFor({ repo, clock, transport, registry });
  assert.equal(await restarted.deliverPending().then((run) => run.attempted), 0);
});

test('a rate limit backs the Telegram account off and a revoked token disables it', async (t) => {
  const fake = await startFakeTelegram(t);
  const clock = new FakeClock('2026-01-03T00:00:00.000Z');
  const extension = localExtension(fake, () => clock.now());
  const registry = new ExtensionRegistry();
  registry.register(extension);
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const transport = new ScriptedTransport();
  const pipeline = pipelineFor({ repo, clock, transport, registry });
  const account = await pipeline.connectAccount({ extensionId: 'telegram', credential: TOKEN });
  const scheduler = new PollScheduler({
    repo,
    registry,
    clock,
    poll: (id) => pipeline.recordPoll(id),
    random: () => 0.5,
  });

  const first = await scheduler.tick(clock.now());
  assert.equal(first.runs[0]?.outcome, 'quiet');
  const firstInterval = TELEGRAM_POLL_BOUNDS.minMs * 2;
  const afterFirst = await repo.getSiloAccount(account.id);
  assert.equal(afterFirst?.pollIntervalMs, firstInterval);
  assert.ok(afterFirst?.nextPollAt !== undefined);

  fake.state.forcedError = {
    method: 'getUpdates',
    status: 429,
    body: {
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 30',
      parameters: { retry_after: 30 },
    },
    remaining: 1,
  };
  clock.set(afterFirst.nextPollAt);
  const rateLimited = await scheduler.tick(clock.now());
  assert.equal(rateLimited.runs[0]?.outcome, 'rate-limited');
  const afterLimit = await repo.getSiloAccount(account.id);
  assert.equal(afterLimit?.pollIntervalMs, 30_000);
  assert.equal(afterLimit?.disabledAt, undefined);
  assert.ok(afterLimit?.nextPollAt !== undefined);

  clock.set(afterLimit.nextPollAt);
  fake.state.rejectToken = true;
  const revoked = await scheduler.tick(clock.now());
  assert.equal(revoked.runs[0]?.outcome, 'disabled');
  const disabled = await repo.getSiloAccount(account.id);
  assert.ok(disabled?.disabledAt !== undefined);
  assert.match(disabled?.disabledReason ?? '', /401/);
  const callsBefore = fake.calls.length;
  clock.advance(10 * 60_000);
  const afterDisabled = await scheduler.tick(clock.now());
  assert.equal(afterDisabled.runs.length, 0);
  assert.equal(fake.calls.length, callsBefore);
});

test('the CLI connects a Telegram bot through the declared paste-bot-token flow and shows the group/admin instructions before reading the token', async (t) => {
  const fake = await startFakeTelegram(t);
  const directory = mkdtempSync(join(tmpdir(), 'luigi-telegram-cli-'));
  const dataDirectory = join(directory, 'data');
  const adminToken = 'telegram-cli-management-token';
  const registry = new ExtensionRegistry();
  registry.register(
    telegramExtension({
      apiBaseUrl: fake.server.origin,
      longPollTimeoutSeconds: 0,
    }),
  );
  const service = await startService({
    config: parseConfiguration(
      JSON.stringify({
        ownSites: ['own.example'],
        publicUrl: 'https://luigi.example',
        dataDir: dataDirectory,
        listen: '127.0.0.1:0',
        adminToken,
      }),
      { baseDir: directory },
    ),
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    fetch: globalThis.fetch,
    deliveryIntervalMs: 1_000,
  });
  t.after(async () => {
    await service.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const clientConfigPath = join(directory, 'client.json');
  writeFileSync(
    clientConfigPath,
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://luigi.example',
      dataDir: dataDirectory,
      listen: `127.0.0.1:${service.address.port}`,
      adminToken,
    }),
    'utf8',
  );

  let stdout = '';
  let stderr = '';
  const code = await runCli(['connect', 'telegram', '--config', clientConfigPath], {
    cwd: directory,
    env: { [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY },
    stdin: `${TOKEN}\n`,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  assert.equal(code, 0, stderr);
  assert.match(stdout, /Telegram bot token/);
  assert.match(stdout, /channel/i);
  assert.match(stdout, /linked discussion group/i);
  assert.match(stdout, /administrator/i);
  assert.match(stdout, /member/i);
  assert.match(stdout, /https:\/\/t\.me\/BotFather/);
  assert.ok(stdout.indexOf('https://t.me/BotFather') < stdout.indexOf('Telegram bot token:'));
  assert.match(stdout, /connected telegram telegram:900/);

  const [account] = await service.repository.listSiloAccounts();
  assert.ok(account !== undefined);
  assert.equal(account.extensionId, 'telegram');
  assert.equal(account.identity.accountId, 'telegram:900');
  assert.equal(account.identity.displayName, '@luigi_test_bot');
  assert.equal(testCredentialCipher().decrypt(account.credential), TOKEN);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await service.repository.getSiloAccount(account.id))?.lastPolledAt !== undefined) break;
    await delay(10);
  }
  assert.ok((await service.repository.getSiloAccount(account.id))?.lastPolledAt !== undefined);
  assert.ok(fake.calls.some((call) => call.method === 'getUpdates'));
});
