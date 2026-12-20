import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type {
  AuthorProfile,
  Capabilities,
  ItemAvailability,
  SiloItemId,
} from '../extension/interface.ts';
import type { DeliveryContext, DeliveryOutcome, DeliveryRequest } from '../delivery/transport.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import type { FakeExtension, FakeItem } from '../fixtures/fake-extension.ts';
import { countingIds, item, link } from '../fixtures/harness.ts';
import { runningService } from '../fixtures/running-service.ts';
import {
  CollectingLogger,
  ScriptedTransport,
  deferred,
  entriesFor,
  fields,
  settle,
} from '../fixtures/test-doubles.ts';
import { sourcePageEtag } from '../core/source-page.ts';

/**
 * Ticket 25 at the running-service seam: live source pages answer from their
 * stored snapshot over real loopback HTTP, then a background source page
 * refresh applies the existing single-item lifecycle rules.
 */

const OWN = 'https://own.example';
const BOB_NATIVE = 'bob-native';

const BOB_PROFILE: AuthorProfile = {
  displayName: 'Bob B.',
  handle: '@bob@fake.example',
  profileUrl: 'https://fake.example/@bob',
};

const RENAMED_PROFILE: AuthorProfile = {
  displayName: 'Bobby',
  handle: '@bobby@fake.example',
  profileUrl: 'https://fake.example/@bobby',
};

function mention(
  id: string,
  links: readonly ReturnType<typeof link>[],
  body: string,
  profile: AuthorProfile = BOB_PROFILE,
): FakeItem {
  return item({
    id,
    classified: 'mention-of',
    author: '@bob@fake.example',
    nativeId: BOB_NATIVE,
    body,
    links,
    profile,
  });
}

