import { test } from 'node:test';
import assert from 'node:assert/strict';

import { countingIds, item, link } from '../support/harness/harness.ts';
import { ADMIN_TOKEN, runCliResult, runningService } from '../support/harness/running-service.ts';
import { ScriptedTransport, failedOutcome, sentOutcome } from '../support/doubles/test-doubles.ts';

/**
 * Ticket 50 at the running-service seam: the real DELETE source-page route,
 * pipeline tombstone transition, SQLite storage, public 410 page and target
 * resend controls together over one loopback listener.
 */

const OWN = 'https://own.example';
const FRIEND = 'https://friend.example';

interface SourcePageJson {
  readonly id: string;
  readonly interactionId: string;
  readonly opaqueId: string;
  readonly state: string;
  readonly tombstoneCause: string | null;
  readonly localPath: string;
  readonly publicUrl: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface TargetJson {
  readonly id: string;
  readonly sourcePageId: string;
  readonly targetUrl: string;
  readonly state: string;
  readonly attempts: number;
  readonly resendable: boolean;
  readonly resendLabel: string | null;
}

interface DetailJson {
  readonly id: string;
  readonly body: string;
  readonly gone: boolean;
  readonly sourcePage: SourcePageJson | null;
  readonly targets: readonly TargetJson[];
}

function cookieHeaders(cookie: string): Record<string, string> {
  return { cookie };
}

test('DELETE /api/source-pages/{pageId} tombstones one live page, is idempotent, keeps public 410 and resend, and has no CLI command', async (t) => {
  const attempts = new Map<string, number>();
  const transport = new ScriptedTransport((request) => {
    const attempt = (attempts.get(request.target) ?? 0) + 1;
    attempts.set(request.target, attempt);
    if (attempt === 1) {
      return request.target.endsWith('/two') ? failedOutcome(404) : sentOutcome();
    }
    return sentOutcome();
  });
  const fixture = runningService(t, {
    prefix: 'luigi-operator-tombstone-',
    dormant: true,
    service: { transport, mintOpaqueId: countingIds('opaque') },
  });
  const started = await fixture.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const extension = started.fake;
  assert.ok(extension !== undefined);
  const repository = started.service.repository;

  const liveItem = item({
    id: 'with-target',
    classified: 'in-reply-to',
    author: '@bob@fake.example',
    nativeId: 'bob-native',
    body: 'A body that disappears from the tombstone.',
    siloPermalink: 'https://fake.example/@bob/live',
    links: [link(`${OWN}/one`), link(`${OWN}/two`, 'mentioned')],
  });
  const targetlessItem = item({
    id: 'targetless',
    classified: 'mention-of',
    author: '@carol@fake.example',
    siloPermalink: 'https://fake.example/@carol/waiting',
    links: [link(`${FRIEND}/post/1`)],
  });

  extension.setItems([liveItem, targetlessItem]);
  await started.service.pipeline.recordPoll(account.id);
  const interaction = await repository.findInteractionBySiloItem(account.id, 'with-target');
  const targetless = await repository.findInteractionBySiloItem(account.id, 'targetless');
  assert.ok(interaction !== undefined && targetless !== undefined);
  const page = await repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  assert.equal(page.state, 'live');
  assert.equal(page.tombstoneCause, undefined);
  assert.equal(transport.requests.length, 2, 'the initial poll delivered both targets');
  const before = await repository.listTargets(page.id);
  assert.deepEqual(
    before.map((target) => [target.targetUrl, target.state]).sort(),
    [
      [`${OWN}/one`, 'sent'],
      [`${OWN}/two`, 'failed'],
    ],
  );

  const detailBefore = (await (
    await fetch(`${started.base}/admin/api/interactions/${encodeURIComponent(interaction.id)}`, {
      headers: cookieHeaders(started.cookie),
    })
  ).json()) as DetailJson;
  assert.equal(detailBefore.sourcePage?.state, 'live');
  assert.equal(detailBefore.sourcePage?.tombstoneCause, null);
  assert.equal(detailBefore.sourcePage?.id, page.id);
  assert.equal(detailBefore.targets.length, 2);

  // Authentication comes before the route handler for the DELETE.
  const unauthorized = await fetch(
    `${started.base}/admin/api/source-pages/${encodeURIComponent(page.id)}`,
    { method: 'DELETE' },
  );
  assert.equal(unauthorized.status, 401);

  const deletion = await fetch(
    `${started.base}/admin/api/source-pages/${encodeURIComponent(page.id)}`,
    { method: 'DELETE', headers: cookieHeaders(started.cookie) },
  );
  assert.equal(deletion.status, 200);
  assert.match(deletion.headers.get('content-type') ?? '', /^application\/json/);
  const tombstoned = (await deletion.json()) as SourcePageJson;
  assert.equal(tombstoned.id, page.id);
  assert.equal(tombstoned.interactionId, interaction.id);
  assert.equal(tombstoned.opaqueId, page.opaqueId);
  assert.equal(tombstoned.state, 'tombstone');
  assert.equal(tombstoned.tombstoneCause, 'operator');
  assert.equal(tombstoned.publicUrl, `https://public.example/i/${page.opaqueId}`);
  assert.equal(transport.requests.length, 4, 'every historical target was requeued and attempted');
  assert.deepEqual(
    transport.requests.slice(2).map((request) => request.target).sort(),
    [`${OWN}/one`, `${OWN}/two`],
  );
  const afterDelete = await repository.listTargets(page.id);
  assert.deepEqual(
    afterDelete.map((target) => [target.state, target.attempts]),
    [
      ['sent', 2],
      ['sent', 2],
    ],
  );
  // The public URL stays the same, now answers 410, keeps the author card and
  // deletion notice, and clears the rendered body and targets.
  const publicPage = await fetch(`${started.base}/i/${page.opaqueId}`);
  assert.equal(publicPage.status, 410);
  const html = await publicPage.text();
  assert.match(html, /Interaction from @bob@fake\.example \(deleted\)/);
  assert.match(html, /deleted on the application/);
  assert.ok(html.includes('@bob@fake.example'));
  assert.equal(html.includes('A body that disappears from the tombstone.'), false);
  assert.equal(html.includes(`${OWN}/one`), false);
  assert.equal(html.includes(`${OWN}/two`), false);

  // Repeated DELETE is 200 with the same resource and does no further redelivery.
  const repeated = await fetch(
    `${started.base}/admin/api/source-pages/${encodeURIComponent(page.id)}`,
    { method: 'DELETE', headers: cookieHeaders(started.cookie) },
  );
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), tombstoned);
  assert.equal(transport.requests.length, 4, 'the repeated DELETE queues nothing');
  assert.deepEqual(await repository.listTargets(page.id), afterDelete);

