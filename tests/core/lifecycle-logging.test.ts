import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  entriesFor,
  erroredOutcome,
  failedOutcome,
  fields,
  one,
  ScriptedTransport,
  settle,
  skippedOutcome,
  sentOutcome,
} from '../support/doubles/test-doubles.ts';
import { item, link, walkthrough } from '../support/harness/harness.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { PollScheduler } from '../../src/scheduling/poll-scheduler.ts';
import {
  RETIRED_COUNT_FIELD,
  RETIRED_LINK_FIELDS,
  RETIRED_LINK_FIELD,
  RETIRED_POST_PHRASE,
} from '../support/fixtures/retired-vocabulary.ts';

/**
 * Ticket 13: the operational log is the durable answer to "what happened, and
 * why did this interaction produce nothing?". The assertions read only the
 * logger seam, which is what an operator reads from stderr.
 */

test('a poll logs its totals and explains every item that produced no Webmention', async () => {
  const w = await walkthrough({
    items: [
      item({ id: 'good-like', links: [link('https://own.example/post/1')] }),
      item({ id: 'my-post', classified: 'silo-post', links: [] }),
      item({
        id: 'private-like',
        classified: 'like-of',
        isPublic: false,
        links: [link('https://own.example/post/1')],
      }),
      item({ id: 'noise', classified: null }),
      item({
        id: 'unmapped-mention',
        classified: 'mention-of',
        links: [link('https://someone.example/post/1')],
      }),
    ],
    transport: new ScriptedTransport(() => sentOutcome(201)),
  });

  await w.pipeline.recordPoll(w.account.id);

  const entries = w.logger.entries;
  const connected = one(entries, 'silo account connected');
  assert.equal(connected.level, 'info');
  assert.equal(fields(connected)['extensionId'], 'fake');
  assert.equal(fields(connected)['siloAccountId'], w.account.id);
  assert.equal(fields(connected)['identity'], '@alice@fake.example');

  const finished = one(entries, 'poll finished');
  assert.equal(finished.level, 'info');
  assert.deepEqual(
    {
      siloAccountId: fields(finished)['siloAccountId'],
      extensionId: fields(finished)['extensionId'],
      fetched: fields(finished)['fetched'],
      siloPosts: fields(finished)['siloPosts'],
      created: fields(finished)['created'],
      updated: fields(finished)['updated'],
      unchanged: fields(finished)['unchanged'],
      dropped: fields(finished)['dropped'],
      suppressed: fields(finished)['suppressed'],
    },
    {
      siloAccountId: w.account.id,
      extensionId: 'fake',
      fetched: 5,
      siloPosts: 1,
      created: 2,
      updated: 0,
      unchanged: 0,
      dropped: 1,
      suppressed: 1,
    },
  );
  assert.equal(
    Object.hasOwn(fields(finished), RETIRED_COUNT_FIELD),
    false,
    'the retired count field is gone from the log payload',
  );
  assert.deepEqual(fields(finished)['delivery'], {
    attempted: 1,
    sent: 1,
    skipped: 0,
    failed: 0,
    errored: 0,
  });

  const noise = one(entries, 'item classified as nothing');
  assert.equal(noise.level, 'info');
  assert.equal(fields(noise)['siloItemId'], 'noise');
  assert.equal(fields(noise)['siloAccountId'], w.account.id);
  assert.equal(fields(noise)['extensionId'], 'fake');

  const siloPost = one(entries, 'item is a silo post and produces no Webmention');
  assert.equal(siloPost.level, 'info');
  assert.equal(fields(siloPost)['siloItemId'], 'my-post');
  assert.equal(fields(siloPost)['siloAccountId'], w.account.id);
  assert.equal(fields(siloPost)['type'], 'silo-post');
  assert.equal(fields(siloPost)['siloPermalink'], 'https://fake.example/@bob/1');
  assert.equal(Object.hasOwn(fields(siloPost), 'kind'), false);
  assert.equal(Object.hasOwn(fields(siloPost), RETIRED_LINK_FIELD), false);
  assert.equal(
    fields(siloPost)['reason'],
    'a silo post is the subject interactions are found on',
  );
  assert.equal(
    entries.some((entry) => entry.message.includes(RETIRED_POST_PHRASE)),
    false,
    'no log prose uses the retired term for a silo post',
  );

  const refused = one(entries, 'interaction produces no Webmention');
  assert.equal(refused.level, 'info');
  assert.equal(fields(refused)['siloItemId'], 'private-like');
  assert.equal(fields(refused)['siloAccountId'], w.account.id);
  assert.equal(fields(refused)['extensionId'], 'fake');
  assert.equal(fields(refused)['type'], 'like-of');
  assert.equal(fields(refused)['siloPermalink'], 'https://fake.example/@bob/1');
  assert.equal(Object.hasOwn(fields(refused), 'kind'), false);
  assert.equal(Object.hasOwn(fields(refused), RETIRED_LINK_FIELD), false);
  assert.equal(fields(refused)['reason'], 'not public on the silo');

  const noTargets = one(entries, 'interaction produced no targets');
  assert.equal(noTargets.level, 'info');
  assert.equal(fields(noTargets)['siloItemId'], 'unmapped-mention');
  assert.equal(fields(noTargets)['siloAccountId'], w.account.id);
  assert.match(String(fields(noTargets)['reason']), /own-site/i);

  assert.equal(
    entriesFor(entries, 'source page minted').length,
    1,
    'only the target-bearing interaction minted a source page',
  );
  const targetCreated = one(entries, 'target created');
  assert.equal(fields(targetCreated)['targetUrl'], 'https://own.example/post/1');
  assert.equal(fields(targetCreated)['state'], 'unsent');
  assert.equal(entriesFor(entries, 'interaction created').length, 2);
  const created = entriesFor(entries, 'interaction created')[0];
  assert.ok(created !== undefined);
  assert.equal(fields(created)['type'], 'like-of');
  assert.equal(fields(created)['siloPermalink'], 'https://fake.example/@bob/1');
  assert.equal(Object.hasOwn(fields(created), 'kind'), false);
  assert.equal(Object.hasOwn(fields(created), RETIRED_LINK_FIELD), false);
  assert.equal(Object.hasOwn(fields(created), 'previousKind'), false);

  assert.equal(
    JSON.stringify(entries).includes('a-credential'),
    false,
    'the credential never reaches the log',
  );
});

