import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { mastodonExtension } from './mastodon.ts';
import { telegramExtension } from './telegram.ts';
import { REQUIRED_COMMAND_MESSAGES } from './command-message-fixtures.ts';
import type {
  TelegramChat,
  TelegramMessage,
  TelegramMessageEntity,
  TelegramUpdate,
  TelegramUser,
} from './telegram.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { item, link } from '../fixtures/harness.ts';
import {
  attributeOf,
  descendantElements,
  elementsOf,
  hasClass,
  textOf,
} from '../fixtures/html-dom.ts';
import { startServer } from '../fixtures/local-server.ts';
import {
  authHeaders,
  runCliResult as cli,
  runningService,
} from '../fixtures/running-service.ts';
import { fields } from '../fixtures/test-doubles.ts';

/**
 * Ticket #2: the operator-managed extension-wide blocklist entry `telegram:*`
 * end to end. A real running service over real SQLite exposes the real loopback
 * admin listener and CLI, the real pipeline and the shipped Telegram extension,
 * which talks to a local fake Bot API server. Nothing here knows how the
 * blocklist is stored; every assertion is an admin answer, a page, a printed
 * CLI line, a recorded interaction/source page/target, an examined refusal or
 * an observed Webmention delivery.
 */

const TOKEN = '123456:TEST-bot-token';
const BOT: TelegramUser = {
  id: 900,
  is_bot: true,
  first_name: 'Luigi',
  username: 'luigi_test_bot',
};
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

interface FakeTelegramBotApi {
  readonly origin: string;
  readonly updates: TelegramUpdate[];
}

/** The minimal Bot API the Telegram extension needs for connect and poll. */
async function startFakeTelegramBotApi(t: TestContext): Promise<FakeTelegramBotApi> {
  const updates: TelegramUpdate[] = [];
  const server = await startServer((request, response) => {
    const respond = (status: number, payload: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    };
    const pathname = new URL(request.path, 'http://localhost').pathname;
    const match = /^\/bot[^/]+\/([A-Za-z]+)$/.exec(pathname);
    if (request.method !== 'POST' || match === null) {
      respond(404, { ok: false, error_code: 404, description: 'Not Found' });
      return;
    }
    const method = match[1] ?? '';
    if (method === 'getMe') {
      respond(200, { ok: true, result: BOT });
      return;
    }
    if (method === 'getUpdates') {
      const params = new URLSearchParams(request.body);
      const rawOffset = params.get('offset');
      const offset = rawOffset === null ? undefined : Number(rawOffset);
      const result = updates
        .filter(
          (update) =>
            offset === undefined || !Number.isFinite(offset) || update.update_id >= offset,
        )
        .sort((left, right) => left.update_id - right.update_id);
      respond(200, { ok: true, result });
      return;
    }
    respond(400, {
      ok: false,
      error_code: 400,
      description: `unexpected Bot API method ${method}`,
    });
  });
  t.after(() => server.close());
  return { origin: server.origin, updates };
}

function entitiesFor(text: string, url: string): TelegramMessageEntity[] {
  const offset = text.indexOf(url);
  assert.ok(offset >= 0, `the fixture text contains ${url}`);
  return [{ type: 'url', offset, length: url.length }];
}