function fetchItemCalls(extension: FakeExtension): number {
  return extension.log.calls.filter((call) => call.method === 'fetchItem').length;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function finishedLogs(started: { readonly logger: CollectingLogger }) {
  return entriesFor(started.logger.entries, 'source page refresh finished');
}

async function waitForFinished(
  started: { readonly logger: CollectingLogger },
  count: number,
): Promise<void> {
  await waitFor(
    () => finishedLogs(started).length >= count,
    `${count} source page refresh finished log(s)`,
  );
}

interface ScenarioOptions {
  readonly items: readonly FakeItem[];
  readonly availability?: (
    id: SiloItemId,
  ) => ItemAvailability<FakeItem> | Promise<ItemAvailability<FakeItem>>;
  readonly capabilities?: Capabilities;
  readonly transport?: ScriptedTransport;
}

async function startScenario(t: TestContext, options: ScenarioOptions) {
  const extension = fakeExtension({
    id: 'fake',
    items: options.items,
    ...(options.availability === undefined ? {} : { availability: options.availability }),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
  });
  const fixture = runningService(t, {
    prefix: 'luigi-source-refresh-',
    dormant: true,
    extension,
    service: {
      mintOpaqueId: countingIds('opaque'),
      ...(options.transport === undefined ? {} : { transport: options.transport }),
    },
  });
  const started = await fixture.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const poll = await started.service.pipeline.recordPoll(account.id);
  assert.equal(poll.created, options.items.length);
  const interaction = await started.service.repository.findInteractionBySiloItem(
    account.id,
    options.items[0]!.id,
  );
  assert.ok(interaction !== undefined);
  const page = await started.service.repository.findSourcePageByInteraction(interaction.id);
  assert.ok(page !== undefined);
  return { fixture, started, extension, account, interaction, page };
}

interface DeliverySnapshot {
  readonly target: string;
  readonly body: string | undefined;
  readonly targetUrls: readonly string[];
}

class ObservingTransport extends ScriptedTransport {
  readonly snapshots: DeliverySnapshot[] = [];
  inspect: (request: DeliveryRequest) => Promise<DeliverySnapshot> = async (request) => ({
    target: request.target,
    body: undefined,
    targetUrls: [],
  });

  override async deliver(request: DeliveryRequest, ctx: DeliveryContext): Promise<DeliveryOutcome> {
    this.snapshots.push(await this.inspect(request));
    return super.deliver(request, ctx);
  }
}

class RediscoveryTransport extends ScriptedTransport {
  readonly rediscover: (boolean | undefined)[] = [];

  override async deliver(request: DeliveryRequest, ctx: DeliveryContext): Promise<DeliveryOutcome> {
    this.rediscover.push(ctx.rediscover);
    return super.deliver(request, ctx);
  }
}

test('a live source page answers from its stored snapshot while fetchItem is pending, then applies an edit and re-notifies every existing target including a removed link', async (t) => {
  const pending = deferred<ItemAvailability<FakeItem>>();
  let calls = 0;
  const original = mention(
    'mention-1',
    [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
    'Original body.',
  );
  const edited = mention('mention-1', [link(`${OWN}/post/1`)], 'Edited in the background.');
  const extension = fakeExtension({
    id: 'fake',
    items: [original],
    availability: () => {
      calls += 1;
      return pending.promise;
    },
  });
  const fixture = runningService(t, {
    prefix: 'luigi-source-refresh-',
    dormant: true,
    extension,
    service: { mintOpaqueId: countingIds('opaque') },
  });
  const started = await fixture.start();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const poll = await started.service.pipeline.recordPoll(account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const interaction = await started.service.repository.findInteractionBySiloItem(
    account.id,
    'mention-1',
  );
  assert.ok(interaction !== undefined);
  assert.equal(started.transport.requests.length, 2);
  const beforeTargets = await started.service.repository.listTargets(page.id);

  extension.setItems([edited]);
  const url = `${started.base}/i/${page.opaqueId}`;
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes('Original body.'), 'the stored snapshot answers the request');
  assert.ok(html.includes(`${OWN}/post/2`), 'the pending edit is not applied to this response');
  assert.equal(response.headers.get('etag'), sourcePageEtag(html));
  await waitFor(() => calls === 1, 'the background refresh to call fetchItem');
  assert.equal(started.transport.requests.length, 2, 'a pending refresh delivers nothing yet');
  started.clock.advance(1_250);
  pending.resolve({ kind: 'ok', item: edited });
  await waitForFinished(started, 1);
  await waitFor(() => started.transport.requests.length === 4, 'the edit re-notification deliveries');

  const afterTargets = await started.service.repository.listTargets(page.id);
  assert.equal(afterTargets.length, 2, 'the removed target row survives');
  for (const before of beforeTargets) {
    const after = afterTargets.find((target) => target.id === before.id);
    assert.ok(after !== undefined);
    assert.equal(after.attempts, 2);
    assert.equal(after.state, 'sent');
    assert.equal(
      started.transport.requests.filter((request) => request.target === before.targetUrl).length,
      2,
      `${before.targetUrl} was notified again`,
    );
  }

  const startedLog = entriesFor(started.logger.entries, 'source page refresh started')[0];
  assert.ok(startedLog !== undefined);
  const startedFields = fields(startedLog);
  assert.deepEqual(
    {
      opaqueId: startedFields['opaqueId'],
      interactionId: startedFields['interactionId'],
    },
    { opaqueId: page.opaqueId, interactionId: interaction.id },
  );
  const finished = finishedLogs(started)[0];
  assert.ok(finished !== undefined);
  const finishedFields = fields(finished);
  assert.deepEqual(
    {
      opaqueId: finishedFields['opaqueId'],
      interactionId: finishedFields['interactionId'],
      outcome: finishedFields['outcome'],
      durationMs: finishedFields['durationMs'],
    },
    {
      opaqueId: page.opaqueId,
      interactionId: interaction.id,
      outcome: 'ok',
      durationMs: 1_250,
    },
  );
  assert.equal(Object.hasOwn(finishedFields, 'error'), false);

  const next = await fetch(url);
  assert.equal(next.status, 200);
  const nextHtml = await next.text();
  assert.ok(nextHtml.includes('Edited in the background.'));
  assert.ok(nextHtml.includes(`${OWN}/post/1`));
  assert.equal(nextHtml.includes(`${OWN}/post/2`), false, 'the removed link is no longer rendered');
  assert.notEqual(next.headers.get('etag'), response.headers.get('etag'));
});

test('an edit that adds a target creates and delivers the new target while re-notifying the existing one', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Before the new target.');
  const edited = mention(
    'mention-1',
    [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
    'Now also links post/2.',
  );
  const scenario = await startScenario(t, { items: [original] });
  const { started, extension, page } = scenario;
  assert.equal(started.transport.requests.length, 1);
  extension.setItems([edited]);

  const url = `${started.base}/i/${page.opaqueId}`;
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal((await first.text()).includes(`${OWN}/post/2`), false);
  await waitForFinished(started, 1);
  await waitFor(() => started.transport.requests.length === 3, 'both targets delivered once');

  const targets = await started.service.repository.listTargets(page.id);
  assert.deepEqual(
    targets
      .map((target) => [target.targetUrl, target.state, target.attempts])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    [
      [`${OWN}/post/1`, 'sent', 2],
      [`${OWN}/post/2`, 'sent', 1],
    ],
  );
  assert.equal(
    started.transport.requests.filter((request) => request.target === `${OWN}/post/2`).length,
    1,
  );

  const next = await fetch(url);
  assert.equal(next.status, 200);
  const html = await next.text();
  assert.ok(html.includes(`${OWN}/post/1`));
  assert.ok(html.includes(`${OWN}/post/2`));
  const finished = finishedLogs(started)[0];
  assert.ok(finished !== undefined);
  assert.equal(fields(finished)['outcome'], 'ok');
});

test('a profile-only refresh updates page bytes and ETag without staging redelivery', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Same body.');
  const scenario = await startScenario(t, { items: [original] });
  const { started, extension, page } = scenario;
  const url = `${started.base}/i/${page.opaqueId}`;

  const first = await fetch(url);
  assert.equal(first.status, 200);
  const beforeHtml = await first.text();
  const beforeEtag = first.headers.get('etag');
  await waitForFinished(started, 1);
  assert.equal(started.transport.requests.length, 1);

  extension.setItems([
    mention('mention-1', [link(`${OWN}/post/1`)], 'Same body.', RENAMED_PROFILE),
  ]);
  const triggered = await fetch(url);
  assert.equal(triggered.status, 200);
  assert.ok((await triggered.text()).includes('Bob B.'), 'the triggering response is the old snapshot');
  await waitForFinished(started, 2);
  await settle();
  assert.equal(started.transport.requests.length, 1, 'a profile-only change delivers nothing');

  const author = await started.service.repository.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.equal(author?.displayName, 'Bobby');
  assert.equal(author?.handle, '@bobby@fake.example');
  assert.equal(author?.profileUrl, 'https://fake.example/@bobby');

  const next = await fetch(url);
  assert.equal(next.status, 200);
  const afterHtml = await next.text();
  const afterEtag = next.headers.get('etag');
  assert.notEqual(afterHtml, beforeHtml);
  assert.notEqual(afterEtag, beforeEtag);
  assert.ok(afterHtml.includes('Bobby'));
  assert.equal(afterHtml.includes('Bob B.'), false);
  const secondFinished = finishedLogs(started)[1];
  assert.ok(secondFinished !== undefined);
  assert.equal(fields(secondFinished)['outcome'], 'ok');
});

test('a deleted refresh result tombstones the page at the same URL on the next request and re-delivers every target with endpoint rediscovery', async (t) => {
  const transport = new RediscoveryTransport();
  const original = mention(
    'mention-1',
    [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
    'Still live when requested.',
  );
  const scenario = await startScenario(t, { items: [original], transport });
  const { started, extension, page, interaction } = scenario;
  assert.equal(started.transport.requests.length, 2);
  assert.deepEqual(transport.rediscover, [false, false]);

  extension.setItems([]);
  const url = `${started.base}/i/${page.opaqueId}`;
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.ok((await first.text()).includes('Still live when requested.'));
  await waitForFinished(started, 1);
  await waitFor(() => started.transport.requests.length === 4, 'deletion redeliveries');

  const storedPage = await started.service.repository.getSourcePage(page.id);
  assert.equal(storedPage?.state, 'tombstone');
  assert.equal(storedPage?.opaqueId, page.opaqueId);
  const targetsAfter = await started.service.repository.listTargets(page.id);
  assert.equal(targetsAfter.length, 2);
  for (const target of targetsAfter) {
    assert.equal(target.attempts, 2);
    assert.equal(target.state, 'sent');
    assert.equal(
      started.transport.requests.filter((request) => request.target === target.targetUrl).length,
      2,
    );
  }
  assert.deepEqual(
    transport.rediscover.slice(2),
    [true, true],
    'every re-notification asks the receiver to rediscover its endpoint',
  );

  const finished = finishedLogs(started)[0];
  assert.ok(finished !== undefined);
  const finishedFields = fields(finished);
  assert.equal(finishedFields['outcome'], 'deleted');
  assert.equal(finishedFields['opaqueId'], page.opaqueId);
  assert.equal(finishedFields['interactionId'], interaction.id);
  assert.equal(typeof finishedFields['durationMs'], 'number');

  const gone = await fetch(url, { redirect: 'manual' });
  assert.equal(gone.status, 410);
  assert.equal(gone.headers.get('location'), null);
  const goneHtml = await gone.text();
  assert.ok(goneHtml.includes('deleted on the application'));

  const callsBeforeTombstoneRequest = fetchItemCalls(extension);
  const again = await fetch(url);
  assert.equal(again.status, 410);
  await settle();
  assert.equal(
    fetchItemCalls(extension),
    callsBeforeTombstoneRequest,
    'a tombstone request enqueues nothing',
  );
});

test('unavailable and thrown refresh results keep the live snapshot untouched, notify nobody, and log their outcomes', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Keep this snapshot.');
  let outcome: 'ok' | 'unavailable' | 'thrown' = 'ok';
  const scenario = await startScenario(t, {
    items: [original],
    availability: async () => {
      if (outcome === 'thrown') throw new Error('silo exploded');
      if (outcome === 'unavailable') return { kind: 'unavailable' };
      return { kind: 'ok', item: original };
    },
  });
  const { started, page, interaction } = scenario;
  const url = `${started.base}/i/${page.opaqueId}`;

  const baseline = await fetch(url);
  assert.equal(baseline.status, 200);
  const baselineHtml = await baseline.text();
  const baselineEtag = baseline.headers.get('etag');
  await waitForFinished(started, 1);
  const baselineInteraction = await started.service.repository.getInteraction(interaction.id);
  const baselinePage = await started.service.repository.getSourcePage(page.id);
  const baselineTargets = await started.service.repository.listTargets(page.id);
  const baselineAuthor = await started.service.repository.findAuthorByNativeId('fake', BOB_NATIVE);
  assert.ok(baselineInteraction !== undefined && baselinePage !== undefined && baselineAuthor !== undefined);
  assert.equal(started.transport.requests.length, 1);

  outcome = 'unavailable';
  const unavailable = await fetch(url);
  assert.equal(unavailable.status, 200, 'a live page never answers 503');
  assert.equal(await unavailable.text(), baselineHtml);
  assert.equal(unavailable.headers.get('etag'), baselineEtag);
  await waitForFinished(started, 2);
  assert.deepEqual(await started.service.repository.getInteraction(interaction.id), baselineInteraction);
  assert.deepEqual(await started.service.repository.getSourcePage(page.id), baselinePage);
  assert.deepEqual(await started.service.repository.listTargets(page.id), baselineTargets);
  assert.deepEqual(await started.service.repository.findAuthorByNativeId('fake', BOB_NATIVE), baselineAuthor);
  assert.equal(started.transport.requests.length, 1, 'unavailable notifies nobody');

  outcome = 'thrown';
  const failed = await fetch(url);
  assert.equal(failed.status, 200, 'a thrown refresh never fails the HTTP response');
  assert.equal(await failed.text(), baselineHtml);
  await waitForFinished(started, 3);
  assert.deepEqual(await started.service.repository.getInteraction(interaction.id), baselineInteraction);
  assert.deepEqual(await started.service.repository.getSourcePage(page.id), baselinePage);
  assert.deepEqual(await started.service.repository.listTargets(page.id), baselineTargets);
  assert.deepEqual(await started.service.repository.findAuthorByNativeId('fake', BOB_NATIVE), baselineAuthor);
  assert.equal(started.transport.requests.length, 1, 'a thrown refresh notifies nobody');

  const finished = finishedLogs(started).map((entry) => fields(entry));
  assert.deepEqual(
    finished.map((entry) => entry['outcome']),
    ['ok', 'unavailable', 'failed'],
  );
  const unavailableEntry = finished[1]!;
  assert.equal(Object.hasOwn(unavailableEntry, 'error'), false);
  const failedEntry = finished[2]!;
  assert.equal(failedEntry['error'], 'silo exploded');
  for (const entry of finished) {
    assert.equal(entry['opaqueId'], page.opaqueId);
    assert.equal(entry['interactionId'], interaction.id);
    assert.equal(typeof entry['durationMs'], 'number');
  }

  const stillLive = await fetch(url);
  assert.equal(stillLive.status, 200);
  assert.equal(await stillLive.text(), baselineHtml);
});

test('304 conditional requests, HEAD requests and following the admin source-page link each enqueue a refresh', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Revalidated snapshot.');
  const scenario = await startScenario(t, { items: [original] });
  const { started, extension, page, interaction } = scenario;
  const url = `${started.base}/i/${page.opaqueId}`;

  const first = await fetch(url);
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag') ?? '';
  await first.text();
  await waitForFinished(started, 1);
  assert.equal(fetchItemCalls(extension), 1);

  const conditional = await fetch(url, { headers: { 'if-none-match': etag } });
  assert.equal(conditional.status, 304);
  assert.equal(await conditional.text(), '');
  await waitForFinished(started, 2);
  assert.equal(fetchItemCalls(extension), 2, 'a 304 still enqueues a refresh');

  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  await waitForFinished(started, 3);
  assert.equal(fetchItemCalls(extension), 3, 'a HEAD still enqueues a refresh');

  const detail = await fetch(
    `${started.base}/admin/interactions/${encodeURIComponent(interaction.id)}`,
    { headers: { cookie: started.cookie } },
  );
  assert.equal(detail.status, 200);
  const detailHtml = await detail.text();
  assert.equal(fetchItemCalls(extension), 3, 'rendering the admin detail itself enqueues nothing');
  const href = /<p class="source-page">[\s\S]*?<a href="([^"]+)"/.exec(detailHtml)?.[1];
  assert.ok(href !== undefined, 'the admin detail links to the source page');
  const visited = await fetch(`${started.base}${href}`);
  assert.equal(visited.status, 200);
  assert.ok((await visited.text()).includes('Revalidated snapshot.'));
  await waitForFinished(started, 4);
  assert.equal(fetchItemCalls(extension), 4, 'the admin link visit enqueues a refresh');
});