test('a delivery attempt logs its outcome, endpoint, response, and reason', async () => {
  const w = await walkthrough({
    items: [
      item({ id: 'ok', links: [link('https://own.example/ok')] }),
      item({ id: 'skip', links: [link('https://own.example/skip')] }),
      item({ id: 'fail', links: [link('https://own.example/fail')] }),
      item({ id: 'retry', links: [link('https://own.example/retry')] }),
    ],
    transport: new ScriptedTransport((request) => {
      if (request.target.endsWith('/skip')) return skippedOutcome('no-endpoint');
      if (request.target.endsWith('/fail')) return failedOutcome(422);
      if (request.target.endsWith('/retry')) return erroredOutcome('server-error');
      return sentOutcome(201);
    }),
  });

  await w.pipeline.recordPoll(w.account.id);

  const attempts = entriesFor(w.logger.entries, 'delivery attempt');
  assert.equal(attempts.length, 4);
  for (const attempt of attempts) {
    assert.equal(attempt.level, 'info');
  }
  const byTarget = new Map(
    attempts.map((entry) => [String(fields(entry)['targetUrl']), fields(entry)]),
  );
  assert.equal(byTarget.get('https://own.example/ok')?.['state'], 'sent');
  assert.equal(byTarget.get('https://own.example/ok')?.['statusCode'], 201);
  assert.equal(byTarget.get('https://own.example/ok')?.['endpoint'], 'https://own.example/webmention');
  assert.equal(byTarget.get('https://own.example/ok')?.['previousState'], 'unsent');
  assert.equal(byTarget.get('https://own.example/ok')?.['attempts'], 1);
  assert.equal(typeof byTarget.get('https://own.example/ok')?.['sourcePageOpaqueId'], 'string');
  assert.equal(
    byTarget.get('https://own.example/ok')?.['sourceUrl'],
    `https://luigi.example/i/${String(byTarget.get('https://own.example/ok')?.['sourcePageOpaqueId'])}`,
  );

  assert.equal(byTarget.get('https://own.example/skip')?.['state'], 'skipped');
  assert.equal(byTarget.get('https://own.example/skip')?.['reason'], 'no-endpoint');

  assert.equal(byTarget.get('https://own.example/fail')?.['state'], 'failed');
  assert.equal(byTarget.get('https://own.example/fail')?.['reason'], 'client-error');
  assert.equal(byTarget.get('https://own.example/fail')?.['statusCode'], 422);
  assert.equal(byTarget.get('https://own.example/fail')?.['error'], 'destination answered 422');

  assert.equal(byTarget.get('https://own.example/retry')?.['state'], 'error');
  assert.equal(byTarget.get('https://own.example/retry')?.['reason'], 'server-error');
  assert.equal(byTarget.get('https://own.example/retry')?.['statusCode'], 500);
  assert.equal(typeof byTarget.get('https://own.example/retry')?.['nextAttemptAt'], 'string');

  const failedTarget = (await w.repo.listTargets(
    (await w.repo.findSourcePageByInteraction(
      (await w.repo.findInteractionBySiloItem(w.account.id, 'fail'))?.id ?? '',
    ))?.id ?? '',
  ))[0];
  assert.ok(failedTarget !== undefined);
  await w.pipeline.resendTarget(failedTarget.id);
  const queued = entriesFor(w.logger.entries, 'target queued for redelivery');
  const manual = queued.find((entry) => fields(entry)['cause'] === 'manual resend');
  assert.ok(manual !== undefined, 'the manual resend is logged as a target state transition');
  assert.equal(manual.level, 'info');
  assert.equal(fields(manual)['targetId'], failedTarget.id);
  assert.equal(fields(manual)['previousState'], 'failed');
  assert.equal(fields(manual)['state'], 'unsent');
  assert.equal(entriesFor(w.logger.entries, 'delivery attempt').length, 5);
});

