import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { countingIds, item, link } from '../support/harness/harness.ts';
import { runningService, authHeaders } from '../support/harness/running-service.ts';

/**
 * Ticket 19 at the running-service seam: a real loopback HTTP listener over a
 * fresh SQLite data directory, a fixture extension and a scripted transport.
 */

const OWN = 'https://own.example';
const FRIEND = 'https://friend.example';
const BOB_NATIVE = 'bob-native';
const BOB_IDENTITY = '@bob@fake.example';

const BOB_PROFILE = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};

function mention(id: string, links: readonly ReturnType<typeof link>[], body: string) {
  return item({
    id,
    classified: 'mention-of',
    author: BOB_IDENTITY,
    nativeId: BOB_NATIVE,
    body,
    links,
    profile: BOB_PROFILE,
  });
}

test('a targetless poll stores the interaction with no page, public URL or delivery; a later edit promotes it and its page URL stays stable over loopback HTTP', async (t) => {
  const fixture = runningService(t, {
    prefix: 'luigi-first-target-service-',
    dormant: true,
    service: { mintOpaqueId: countingIds('opaque') },
  });
  const started = await fixture.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const repository = started.service.repository;
  const transport = started.transport;
  const extension = started.fake;
  assert.ok(extension !== undefined);

  extension.setItems([mention('mention-1', [link(`${FRIEND}/post/1`, 'reply-to')], 'Before the edit.')]);
  const first = await started.service.pipeline.recordPoll(account.id);
  assert.equal(first.created, 1);
  assert.deepEqual(first.sourcePagesMinted, []);
  assert.deepEqual(first.targetsCreated, []);
  assert.equal(transport.requests.length, 0);

  const interaction = await repository.findInteractionBySiloItem(account.id, 'mention-1');
  assert.ok(interaction !== undefined);
  assert.equal(interaction.body, 'Before the edit.');
  assert.equal(interaction.authorIdentity, BOB_IDENTITY);
  assert.equal(interaction.authorDisplayName, 'Bob B.');
  assert.equal(await repository.findSourcePageByInteraction(interaction.id), undefined);
  assert.equal(await repository.findSourcePageByOpaqueId('opaque-1'), undefined);
  assert.deepEqual(await repository.listPendingDeliveryTargets(), []);
  assert.equal((await fetch(`${started.base}/i/opaque-1`)).status, 404, 'no public URL exists before the first target');

  const detail = await fetch(`${started.base}/admin/api/interactions/${encodeURIComponent(interaction.id)}`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(detail.status, 200);
  const detailResource = (await detail.json()) as {
    readonly sourcePage: unknown;
    readonly targets: readonly unknown[];
  };
  assert.equal(detailResource.sourcePage, null);
  assert.deepEqual(detailResource.targets, []);

  const authors = await fetch(`${started.base}/admin/api/authors`, { headers: authHeaders() });
  assert.equal(authors.status, 200);
  const listed = (await authors.json()) as {
    items: { extensionId: string; authorNativeId: string; authorIdentity: string }[];
  };
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]?.extensionId, 'fake');
  assert.equal(listed.items[0]?.authorNativeId, BOB_NATIVE);
  assert.equal(listed.items[0]?.authorIdentity, BOB_IDENTITY);

  extension.setItems([
    mention(
      'mention-1',
      [link(`${FRIEND}/post/1`, 'reply-to'), link(`${OWN}/post/9`, 'in-body')],
      'After the edit adds the own-site link.',
    ),
  ]);
  const promoted = await started.service.pipeline.recordPoll(account.id);
  assert.equal(promoted.created, 0);
  assert.equal(promoted.updated, 1);
  assert.equal(promoted.sourcePagesMinted.length, 1);
  const page = promoted.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  assert.equal(page.opaqueId, 'opaque-1', 'the targetless poll consumed no opaque id');
  assert.deepEqual(promoted.targetsCreated.map((target) => target.targetUrl), [`${OWN}/post/9`]);
  assert.deepEqual(
    (await repository.listTargets(page.id)).map((target) => [
      target.targetUrl,
      target.state,
      target.attempts,
    ]),
    [[`${OWN}/post/9`, 'sent', 1]],
  );
  assert.deepEqual(
    transport.requests.map((request) => [request.source, request.target]),
    [[`https://public.example/i/opaque-1`, `${OWN}/post/9`]],
  );

  const served = await fetch(`${started.base}/i/opaque-1`);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('content-type') ?? '', /^text\/html/);
  const html = await served.text();
  assert.ok(html.includes('After the edit adds the own-site link.'));
  assert.ok(html.includes(`${OWN}/post/9`));

  extension.setItems([
    mention(
      'mention-1',
      [link(`${FRIEND}/post/1`, 'reply-to'), link(`${OWN}/post/9`, 'in-body')],
      'Edited again at the same URL.',
    ),
  ]);
  const edited = await started.service.pipeline.recordPoll(account.id);
  assert.equal(edited.updated, 1);
  assert.deepEqual(edited.sourcePagesMinted, []);
  assert.equal((await repository.findSourcePageByInteraction(interaction.id))?.opaqueId, 'opaque-1');
  assert.equal(transport.requests.length, 2);
  const servedAgain = await fetch(`${started.base}/i/opaque-1`);
  assert.equal(servedAgain.status, 200);
  assert.ok((await servedAgain.text()).includes('Edited again at the same URL.'));
});

test('a first observation that already has an own-site target mints the page and target, serves it publicly and delivers once', async (t) => {
  const fixture = runningService(t, {
    prefix: 'luigi-first-target-service-',
    dormant: true,
    service: { mintOpaqueId: countingIds('opaque') },
    extensions: ({ items, extension }) => ({
      fake: extension ?? fakeExtension({ id: 'fake', items }),
    }),
  });
  const started = await fixture.start({
    items: [mention('mention-1', [link(`${OWN}/post/1`)], 'Already targetable.')],
  });
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });

  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  assert.equal(poll.sourcePagesMinted.length, 1);
  assert.equal(poll.sourcePagesMinted[0]?.opaqueId, 'opaque-1');
  assert.deepEqual(poll.targetsCreated.map((target) => target.targetUrl), [`${OWN}/post/1`]);
  assert.deepEqual(
    started.transport.requests.map((request) => [request.source, request.target]),
    [[`https://public.example/i/opaque-1`, `${OWN}/post/1`]],
  );
  const served = await fetch(`${started.base}/i/opaque-1`);
  assert.equal(served.status, 200);
  assert.ok((await served.text()).includes(`${OWN}/post/1`));
  const page = await started.service.repository.findSourcePageByOpaqueId('opaque-1');
  assert.ok(page !== undefined);
  const targets = await started.service.repository.listTargets(page.id);
  assert.deepEqual(
    targets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[`${OWN}/post/1`, 'sent', 1]],
  );
});