test('unsupported extensions, unknown pages, tombstones, disconnected, disabled and credential-error accounts enqueue nothing', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Unchanged snapshot.');

  // An extension that does not declare single-item fetch.
  const unsupported = await startScenario(t, {
    items: [original],
    capabilities: {
      canEnumerateReactions: true,
      canBackfillHistory: true,
      supportsSingleItemFetch: false,
    },
  });
  const unsupportedResponse = await fetch(`${unsupported.started.base}/i/${unsupported.page.opaqueId}`);
  assert.equal(unsupportedResponse.status, 200);
  assert.ok((await unsupportedResponse.text()).includes('Unchanged snapshot.'));
  const unknown = await fetch(`${unsupported.started.base}/i/no-such-page`);
  assert.equal(unknown.status, 404);
  await settle();
  assert.equal(fetchItemCalls(unsupported.extension), 0);
  assert.deepEqual(entriesFor(unsupported.started.logger.entries, 'source page refresh started'), []);

  // A tombstone stays 410 and never refreshes.
  const tombstonedScenario = await startScenario(t, { items: [original] });
  await tombstonedScenario.started.service.repository.updateSourcePage({
    ...tombstonedScenario.page,
    state: 'tombstone',
  });
  const tombstoneResponse = await fetch(
    `${tombstonedScenario.started.base}/i/${tombstonedScenario.page.opaqueId}`,
  );
  assert.equal(tombstoneResponse.status, 410);
  await tombstoneResponse.text();
  await settle();
  assert.equal(fetchItemCalls(tombstonedScenario.extension), 0);
  assert.deepEqual(entriesFor(tombstonedScenario.started.logger.entries, 'source page refresh started'), []);

  // Each account gate on its own running service keeps its stored snapshot.
  for (const gate of ['disconnected', 'disabled', 'credential-error'] as const) {
    const scenario = await startScenario(t, { items: [original] });
    const { started, extension, account, page } = scenario;
    if (gate === 'disconnected') {
      await started.service.pipeline.disconnectAccount(account.id);
    } else {
      const latest = await started.service.repository.getSiloAccount(account.id);
      assert.ok(latest !== undefined);
      await started.service.repository.updateSiloAccount(
        gate === 'disabled'
          ? { ...latest, disabledAt: started.clock.now() }
          : { ...latest, credentialError: 'stored credential cannot be decrypted' },
      );
    }
    const response = await fetch(`${started.base}/i/${page.opaqueId}`);
    assert.equal(response.status, 200, gate);
    assert.ok((await response.text()).includes('Unchanged snapshot.'), gate);
    await settle();
    assert.equal(fetchItemCalls(extension), 0, `${gate} enqueues nothing`);
    assert.deepEqual(
      entriesFor(started.logger.entries, 'source page refresh started'),
      [],
      `${gate} logs no refresh`,
    );
  }
});

