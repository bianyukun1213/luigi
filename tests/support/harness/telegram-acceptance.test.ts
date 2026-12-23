import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  directCommentOnPost,
  startTelegramAcceptance,
  telegramChannelFixture,
  telegramPrivateMessage,
} from './telegram-acceptance.ts';

const TOKEN = '123456:TEST-bot-token';
const BOB = { id: 501, is_bot: false, first_name: 'Bob' };
const CHANNEL = {
  id: -1001111,
  type: 'channel' as const,
  title: 'Channel A',
  username: 'channel_a',
};
const GROUP = { id: -1002222, type: 'supergroup' as const, title: 'Discussion A' };
const OWN_POST_URL = 'https://own.example/posts/1';

test('the memory adapter connects, polls scripted Telegram updates, and exposes state without a running service', async (t) => {
  const acceptance = await startTelegramAcceptance(t, { mode: 'memory' });
  const run = await acceptance.start();
  const account = await acceptance.connect(TOKEN);
  const fixture = telegramChannelFixture({
    channel: CHANNEL,
    group: GROUP,
    postId: 10,
    forwardMessageId: 500,
    ownUrl: OWN_POST_URL,
  });

  acceptance.push({ channel_post: fixture.post });
  acceptance.push({
    message: directCommentOnPost(fixture, 501, BOB, 'A real comment.'),
  });
  const poll = await acceptance.poll(account.id);
  assert.equal(poll.created, 1);
  const observed = await acceptance.observe();
  assert.equal(observed.accountId, account.id);
  assert.equal(observed.interactions.length, 1);
  assert.deepEqual(observed.blocklist, []);
  assert.equal(
    (await run.repo.listInteractions(account.id)).length,
    1,
  );
  assert.equal(run.service, undefined);
});

test('the memory adapter runs a private blocklist command through the real extension and pipeline', async (t) => {
  const acceptance = await startTelegramAcceptance(t, { mode: 'memory' });
  const run = await acceptance.start();
  const account = await acceptance.connect(TOKEN);

  acceptance.push({
    message: telegramPrivateMessage(BOB, '/webmention_off'),
  });
  const poll = await acceptance.poll(account.id);
  assert.equal(poll.fetched, 0);
  assert.deepEqual(
    (await run.repo.listBlocklistEntries({ extensionId: 'telegram' })).map((entry) => ({
      channelKey: entry.scope.channelKey,
      authorIdentity: entry.authorIdentity,
    })),
    [{ channelKey: '*', authorIdentity: 'telegram:private:501' }],
  );
  const replies = acceptance.api.calls.filter((call) => call.method === 'sendMessage');
  assert.equal(replies.length, 1);
  assert.match(replies[0]?.params.get('text') ?? '', /Webmentions are now off/i);
});

test('the service adapter owns fake Bot API startup and can restart over the same SQLite directory', async (t) => {
  const acceptance = await startTelegramAcceptance(t, {
    mode: 'service',
    prefix: 'luigi-telegram-acceptance-test-',
  });
  const first = await acceptance.start();
  const account = await acceptance.connect(TOKEN);
  assert.equal(first.service.repository.databaseFile.length > 0, true);
  await first.service.stop();

  const second = await acceptance.start();
  const stored = await second.service.repository.getSiloAccount(account.id);
  assert.equal(stored?.id, account.id);
  assert.equal(second.dataDirectory, first.dataDirectory);
});