test('editing and deleting log why every prior target was queued again, and the tombstone', async () => {
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        links: [link('https://own.example/post/1')],
        body: 'first body',
      }),
    ],
    transport: new ScriptedTransport(() => sentOutcome()),
  });
  const first = await w.pipeline.recordPoll(w.account.id);
  const page = first.sourcePagesMinted[0];
  assert.ok(page !== undefined, 'the first poll minted a page');
  const target = (await w.repo.listTargets(page.id))[0];
  assert.ok(target !== undefined);

  w.extension.setItems([
    item({
      id: 'like-1',
      links: [],
      body: 'edited body with no own-site link',
    }),
  ]);
  await w.pipeline.recordPoll(w.account.id);

  const updated = one(w.logger.entries, 'interaction updated');
  assert.equal(updated.level, 'info');
  assert.equal(fields(updated)['interactionId'], page.interactionId);
  assert.equal(fields(updated)['siloItemId'], 'like-1');
  const afterEdit = (await w.repo.listTargets(page.id))[0];
  assert.equal(afterEdit?.state, 'sent', 'the stored target was re-notified');
  const editQueue = entriesFor(w.logger.entries, 'target queued for redelivery').find(
    (entry) => fields(entry)['cause'] === 'interaction edited',
  );
  assert.ok(editQueue !== undefined);
  assert.equal(fields(editQueue)['previousState'], 'sent');
  assert.equal(fields(editQueue)['state'], 'unsent');

  w.extension.setItems([]);
  const triggering = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(triggering?.statusCode, 200, 'the triggering request serves the stored snapshot');
  await settle();
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.equal(rendered?.statusCode, 410);

  const tombstone = one(w.logger.entries, 'source page tombstoned');
  assert.equal(tombstone.level, 'info');
  assert.equal(fields(tombstone)['sourcePageId'], page.id);
  assert.equal(fields(tombstone)['opaqueId'], page.opaqueId);
  assert.equal(fields(tombstone)['previousState'], 'live');
  assert.equal(fields(tombstone)['state'], 'tombstone');
  const deleteQueue = entriesFor(w.logger.entries, 'target queued for redelivery').find(
    (entry) => fields(entry)['cause'] === 'subject deleted',
  );
  assert.ok(deleteQueue !== undefined);
  assert.equal(fields(deleteQueue)['targetId'], target.id);
  assert.equal(fields(deleteQueue)['previousState'], 'sent');
  assert.equal(fields(deleteQueue)['state'], 'unsent');
});