test('concurrent requests for one interaction call fetchItem once, and advancing time without a request starts no refresh', async (t) => {
  const pending = deferred<ItemAvailability<FakeItem>>();
  let calls = 0;
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Coalesced snapshot.');
  const scenario = await startScenario(t, {
    items: [original],
    availability: () => {
      calls += 1;
      return pending.promise;
    },
  });
  const { started, page } = scenario;
  const url = `${started.base}/i/${page.opaqueId}`;

  started.clock.advance(60 * 60 * 1_000);
  await settle();
  assert.equal(calls, 0, 'no timer starts a refresh without a request');

  const responses = await Promise.all(Array.from({ length: 4 }, () => fetch(url)));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes('Coalesced snapshot.'));
  }
  await waitFor(() => calls === 1, 'the coalesced background refresh');
  const duringFlight = await fetch(url);
  assert.equal(duringFlight.status, 200);
  await duringFlight.text();
  await settle();
  assert.equal(calls, 1, 'requests while one refresh is pending or running coalesce onto it');
  assert.equal(entriesFor(started.logger.entries, 'source page refresh started').length, 1);

  pending.resolve({ kind: 'ok', item: original });
  await waitForFinished(started, 1);
  assert.equal(calls, 1);
});

test('the updated snapshot and its complete target batch are persisted before the pending-delivery path is asked to deliver', async (t) => {
  const transport = new ObservingTransport();
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Before persistence check.');
  const edited = mention(
    'mention-1',
    [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
    'After persistence check.',
  );
  const scenario = await startScenario(t, { items: [original], transport });
  const { started, extension, page } = scenario;
  assert.equal(transport.snapshots.length, 1);

  transport.inspect = async (request) => {
    const account = (await started.service.repository.listSiloAccounts())[0]!;
    const interaction = await started.service.repository.findInteractionBySiloItem(
      account.id,
      'mention-1',
    );
    const storedPage = await started.service.repository.findSourcePageByInteraction(
      interaction?.id ?? '',
    );
    const targets = storedPage === undefined
      ? []
      : await started.service.repository.listTargets(storedPage.id);
    return {
      target: request.target,
      body: interaction?.body,
      targetUrls: targets.map((target) => target.targetUrl).sort(),
    };
  };

  extension.setItems([edited]);
  const response = await fetch(`${started.base}/i/${page.opaqueId}`);
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes('Before persistence check.'));
  await waitForFinished(started, 1);
  await waitFor(() => transport.snapshots.length === 3, 'both refresh deliveries');

  const refreshDeliveries = transport.snapshots.slice(1);
  assert.deepEqual(
    refreshDeliveries.map((snapshot) => snapshot.target).sort(),
    [`${OWN}/post/1`, `${OWN}/post/2`],
  );
  for (const snapshot of refreshDeliveries) {
    assert.equal(snapshot.body, 'After persistence check.', 'the new interaction was persisted first');
    assert.deepEqual(
      snapshot.targetUrls,
      [`${OWN}/post/1`, `${OWN}/post/2`],
      'the whole target batch existed before any delivery was requested',
    );
  }
});