function channelPost(
  channel: TelegramChat,
  messageId: number,
  url: string,
): TelegramMessage {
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

function runningTelegramService(t: TestContext, botApi: FakeTelegramBotApi) {
  return runningService(t, {
    prefix: 'luigi-telegram-extension-wide-',
    dormant: true,
    // The extension talks to the local fake Bot API over loopback. The
    // Webmention transport stays the scripted one from the fixture.
    service: { deliveryIntervalMs: 60_000, fetch: globalThis.fetch },
    extensions: ({ items }) => ({
      fake: fakeExtension({ id: 'fake', items }),
      mastodon: mastodonExtension(),
      telegram: telegramExtension({
        apiBaseUrl: botApi.origin,
        longPollTimeoutSeconds: 0,
        now: () => new Date(NOW),
        commandMessages: REQUIRED_COMMAND_MESSAGES,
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

async function apiList(
  base: string,
  query = '',
): Promise<{ status: number; body: any }> {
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

async function apiRemove(
  base: string,
  scope: string,
  authorIdentity: string,
): Promise<{ status: number; body: any }> {
  const params = new URLSearchParams({ scope, authorIdentity });
  const response = await fetch(`${base}/admin/api/blocklist?${params.toString()}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  return { status: response.status, body: await response.json() };
}

async function postForm(
  base: string,
  cookie: string,
  path: string,
  fields: Record<string, string>,
): Promise<{ status: number; body: string; location: string | null }> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
  return {
    status: response.status,
    body: await response.text(),
    location: response.headers.get('location'),
  };
}

interface BlocklistPageRow {
  readonly scope: string;
  readonly authorIdentity: string;
  readonly createdAt: string | undefined;
}

function blocklistPageRows(html: string): BlocklistPageRow[] {
  return elementsOf(html)
    .filter((element) => element.tagName === 'tr' && hasClass(element, 'blocklist-entry'))
    .map((row) => {
      const descendants = descendantElements(row);
      const codeText = (className: string): string => {
        const code = descendants.find(
          (element) => element.tagName === 'code' && hasClass(element, className),
        );
        return code === undefined ? '' : textOf(code);
      };
      const time = descendants.find((element) => element.tagName === 'time');
      return {
        scope: codeText('blocklist-scope'),
        authorIdentity: codeText('blocklist-author'),
        createdAt: time === undefined ? undefined : attributeOf(time, 'datetime'),
      };
    });
}

function blocklistFilterHrefs(html: string): (string | undefined)[] {
  const nav = elementsOf(html).find(
    (element) =>
      element.tagName === 'nav' &&
      attributeOf(element, 'aria-label') === 'Blocklist scope filters',
  );
  assert.ok(nav !== undefined, 'the Blocklist scope filter navigation is rendered');
  return descendantElements(nav)
    .filter((element) => element.tagName === 'a')
    .map((element) => attributeOf(element, 'href'));
}

function blocklistAlerts(html: string): string[] {
  return elementsOf(html)
    .filter((element) => attributeOf(element, 'role') === 'alert')
    .map((element) => textOf(element));
}

test('telegram:* is managed by the API, the Blocklist page and the CLI, refuses new comments across Telegram channels and leaves other authors, extensions and channels alone', async (t) => {
  const botApi = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, botApi);
  const first = await running.start();
  const telegramAccount = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  const fakeAccount = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'fake-credential',
  });
  const repository = first.service.repository;
  const commentInteractions = async () =>
    await repository.listInteractions(telegramAccount.id);

  let nextUpdateId = 101;
  const pushUpdate = (update: Omit<TelegramUpdate, 'update_id'>): void => {
    botApi.updates.push({ ...update, update_id: nextUpdateId });
    nextUpdateId += 1;
  };
  for (const fixture of Object.values(CHANNEL_FIXTURES)) {
    pushUpdate({ channel_post: fixture.post });
  }
  const a = CHANNEL_FIXTURES.a;
  const b = CHANNEL_FIXTURES.b;
  pushUpdate({ message: directComment(a, 501, BOB, 'Bob in channel A, before the block') });
  pushUpdate({ message: directComment(a, 502, CAROL, 'Carol in channel A, before the block') });
  pushUpdate({ message: directComment(b, 601, BOB, 'Bob in channel B, before the block') });

  const firstPoll = await first.service.pipeline.recordPoll(telegramAccount.id);
  assert.equal(firstPoll.created, 3);
  assert.equal(firstPoll.suppressed, 0);
  assert.equal((await commentInteractions()).length, 3);
  assert.equal(first.transport.requests.length, 3);
  const recorded = await repository.listInteractions(telegramAccount.id);
  const bobInA = recorded.find((interaction) => interaction.body === 'Bob in channel A, before the block');
  assert.ok(bobInA !== undefined);
  const recordedPage = await repository.findSourcePageByInteraction(bobInA.id);
  assert.ok(recordedPage !== undefined);
  const recordedTargets = await repository.listTargets(recordedPage.id);
  assert.equal(recordedTargets.length, 1);
  assert.equal(recordedTargets[0]?.targetUrl, OWN_A);
  const recordedPageBefore = await repository.getSourcePage(recordedPage.id);
  const renderedBefore = await first.service.pipeline.renderSourcePage(recordedPage.opaqueId);
  assert.equal(renderedBefore?.statusCode, 200);
  assert.ok(renderedBefore !== undefined && renderedBefore.etag !== undefined);
  const requestsBeforeBlock = first.transport.requests.length;

  // The JSON admin API adds the canonical extension-wide scope.
  const added = await apiAdd(first.base, 'telegram:*', BOB_IDENTITY);
  assert.equal(added.status, 200);
  const wildcardEntry: EntryJson = added.body.entry;
  assert.equal(wildcardEntry.scope, 'telegram:*');
  assert.equal(wildcardEntry.extensionId, 'telegram');
  assert.equal(wildcardEntry.channelKey, '*');
  assert.equal(wildcardEntry.authorIdentity, BOB_IDENTITY);
  assert.equal(wildcardEntry.createdAt, NOW);
  const duplicate = await apiAdd(first.base, 'telegram:*', BOB_IDENTITY);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body.entry, wildcardEntry, 'the duplicate add keeps the created time');

  // Adding the entry leaves every already-recorded interaction, page, ETag,
  // target and delivery untouched.
  assert.deepEqual(await repository.getInteraction(bobInA.id), bobInA);
  assert.deepEqual(await repository.getSourcePage(recordedPage.id), recordedPageBefore);
  assert.deepEqual(await repository.listTargets(recordedPage.id), recordedTargets);
  const renderedAfterAdd = await first.service.pipeline.renderSourcePage(recordedPage.opaqueId);
  assert.equal(renderedAfterAdd?.etag, renderedBefore.etag);
  assert.equal(renderedAfterAdd?.html, renderedBefore.html);
  assert.equal(first.transport.requests.length, requestsBeforeBlock, 'adding the entry resends nothing');

  // The Blocklist page lists the wildcard row and filters to it through the
  // existing scope filter link.
  const page = async (path: string) => {
    const response = await fetch(`${first.base}${path}`, { headers: { cookie: first.cookie } });
    return { status: response.status, html: await response.text() };
  };
  const listedPage = await page('/admin/blocklist');
  assert.equal(listedPage.status, 200);
  const wildcardRow = blocklistPageRows(listedPage.html).find(
    (row) => row.scope === 'telegram:*' && row.authorIdentity === BOB_IDENTITY,
  );
  assert.ok(wildcardRow !== undefined, 'the wildcard row is listed');
  assert.equal(
    wildcardRow.createdAt,
    '2026-01-01T00:00:00.000Z',
    'the wildcard row shows its stored creation time like every other row',
  );
  assert.ok(
    blocklistFilterHrefs(listedPage.html).includes(
      `/admin/blocklist?scope=${encodeURIComponent('telegram:*')}`,
    ),
    'the stored wildcard scope is offered as a filter link',
  );
  const filteredPage = await page(
    `/admin/blocklist?scope=${encodeURIComponent('telegram:*')}`,
  );
  assert.equal(filteredPage.status, 200);
  assert.deepEqual(
    blocklistPageRows(filteredPage.html).map((row) => `${row.scope} ${row.authorIdentity}`),
    [`telegram:* ${BOB_IDENTITY}`],
    'the filter narrows the page to the wildcard scope row',
  );
  assert.equal(
    blocklistPageRows(filteredPage.html).some((row) => row.scope === SCOPE_A),
    false,
  );

  // The page's existing add form adds an extension-wide entry for a fresh
  // author and its existing remove form removes that entry again.
  const pageAdded = await postForm(first.base, first.cookie, '/admin/blocklist', {
    scope: 'telegram:*',
    authorIdentity: DAVE_IDENTITY,
  });
  assert.equal(pageAdded.status, 303);
  assert.equal(pageAdded.location, '/admin/blocklist?notice=added');
  let allEntries = await apiList(first.base);
  assert.equal(allEntries.status, 200);
  assert.deepEqual(
    (allEntries.body.entries as EntryJson[]).map(
      (entry) => `${entry.scope} ${entry.authorIdentity}`,
    ),
    [`telegram:* ${BOB_IDENTITY}`, `telegram:* ${DAVE_IDENTITY}`],
  );
  const pageRejected = await postForm(first.base, first.cookie, '/admin/blocklist', {
    scope: 'mastodon:*',
    authorIdentity: 'mastodon:instance.example:123',
  });
  assert.equal(pageRejected.status, 400);
  const pageRejectedAlerts = blocklistAlerts(pageRejected.body);
  assert.equal(pageRejectedAlerts.length, 1);
  assert.match(pageRejectedAlerts[0] ?? '', /extension-wide/i);
  assert.ok((pageRejectedAlerts[0] ?? '').includes('mastodon:*'));
  const apiRejected = await apiAdd(
    first.base,
    'mastodon:*',
    'mastodon:instance.example:123',
  );
  assert.equal(apiRejected.status, 400);
  assert.match(String(apiRejected.body.message), /extension-wide/i);
  assert.ok(String(apiRejected.body.message).includes('mastodon:*'));
  const filterRejected = await apiList(
    first.base,
    `?${new URLSearchParams({ scope: 'mastodon:*' }).toString()}`,
  );
  assert.equal(filterRejected.status, 400);
  assert.match(String(filterRejected.body.message), /extension-wide/i);
  const removeRejected = await apiRemove(
    first.base,
    'mastodon:*',
    'mastodon:instance.example:123',
  );
  assert.equal(removeRejected.status, 400);
  assert.match(String(removeRejected.body.message), /extension-wide/i);

  // The CLI uses the same service and accepts the wildcard scope.
  const cliAdded = await cli(
    ['blocklist', 'add', 'telegram:*', 'telegram:888', '--config', first.configPath],
    { cwd: running.directory },
  );
  assert.equal(cliAdded.code, 0, cliAdded.stderr);
  assert.equal(cliAdded.stdout, 'added blocklist entry telegram:* telegram:888\n');
  const cliListed = await cli(
    ['blocklist', 'list', 'telegram:*', '--config', first.configPath],
    { cwd: running.directory },
  );
  assert.equal(cliListed.code, 0, cliListed.stderr);
  assert.equal(
    cliListed.stdout,
    [
      `telegram:* ${BOB_IDENTITY}`,
      `telegram:* ${DAVE_IDENTITY}`,
      'telegram:* telegram:888',
    ].join('\n') + '\n',
  );
  const cliRemoved = await cli(
    ['blocklist', 'remove', 'telegram:*', 'telegram:888', '--config', first.configPath],
    { cwd: running.directory },
  );
  assert.equal(cliRemoved.code, 0, cliRemoved.stderr);
  assert.equal(cliRemoved.stdout, 'removed blocklist entry telegram:* telegram:888\n');
  const cliRejected = await cli(
    ['blocklist', 'add', 'mastodon:*', 'mastodon:instance.example:123', '--config', first.configPath],
    { cwd: running.directory },
  );
  assert.equal(cliRejected.code, 1);
  assert.equal(cliRejected.stdout, '');
  assert.match(cliRejected.stderr, /extension-wide/i);
  assert.ok(cliRejected.stderr.includes('mastodon:*'));

  // A per-channel entry for CAROL in channel B stays independent from the
  // wildcard entries and covers only that channel.
  const exactCarol = await apiAdd(first.base, SCOPE_B, CAROL_IDENTITY);
  assert.equal(exactCarol.status, 200);
  assert.equal(exactCarol.body.entry.scope, SCOPE_B);

  // New comments from the listed authors are refused with the existing reason
  // and the interaction's own channel scope in examined and log fields.
  pushUpdate({ message: directComment(a, 503, BOB, 'Bob in channel A, after the block') });
  pushUpdate({ message: directComment(b, 602, BOB, 'Bob in channel B, after the block') });
  pushUpdate({ message: directComment(a, 504, CAROL, 'Carol in channel A, after the block') });
  pushUpdate({ message: directComment(b, 603, CAROL, 'Carol in channel B, after the block') });
  pushUpdate({ message: directComment(a, 505, DAVE, 'Dave in channel A, after the block') });
  const examinedBefore = first.service.pipeline.examinedWithoutWebmention().length;
  const blockedPoll = await first.service.pipeline.recordPoll(telegramAccount.id);
  assert.equal(blockedPoll.fetched, 5);
  assert.equal(blockedPoll.created, 1, 'only CAROL in channel A is admitted');
  assert.equal(blockedPoll.suppressed, 4);
  assert.equal((await commentInteractions()).length, 4);
  for (const body of [
    'Bob in channel A, after the block',
    'Bob in channel B, after the block',
    'Carol in channel B, after the block',
    'Dave in channel A, after the block',
  ]) {
    assert.equal(
      (await repository.listInteractions(telegramAccount.id)).some(
        (interaction) => interaction.body === body,
      ),
      false,
      `no recorded interaction for refused item ${JSON.stringify(body)}`,
    );
  }
  assert.equal(first.transport.requests.length, requestsBeforeBlock + 1);
  assert.equal(first.transport.requests.at(-1)?.target, OWN_A);
  const examined = first.service.pipeline.examinedWithoutWebmention().slice(examinedBefore);
  assert.equal(examined.length, 4);
  const examinedByAuthorAndScope = new Map(
    examined.map((entry) => [`${entry.authorIdentity} ${entry.channelScope}`, entry]),
  );
  for (const expected of [
    `${BOB_IDENTITY} ${SCOPE_A}`,
    `${BOB_IDENTITY} ${SCOPE_B}`,
    `${CAROL_IDENTITY} ${SCOPE_B}`,
    `${DAVE_IDENTITY} ${SCOPE_A}`,
  ]) {
    const entry = examinedByAuthorAndScope.get(expected);
    assert.ok(entry !== undefined, `examined explanation for ${expected}`);
    assert.equal(entry.reason, 'author is blocklisted for this channel');
    assert.notEqual(entry.channelScope, 'telegram:*');
  }
  const refusalLogs = first.logger.entries.filter(
    (entry) => entry.message === 'interaction produces no Webmention',
  );
  const refusedLogFor = (siloPermalink: string) =>
    refusalLogs.find((entry) =>
      String(fields(entry)['siloPermalink'] ?? '').endsWith(siloPermalink),
    );
  const bobInARefusalLog = refusedLogFor('/503');
  assert.ok(bobInARefusalLog !== undefined, 'a refusal log for BOB in channel A');
  assert.equal(fields(bobInARefusalLog)['channelScope'], SCOPE_A);
  assert.equal(fields(bobInARefusalLog)['reason'], 'author is blocklisted for this channel');
  assert.equal(fields(bobInARefusalLog)['authorIdentity'], BOB_IDENTITY);

  // A fresh author refused before their first admitted comment gets no author
  // record, avatar job, source page, target or delivery.
  const authorsAfterBlock = await repository.listAuthors();
  assert.equal(
    authorsAfterBlock.some((author) => author.authorIdentity === DAVE_IDENTITY),
    false,
    'the refused fresh author got no author record',
  );
  assert.equal(await repository.nextAvatarJobAt(), undefined);
  assert.equal(
    (await repository.listTargetsAwaitingDelivery(new Date())).length,
    0,
  );

  // Another extension with the identically named author identity is admitted;
  // telegram:* matches only the telegram extension.
  first.fake.setItems([
    item({
      id: 'fake-telegram-bob',
      author: BOB_IDENTITY,
      channelKey: 'channel:-1001111',
      links: [link(OWN_A)],
    }),
  ]);
  const requestsBeforeFake = first.transport.requests.length;
  const fakePoll = await first.service.pipeline.recordPoll(fakeAccount.id);
  assert.equal(fakePoll.created, 1);
  assert.equal(fakePoll.suppressed, 0);
  assert.equal(first.transport.requests.length, requestsBeforeFake + 1);
  assert.equal(first.transport.requests.at(-1)?.target, OWN_A);

  // Removing only telegram:* for BOB leaves CAROL's per-channel entry and
  // DAVE's wildcard entry in place, and immediately admits BOB's new comments
  // in both channels.
  const removedWildcard = await apiRemove(first.base, 'telegram:*', BOB_IDENTITY);
  assert.equal(removedWildcard.status, 200);
  assert.deepEqual(removedWildcard.body, { removed: true });
  const removedWildcardAgain = await apiRemove(first.base, 'telegram:*', BOB_IDENTITY);
  assert.deepEqual(removedWildcardAgain.body, { removed: false });
  const afterWildcardRemoval = await apiList(first.base);
  assert.deepEqual(
    (afterWildcardRemoval.body.entries as EntryJson[])
      .map((entry) => `${entry.scope} ${entry.authorIdentity}`)
      .sort(),
    [
      `telegram:* ${DAVE_IDENTITY}`,
      `${SCOPE_B} ${CAROL_IDENTITY}`,
    ],
    'the per-channel row and the other author wildcard remain',
  );
  pushUpdate({ message: directComment(a, 506, BOB, 'Bob in channel A, after wildcard removal') });
  pushUpdate({ message: directComment(b, 604, BOB, 'Bob in channel B, after wildcard removal') });
  pushUpdate({ message: directComment(b, 605, CAROL, 'Carol in channel B, after wildcard removal') });
  const requestsBeforeReAdmit = first.transport.requests.length;
  const reAdmitted = await first.service.pipeline.recordPoll(telegramAccount.id);
  assert.equal(reAdmitted.created, 2, 'BOB is admitted in both channels again');
  assert.equal(reAdmitted.suppressed, 1, 'CAROL stays refused in channel B');
  assert.equal(first.transport.requests.length, requestsBeforeReAdmit + 2);
  assert.deepEqual(
    first.transport.requests.slice(requestsBeforeReAdmit).map((request) => request.target).sort(),
    [OWN_A, OWN_B].sort(),
  );

  // The page's remove form removes DAVE's wildcard row; removing CAROL's
  // per-channel row admits CAROL in channel B on the next poll.
  const pageRemoved = await postForm(first.base, first.cookie, '/admin/blocklist/remove', {
    scope: 'telegram:*',
    authorIdentity: DAVE_IDENTITY,
  });
  assert.equal(pageRemoved.status, 303);
  assert.equal(pageRemoved.location, '/admin/blocklist?notice=removed');
  const exactRemoved = await apiRemove(first.base, SCOPE_B, CAROL_IDENTITY);
  assert.equal(exactRemoved.status, 200);
  assert.deepEqual(exactRemoved.body, { removed: true });
  allEntries = await apiList(first.base);
  assert.equal(allEntries.status, 200);
  assert.deepEqual(allEntries.body, { count: 0, entries: [] });
  pushUpdate({ message: directComment(b, 606, CAROL, 'Carol in channel B, after every removal') });
  const afterAllRemoved = await first.service.pipeline.recordPoll(telegramAccount.id);
  assert.equal(afterAllRemoved.created, 1);
  assert.equal(afterAllRemoved.suppressed, 0);
  assert.equal(first.transport.requests.at(-1)?.target, OWN_B);
});

test('telegram:* and per-channel rows survive a SQLite restart and still refuse new comments in every channel', async (t) => {
  const botApi = await startFakeTelegramBotApi(t);
  const running = runningTelegramService(t, botApi);
  const first = await running.start();
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'telegram',
    credential: TOKEN,
  });
  let nextUpdateId = 101;
  const pushUpdate = (update: Omit<TelegramUpdate, 'update_id'>): void => {
    botApi.updates.push({ ...update, update_id: nextUpdateId });
    nextUpdateId += 1;
  };
  const a = CHANNEL_FIXTURES.a;
  const b = CHANNEL_FIXTURES.b;
  pushUpdate({ channel_post: a.post });
  pushUpdate({ channel_post: b.post });
  pushUpdate({ message: directComment(a, 501, BOB, 'Bob in channel A before the restart') });
  pushUpdate({ message: directComment(b, 601, BOB, 'Bob in channel B before the restart') });
  const before = await first.service.pipeline.recordPoll(account.id);
  assert.equal(before.created, 2);
  assert.equal(first.transport.requests.length, 2);

  const wildcard = await apiAdd(first.base, 'telegram:*', BOB_IDENTITY);
  assert.equal(wildcard.status, 200);
  const exact = await apiAdd(first.base, SCOPE_B, CAROL_IDENTITY);
  assert.equal(exact.status, 200);
  const entriesBeforeStop = await apiList(first.base);
  assert.equal(entriesBeforeStop.status, 200);
  assert.equal(entriesBeforeStop.body.count, 2);
  await first.service.stop();

  const second = await running.start();
  const listed = await apiList(second.base);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.entries, entriesBeforeStop.body.entries);
  const filtered = await apiList(
    second.base,
    `?${new URLSearchParams({ scope: 'telegram:*' }).toString()}`,
  );
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.entries, [wildcard.body.entry]);
  const page = await fetch(`${second.base}/admin/blocklist`, {
    headers: { cookie: second.cookie },
  });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.deepEqual(
    blocklistPageRows(html).map((row) => `${row.scope} ${row.authorIdentity}`),
    [`telegram:* ${BOB_IDENTITY}`, `${SCOPE_B} ${CAROL_IDENTITY}`],
  );
  const cliListed = await cli(
    ['blocklist', 'list', 'telegram:*', '--config', second.configPath],
    { cwd: running.directory },
  );
  assert.equal(cliListed.code, 0, cliListed.stderr);
  assert.equal(cliListed.stdout, `telegram:* ${BOB_IDENTITY}\n`);

  // The cursor persisted with the account; new comments arrive after restart.
  pushUpdate({ message: directComment(a, 502, BOB, 'Bob in channel A after the restart') });
  pushUpdate({ message: directComment(b, 602, BOB, 'Bob in channel B after the restart') });
  pushUpdate({ message: directComment(a, 503, CAROL, 'Carol in channel A after the restart') });
  pushUpdate({ message: directComment(b, 603, CAROL, 'Carol in channel B after the restart') });
  const restarted = await second.service.pipeline.recordPoll(account.id);
  assert.equal(restarted.created, 1, 'only CAROL in channel A is admitted');
  assert.equal(restarted.suppressed, 3);
  assert.equal(second.transport.requests.length, 1);
  assert.equal(second.transport.requests[0]?.target, OWN_A);
  const recorded = await second.service.repository.listInteractions(account.id);
  assert.equal(recorded.length, 3, 'the two pre-restart interactions and the one new comment');
  const siloPosts = await second.service.repository.listSiloPosts(account.id);
  assert.equal(siloPosts.length, 2, 'the two channel posts are silo posts');
  assert.equal(
    recorded.some(
      (interaction) =>
        interaction.body === 'Bob in channel A after the restart' ||
        interaction.body === 'Bob in channel B after the restart' ||
        interaction.body === 'Carol in channel B after the restart',
    ),
    false,
  );
  const examined = second.service.pipeline.examinedWithoutWebmention();
  assert.equal(examined.length, 3);
  assert.ok(
    examined.every(
      (entry) =>
        entry.reason === 'author is blocklisted for this channel' &&
        entry.channelScope !== 'telegram:*',
    ),
  );
  assert.equal(await second.service.repository.nextAvatarJobAt(), undefined);
  assert.equal((await second.service.repository.listTargetsAwaitingDelivery(new Date())).length, 0);
});