test('connecting, reconnecting, disconnecting, and scheduling each leave a state-transition log', async () => {
  const w = await walkthrough({
    extension: fakeExtension({ pollBounds: { minMs: 1_000, maxMs: 8_000 } }),
  });

  const reconnected = await w.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'replacement-credential',
  });
  const reconnect = entriesFor(w.logger.entries, 'silo account reconnected').at(-1);
  assert.ok(reconnect !== undefined);
  assert.equal(fields(reconnect)['siloAccountId'], reconnected.id);
  assert.equal(fields(reconnect)['identity'], '@alice@fake.example');
  assert.equal(fields(reconnect)['previousCredentialError'], null);

  const scheduler = new PollScheduler({
    repo: w.repo,
    registry: w.registry,
    clock: w.clock,
    logger: w.logger,
    poll: async () => ({ created: 0, updated: 0 }),
    random: () => 0.5,
  });
  await scheduler.tick();
  const scheduled = one(w.logger.entries, 'poll scheduled');
  assert.equal(scheduled.level, 'info');
  assert.equal(fields(scheduled)['siloAccountId'], w.account.id);
  assert.equal(fields(scheduled)['extensionId'], 'fake');
  assert.equal(fields(scheduled)['identity'], '@alice@fake.example');
  assert.equal(fields(scheduled)['outcome'], 'quiet');
  assert.equal(typeof fields(scheduled)['intervalMs'], 'number');
  assert.equal(typeof fields(scheduled)['nextPollAt'], 'string');

  await w.pipeline.disconnectAccount(w.account.id);
  const disconnected = one(w.logger.entries, 'silo account disconnected');
  assert.equal(disconnected.level, 'info');
  assert.equal(fields(disconnected)['siloAccountId'], w.account.id);
  assert.equal(fields(disconnected)['extensionId'], 'fake');
  assert.equal(fields(disconnected)['identity'], '@alice@fake.example');

  assert.equal(JSON.stringify(w.logger.entries).includes('replacement-credential'), false);
});

test('manual and discovered syndication mapping changes log their claim and retraction', async () => {
  const w = await walkthrough();
  await w.pipeline.importSyndicationMappings([
    {
      siloCopyUrl: 'https://fake.example/@bob/1',
      ownSiteUrl: 'https://own.example/post/1',
    },
  ]);
  const claimed = one(w.logger.entries, 'syndication mapping claimed');
  assert.equal(claimed.level, 'info');
  assert.equal(fields(claimed)['siloCopyUrl'], 'https://fake.example/@bob/1');
  assert.equal(Object.hasOwn(fields(claimed), RETIRED_LINK_FIELD), false);
  assert.equal(fields(claimed)['ownSiteUrl'], 'https://own.example/post/1');
  assert.equal(fields(claimed)['claim'], 'manual');

  await w.pipeline.syncDiscoveredSyndicationMappings('https://own.example/post/2', [
    'https://fake.example/@bob/2',
  ]);
  const active = entriesFor(w.logger.entries, 'syndication mapping reading applied').at(-1);
  assert.ok(active !== undefined);
  assert.equal(fields(active)['ownSiteUrl'], 'https://own.example/post/2');
  assert.deepEqual(fields(active)['siloCopyUrls'], ['https://fake.example/@bob/2']);
  assert.equal(Object.hasOwn(fields(active), RETIRED_LINK_FIELDS), false);
  assert.equal(fields(active)['claim'], 'discovered');
  assert.equal(fields(active)['state'], 'active');

  await w.pipeline.syncDiscoveredSyndicationMappings('https://own.example/post/2', []);
  const retracted = entriesFor(w.logger.entries, 'syndication mapping reading applied').at(-1);
  assert.ok(retracted !== undefined);
  assert.equal(fields(retracted)['state'], 'retracted');
});

test('a recovered poll logs each newly recorded loss window with its period and reason', async () => {
  const base = fakeExtension({ id: 'fake' });
  const window = {
    from: new Date('2026-01-01T00:00:00.000Z'),
    to: new Date('2026-01-02T00:00:00.000Z'),
    reason: 'updates beyond the 24 hour retention may have been lost',
  };
  const extension = {
    ...base,
    async fetchItems() {
      return { items: [], lossWindows: [window] };
    },
  };
  const w = await walkthrough({ extension });

  await w.pipeline.recordPoll(w.account.id);
  const recorded = one(w.logger.entries, 'loss window recorded');
  assert.equal(recorded.level, 'warn');
  assert.equal(fields(recorded)['siloAccountId'], w.account.id);
  assert.equal(fields(recorded)['extensionId'], 'fake');
  assert.equal(fields(recorded)['identity'], '@alice@fake.example');
  assert.deepEqual(fields(recorded)['lossWindows'], [
    {
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-01-02T00:00:00.000Z',
      reason: 'updates beyond the 24 hour retention may have been lost',
    },
  ]);

  await w.pipeline.recordPoll(w.account.id);
  assert.equal(
    entriesFor(w.logger.entries, 'loss window recorded').length,
    1,
    'replaying the same window is not a second state transition',
  );
});