test('refreshes add no admin state or task row', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'No new surface.');
  const scenario = await startScenario(t, { items: [original] });
  const { started, page, interaction } = scenario;
  await fetch(`${started.base}/i/${page.opaqueId}`);
  await waitForFinished(started, 1);

  const detail = await fetch(
    `${started.base}/admin/interactions/${encodeURIComponent(interaction.id)}`,
    { headers: { cookie: started.cookie } },
  );
  assert.equal(detail.status, 200);
  const detailHtml = await detail.text();
  assert.equal(detailHtml.toLowerCase().includes('source page refresh'), false);
  assert.ok(detailHtml.includes('/i/'));

  const tasks = await fetch(`${started.base}/admin/api/tasks`, {
    headers: { authorization: 'Bearer management-secret' },
  });
  assert.equal(tasks.status, 200);
  const body = (await tasks.json()) as { tasks: { id: string }[] };
  assert.deepEqual(
    body.tasks.map((task) => task.id).sort(),
    ['author-refresh', 'avatars', 'delivery', 'discovery', 'poll'],
  );
  const tasksPage = await fetch(`${started.base}/admin/tasks`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(tasksPage.status, 200);
  assert.equal((await tasksPage.text()).toLowerCase().includes('source page refresh'), false);
  const refreshView = await fetch(`${started.base}/admin/source-page-refresh`, {
    headers: { cookie: started.cookie },
  });
  assert.equal(refreshView.status, 404);
});