  // The detail resource exposes the cause and keeps every target resendable.
  const detailAfter = (await (
    await fetch(`${started.base}/admin/api/interactions/${encodeURIComponent(interaction.id)}`, {
      headers: cookieHeaders(started.cookie),
    })
  ).json()) as DetailJson;
  assert.equal(detailAfter.sourcePage?.state, 'tombstone');
  assert.equal(detailAfter.sourcePage?.tombstoneCause, 'operator');
  assert.equal(detailAfter.targets.length, 2);
  assert.deepEqual(
    detailAfter.targets.map((target) => [target.state, target.attempts, target.resendable, target.resendLabel]),
    [
      ['sent', 2, true, 'Re-send anyway'],
      ['sent', 2, true, 'Re-send anyway'],
    ],
  );

  // A sent target can still be resent after the tombstone; the page stays 410.
  const resent = await fetch(
    `${started.base}/admin/api/targets/${encodeURIComponent(detailAfter.targets[0]?.id ?? '')}/resends`,
    { method: 'POST', headers: cookieHeaders(started.cookie) },
  );
  assert.equal(resent.status, 200);
  const resentBody = (await resent.json()) as TargetJson;
  assert.equal(resentBody.state, 'sent');
  assert.equal(resentBody.attempts, 3);
  assert.equal(resentBody.resendLabel, 'Re-send anyway');
  assert.equal(transport.requests.length, 5);
  assert.equal((await fetch(`${started.base}/i/${page.opaqueId}`)).status, 410);

  // Later observation-driven writes skip the operator-tombstoned interaction.
  extension.setItems([
    item({
      id: 'with-target',
      classified: 'in-reply-to',
      author: '@bob@fake.example',
      nativeId: 'bob-native',
      siloPermalink: 'https://fake.example/@bob/live',
      body: 'An edited body that must not be stored.',
      links: [link(`${OWN}/three`)],
    }),
    targetlessItem,
  ]);
  const editedPoll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(editedPoll.updated, 0);
  assert.equal(editedPoll.created, 0);
  assert.deepEqual(editedPoll.targetsCreated, []);
  const storedInteraction = await repository.getInteraction(interaction.id);
  assert.equal(storedInteraction?.body, 'A body that disappears from the tombstone.');
  assert.equal((await repository.findSourcePageByInteraction(interaction.id))?.state, 'tombstone');
  assert.equal((await repository.listTargets(page.id)).length, 2);
  assert.equal(transport.requests.length, 5, 'the skipped edit stages no redelivery');

  // Targetless and gone interactions have no source-page resource (404).
  const targetlessDetail = (await (
    await fetch(`${started.base}/admin/api/interactions/${encodeURIComponent(targetless.id)}`, {
      headers: cookieHeaders(started.cookie),
    })
  ).json()) as DetailJson;
  assert.equal(targetlessDetail.sourcePage, null);
  const liveTargetless = await repository.getInteraction(targetless.id);
  assert.ok(liveTargetless !== undefined);
  await repository.updateInteraction({ ...liveTargetless, goneAt: started.clock.now() });
  for (const missing of ['missing-page', targetless.id]) {
    const response = await fetch(
      `${started.base}/admin/api/source-pages/${encodeURIComponent(missing)}`,
      { method: 'DELETE', headers: cookieHeaders(started.cookie) },
    );
    assert.equal(response.status, 404, missing);
    assert.deepEqual(await response.json(), {
      statusCode: 404,
      error: 'Not Found',
      message: `no such source page: ${missing}`,
    });
  }
  const bearerMissing = await fetch(`${started.base}/admin/api/source-pages/missing-page`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(bearerMissing.status, 404, 'bearer auth reads the same missing resource');

  // No CLI tombstone command is added, and help does not advertise one.
  const help = await runCliResult(['--help'], started.directory);
  assert.equal(help.code, 0, help.stderr);
  assert.equal(help.stdout.toLowerCase().includes('tombstone'), false);
  const cli = await runCliResult(['tombstone', 'source-page', page.id], started.directory);
  assert.equal(cli.code, 1);
  assert.match(cli.stderr, /unknown command 'tombstone'/i);
});
