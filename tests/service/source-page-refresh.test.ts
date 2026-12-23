import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type {
  AuthorProfile,
  Capabilities,
  ExtensionContext,
  ItemAvailability,
  SiloItemId,
} from '../../src/extension/interface.ts';
import type { DeliveryContext, DeliveryOutcome, DeliveryRequest } from '../../src/delivery/transport.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import type { FakeExtension, FakeItem } from '../support/doubles/fake-extension.ts';
import { countingIds, item, link } from '../support/harness/harness.ts';
import { runningService } from '../support/harness/running-service.ts';
import {
  CollectingLogger,
  ScriptedTransport,
  deferred,
  entriesFor,
  fields,
  settle,
  type Deferred,
} from '../support/doubles/test-doubles.ts';
import { sourcePageEtag } from '../../src/core/source-page.ts';

/**
 * Ticket 25 at the running-service seam: live source pages answer from their
 * stored snapshot over real loopback HTTP, then a background source page
 * refresh applies the existing single-item lifecycle rules.
 */

const OWN = 'https://own.example';
const BOB_NATIVE = 'bob-native';
/** The ticket #26 contract: a finished refresh suppresses the next one for 10 minutes. */
const TEN_MINUTES_MS = 10 * 60 * 1_000;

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

/** A failure deadline for an awaited step, so a blocked response fails instead of hanging. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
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
    ctx: ExtensionContext,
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
  // The ticket #26 TTL has passed since the first refresh finished.
  started.clock.advance(TEN_MINUTES_MS);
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
  // The ticket #26 TTL has passed since the baseline refresh finished.
  started.clock.advance(TEN_MINUTES_MS);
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
  // The unavailable refresh also started the TTL; wait it out before retrying.
  started.clock.advance(TEN_MINUTES_MS);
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

  started.clock.advance(TEN_MINUTES_MS);
  const conditional = await fetch(url, { headers: { 'if-none-match': etag } });
  assert.equal(conditional.status, 304);
  assert.equal(await conditional.text(), '');
  await waitForFinished(started, 2);
  assert.equal(fetchItemCalls(extension), 2, 'a 304 still enqueues a refresh');

  started.clock.advance(TEN_MINUTES_MS);
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  await waitForFinished(started, 3);
  assert.equal(fetchItemCalls(extension), 3, 'a HEAD still enqueues a refresh');

  const detail = await fetch(
    `${started.base}/admin/api/interactions/${encodeURIComponent(interaction.id)}`,
    { headers: { cookie: started.cookie } },
  );
  assert.equal(detail.status, 200);
  const detailResource = (await detail.json()) as {
    readonly sourcePage: { readonly localPath: string } | null;
  };
  assert.equal(fetchItemCalls(extension), 3, 'rendering the admin detail itself enqueues nothing');
  const href = detailResource.sourcePage?.localPath;
  assert.ok(href !== undefined, 'the admin detail links to the source page');
  started.clock.advance(TEN_MINUTES_MS);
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
    tombstoneCause: 'silo-deleted',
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

  // No timer or periodic pass exists: once the TTL has passed, only a request
  // can enqueue the next refresh.
  started.clock.advance(60 * 60 * 1_000);
  await settle();
  assert.equal(calls, 1, 'advancing time with no request starts no refresh');
  assert.equal(entriesFor(started.logger.entries, 'source page refresh started').length, 1);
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
    `${started.base}/admin/api/interactions/${encodeURIComponent(interaction.id)}`,
    { headers: { cookie: started.cookie } },
  );
  assert.equal(detail.status, 200);
  const detailResource = (await detail.json()) as {
    readonly sourcePage: { readonly localPath: string } | null;
  };
  assert.equal(JSON.stringify(detailResource).toLowerCase().includes('source page refresh'), false);
  assert.ok(detailResource.sourcePage?.localPath.startsWith('/i/'));

  const tasks = await fetch(`${started.base}/admin/api/tasks`, {
    headers: { authorization: 'Bearer management-secret' },
  });
  assert.equal(tasks.status, 200);
  const body = (await tasks.json()) as { items: { id: string }[] };
  assert.deepEqual(
    body.items.map((task) => task.id).sort(),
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

test('within 10 minutes of the last finished refresh, GET and HEAD return the snapshot and enqueue nothing; at the boundary the next eligible request enqueues while still returning the snapshot', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Inside the TTL.');
  const edited = mention('mention-1', [link(`${OWN}/post/1`)], 'Edited after the TTL.');
  const scenario = await startScenario(t, { items: [original] });
  const { started, extension, page } = scenario;
  const url = `${started.base}/i/${page.opaqueId}`;

  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.ok((await first.text()).includes('Inside the TTL.'));
  await waitForFinished(started, 1);
  assert.equal(fetchItemCalls(extension), 1);
  const firstFinishedAt = started.clock.now().getTime();

  extension.setItems([edited]);
  started.clock.advance(TEN_MINUTES_MS - 1);
  const inside = await fetch(url);
  assert.equal(inside.status, 200);
  const insideHtml = await inside.text();
  assert.ok(insideHtml.includes('Inside the TTL.'), 'inside the TTL the stored snapshot answers');
  assert.equal(insideHtml.includes('Edited after the TTL.'), false);
  await settle();
  assert.equal(fetchItemCalls(extension), 1, 'GET inside the TTL enqueues nothing');
  assert.equal(finishedLogs(started).length, 1);

  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  await settle();
  assert.equal(fetchItemCalls(extension), 1, 'HEAD inside the TTL enqueues nothing');
  assert.equal(finishedLogs(started).length, 1);

  started.clock.advance(1);
  assert.equal(
    started.clock.now().getTime() - firstFinishedAt,
    TEN_MINUTES_MS,
    'the clock is exactly at the 10 minute boundary',
  );
  const boundary = await fetch(url);
  assert.equal(boundary.status, 200);
  assert.ok(
    (await boundary.text()).includes('Inside the TTL.'),
    'the triggering request still answers the stored snapshot',
  );
  await waitForFinished(started, 2);
  assert.equal(fetchItemCalls(extension), 2, 'at the TTL boundary the next eligible request enqueues');

  const after = await fetch(url);
  assert.equal(after.status, 200);
  assert.ok((await after.text()).includes('Edited after the TTL.'));
  await settle();
  assert.equal(fetchItemCalls(extension), 2, 'a request inside the next TTL reuses the refreshed snapshot');
});

test('a refresh that ends unavailable or throws starts the TTL, and a poll observation does not reset it', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Kept through failure.');
  let answer: () => ItemAvailability<FakeItem> | Promise<ItemAvailability<FakeItem>> = () => ({
    kind: 'unavailable',
  });
  let calls = 0;
  const scenario = await startScenario(t, {
    items: [original],
    availability: () => {
      calls += 1;
      return answer();
    },
  });
  const { started, account, page } = scenario;
  const url = `${started.base}/i/${page.opaqueId}`;

  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.ok((await first.text()).includes('Kept through failure.'));
  await waitForFinished(started, 1);
  assert.equal(calls, 1);
  assert.equal(fields(finishedLogs(started)[0]!).outcome, 'unavailable');
  const firstFinishedAt = started.clock.now().getTime();

  // A fresh poll observation while the TTL is running does not move its start.
  started.clock.advance(6 * 60 * 1_000);
  const observed = await started.service.pipeline.recordPoll(account.id);
  assert.equal(observed.created, 0);
  await settle();
  assert.equal(calls, 1, 'a poll observation does not fetch the item again');

  started.clock.advance(4 * 60 * 1_000 - 1);
  const inside = await fetch(url);
  assert.equal(inside.status, 200);
  assert.ok((await inside.text()).includes('Kept through failure.'));
  await settle();
  assert.equal(calls, 1, 'still inside the TTL measured from the refresh finish');
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  await head.text();
  await settle();
  assert.equal(calls, 1, 'a HEAD after the poll still enqueues nothing');

  // Exactly 10 minutes after the unavailable refresh finished; this one throws.
  answer = () => {
    throw new Error('silo unreachable');
  };
  started.clock.advance(1);
  assert.equal(
    started.clock.now().getTime() - firstFinishedAt,
    TEN_MINUTES_MS,
    'the poll did not reset the TTL start',
  );
  const boundary = await fetch(url);
  assert.equal(boundary.status, 200);
  assert.ok((await boundary.text()).includes('Kept through failure.'));
  await waitForFinished(started, 2);
  assert.equal(calls, 2);
  const failedFields = fields(finishedLogs(started)[1]!);
  assert.equal(failedFields.outcome, 'failed');
  assert.equal(failedFields.error, 'silo unreachable');
  const secondFinishedAt = started.clock.now().getTime();

  started.clock.advance(TEN_MINUTES_MS - 1);
  const afterFailure = await fetch(url);
  assert.equal(afterFailure.status, 200);
  assert.ok((await afterFailure.text()).includes('Kept through failure.'));
  await settle();
  assert.equal(calls, 2, 'a thrown refresh starts the TTL too');
  assert.equal(started.clock.now().getTime() - secondFinishedAt, TEN_MINUTES_MS - 1);

  // Past the TTL the next eligible request enqueues again and succeeds.
  answer = () => ({ kind: 'ok', item: original });
  started.clock.advance(1);
  const retried = await fetch(url);
  assert.equal(retried.status, 200);
  await waitForFinished(started, 3);
  assert.equal(calls, 3);
  assert.equal(fields(finishedLogs(started)[2]!).outcome, 'ok');
  await settle();
  assert.equal(started.transport.requests.length, 1, 'none of the failures notified anybody');
});

test('at most two refreshes run at once; further interactions wait in memory in queue order while their HTTP responses stay immediate', async (t) => {
  const ids = ['mention-1', 'mention-2', 'mention-3', 'mention-4'];
  const items = ids.map((id) => mention(id, [link(`${OWN}/post/1`)], `Body ${id}`));
  const gates = new Map<string, Deferred<ItemAvailability<FakeItem>>>();
  for (const id of ids) gates.set(id, deferred());
  const calls: string[] = [];
  const scenario = await startScenario(t, {
    items,
    availability: (id) => {
      calls.push(id);
      return gates.get(id)!.promise;
    },
  });
  const { started, account } = scenario;
  const pageFor = async (id: string) => {
    const interaction = await started.service.repository.findInteractionBySiloItem(account.id, id);
    assert.ok(interaction !== undefined);
    const page = await started.service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    return page;
  };
  const pages = new Map<string, string>();
  for (const id of ids) {
    const page = await pageFor(id);
    pages.set(id, `${started.base}/i/${page.opaqueId}`);
  }
  assert.equal(started.transport.requests.length, 4);

  for (const id of ids) {
    const response = await within(
      fetch(pages.get(id)!),
      3_000,
      `the ${id} snapshot response while its refresh is pending`,
    );
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(`Body ${id}`));
  }
  await waitFor(() => calls.length >= 2, 'two refreshes to start');
  await settle();
  assert.deepEqual(calls, ['mention-1', 'mention-2'], 'only two refreshes run at once');
  assert.equal(finishedLogs(started).length, 0);
  assert.equal(started.transport.requests.length, 4, 'pending refreshes deliver nothing');

  // A request for a running interaction coalesces, and one for a waiting
  // interaction answers from the snapshot without enqueueing a second copy.
  for (const id of ['mention-1', 'mention-3']) {
    const extra = await within(fetch(pages.get(id)!), 3_000, `the extra ${id} snapshot response`);
    assert.equal(extra.status, 200);
    assert.ok((await extra.text()).includes(`Body ${id}`));
  }
  await settle();
  assert.deepEqual(calls, ['mention-1', 'mention-2'], 'extra requests add no fetchItem calls');

  // Freeing a slot starts the first waiting interaction, preserving queue order.
  gates.get('mention-2')!.resolve({ kind: 'ok', item: items[1]! });
  await waitForFinished(started, 1);
  await waitFor(() => calls.length >= 3, 'mention-3 to start after a slot frees');
  await settle();
  assert.deepEqual(calls, ['mention-1', 'mention-2', 'mention-3']);

  // Freeing another slot starts the remaining waiting interaction.
  gates.get('mention-1')!.resolve({ kind: 'ok', item: items[0]! });
  await waitForFinished(started, 2);
  await waitFor(() => calls.length >= 4, 'mention-4 to start after a slot frees');
  await settle();
  assert.deepEqual(calls, ['mention-1', 'mention-2', 'mention-3', 'mention-4']);

  gates.get('mention-3')!.resolve({ kind: 'ok', item: items[2]! });
  gates.get('mention-4')!.resolve({ kind: 'ok', item: items[3]! });
  await waitForFinished(started, 4);
  await settle();
  assert.equal(finishedLogs(started).length, 4);
  assert.equal(started.transport.requests.length, 4, 'unchanged refreshes deliver nothing');
});

test('a fresh process over the same data directory refreshes on its first eligible request', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Before the restart.');
  const edited = mention('mention-1', [link(`${OWN}/post/1`)], 'Edited while the process was gone.');
  const firstExtension = fakeExtension({ id: 'fake', items: [original] });
  const fixture = runningService(t, {
    prefix: 'luigi-source-refresh-',
    dormant: true,
    service: { mintOpaqueId: countingIds('opaque') },
  });
  const first = await fixture.start({ extension: firstExtension });
  const account = await first.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const poll = await first.service.pipeline.recordPoll(account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  const persistedUrl = `${first.base}/i/${page.opaqueId}`;
  const served = await fetch(persistedUrl);
  assert.equal(served.status, 200);
  assert.ok((await served.text()).includes('Before the restart.'));
  await waitForFinished(first, 1);
  assert.equal(fetchItemCalls(firstExtension), 1);
  // Keep the account's ordinary poll out of the way, so the only silo read
  // the second process can make is the source page refresh under test.
  const storedAccount = await first.service.repository.getSiloAccount(account.id);
  assert.ok(storedAccount !== undefined);
  await first.service.repository.updateSiloAccount({
    ...storedAccount,
    nextPollAt: new Date(first.clock.now().getTime() + 24 * 60 * 60 * 1_000),
  });
  // The old process's TTL is still fresh; the new process starts at the same
  // clock instant with no in-memory state from the old one.
  await first.service.stop();

  const secondExtension = fakeExtension({ id: 'fake', items: [edited] });
  const second = await fixture.start({ extension: secondExtension });
  assert.equal(fetchItemCalls(secondExtension), 0, 'startup itself refreshes nothing');
  const firstInSecond = await fetch(`${second.base}/i/${page.opaqueId}`);
  assert.equal(firstInSecond.status, 200);
  const firstInSecondHtml = await firstInSecond.text();
  assert.ok(firstInSecondHtml.includes('Before the restart.'), 'the stored snapshot answers');
  await waitForFinished(second, 1);
  assert.equal(fetchItemCalls(secondExtension), 1, 'the fresh process refreshes on its first eligible request');
  const next = await fetch(`${second.base}/i/${page.opaqueId}`);
  assert.equal(next.status, 200);
  assert.ok((await next.text()).includes('Edited while the process was gone.'));
});

test('stopping the service cancels pending and in-flight refreshes without blocking; a later process can enqueue on its first eligible request', async (t) => {
  const ids = ['mention-1', 'mention-2', 'mention-3'];
  const originals = ids.map((id) => mention(id, [link(`${OWN}/post/1`)], `Original ${id}`));
  const gates = new Map<string, Deferred<ItemAvailability<FakeItem>>>();
  for (const id of ids) gates.set(id, deferred());
  const signals = new Map<string, AbortSignal>();
  const scenario = await startScenario(t, {
    items: originals,
    availability: (id, ctx) => {
      signals.set(id, ctx.signal);
      return gates.get(id)!.promise;
    },
  });
  const { fixture, started, extension, account } = scenario;
  const pages = new Map<string, { readonly id: string; readonly opaqueId: string }>();
  for (const id of ids) {
    const interaction = await started.service.repository.findInteractionBySiloItem(account.id, id);
    assert.ok(interaction !== undefined);
    const page = await started.service.repository.findSourcePageByInteraction(interaction.id);
    assert.ok(page !== undefined);
    pages.set(id, page);
  }
  for (const id of ids) {
    const response = await within(
      fetch(`${started.base}/i/${pages.get(id)!.opaqueId}`),
      3_000,
      `the ${id} snapshot response while its refresh is pending`,
    );
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(`Original ${id}`));
  }
  await waitFor(() => signals.size === 2, 'two in-flight refresh fetchItem calls');
  await settle();
  assert.deepEqual([...signals.keys()], ['mention-1', 'mention-2'], 'the third interaction waits in memory');
  assert.equal(fetchItemCalls(extension), 2);
  for (const signal of signals.values()) assert.equal(signal.aborted, false);
  assert.equal(started.transport.requests.length, 3, 'only the initial poll deliveries exist so far');
  // Keep the account's ordinary poll out of the way in the later process.
  const storedAccount = await started.service.repository.getSiloAccount(account.id);
  assert.ok(storedAccount !== undefined);
  await started.service.repository.updateSiloAccount({
    ...storedAccount,
    nextPollAt: new Date(started.clock.now().getTime() + 24 * 60 * 60 * 1_000),
  });

  await within(started.service.stop(), 3_000, 'service shutdown with refreshes in flight');
  for (const [id, signal] of signals) {
    assert.equal(signal.aborted, true, `the ${id} refresh was cancelled through its extension context`);
  }
  assert.equal(fetchItemCalls(extension), 2, 'the waiting refresh never called fetchItem');

  // A late result from a cancelled in-flight fetch must not write state, stage
  // delivery, or log a misleading finished outcome.
  const lateEdits = ids.map((id) => mention(id, [link(`${OWN}/post/1`)], `Late edit ${id}`));
  for (const [index, id] of ids.entries()) {
    gates.get(id)!.resolve({ kind: 'ok', item: lateEdits[index]! });
  }
  await settle();
  assert.equal(
    finishedLogs(started).length,
    0,
    'cancelled refreshes log no finished outcome after they resolve late',
  );
  assert.equal(entriesFor(started.logger.entries, 'source page refresh started').length, 2);
  assert.equal(started.transport.requests.length, 3, 'cancelled refreshes stage no delivery');
  assert.equal(fetchItemCalls(extension), 2);

  // A fresh process over the same data directory sees the old snapshot and,
  // with no in-memory state from the stopped process, refreshes on its first
  // eligible request for every interaction, including the one that was
  // waiting at shutdown.
  const secondExtension = fakeExtension({ id: 'fake', items: lateEdits });
  const second = await fixture.start({ extension: secondExtension });
  assert.equal(fetchItemCalls(secondExtension), 0, 'startup itself refreshes nothing');
  for (const [index, id] of ids.entries()) {
    const response = await fetch(`${second.base}/i/${pages.get(id)!.opaqueId}`);
    assert.equal(response.status, 200);
    assert.ok(
      (await response.text()).includes(`Original ${id}`),
      'the cancelled edit never touched stored state',
    );
    await waitFor(
      () => entriesFor(second.logger.entries, 'source page refresh finished').length >= index + 1,
      `the fresh process refresh for ${id}`,
    );
    assert.equal(fetchItemCalls(secondExtension), index + 1);
  }
  await settle();
  assert.equal(fetchItemCalls(secondExtension), 3);
  for (const id of ids) {
    const next = await fetch(`${second.base}/i/${pages.get(id)!.opaqueId}`);
    assert.equal(next.status, 200);
    assert.ok((await next.text()).includes(`Late edit ${id}`));
  }
  assert.equal(finishedLogs(started).length, 0);
  assert.equal(fetchItemCalls(extension), 2, 'the stopped process never fetched again');
});

test('stopping the service while a refresh is about to record halts its write chain, and a fresh process refreshes on its first eligible request', async (t) => {
  const original = mention('mention-1', [link(`${OWN}/post/1`)], 'Before the stop.');
  const edited = mention('mention-1', [link(`${OWN}/post/1`)], 'Edited after the stop.');
  const base = fakeExtension({
    id: 'fake',
    items: [original],
    availability: () => ({ kind: 'ok', item: edited }),
  });
  let armed = false;
  let stopRequested = false;
  let stopping: Promise<void> | undefined;
  let stopService: (() => Promise<void>) | undefined;
  const entered = deferred<void>();
  const extension: FakeExtension = {
    ...base,
    normalize(item, who) {
      if (armed && !stopRequested) {
        stopRequested = true;
        stopping = stopService?.();
        entered.resolve(undefined);
      }
      return base.normalize(item, who);
    },
  };
  const fixture = runningService(t, {
    prefix: 'luigi-source-refresh-',
    dormant: true,
    extension,
    service: { mintOpaqueId: countingIds('opaque') },
  });
  const started = await fixture.start();
  stopService = () => started.service.stop();
  const account = await started.service.pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const poll = await started.service.pipeline.recordPoll(account.id);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  assert.equal(started.transport.requests.length, 1, 'the initial poll delivered its one target');
  armed = true;

  const response = await within(
    fetch(`${started.base}/i/${page.opaqueId}`),
    3_000,
    'the snapshot response before the stop',
  );
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes('Before the stop.'));
  await within(entered.promise, 3_000, 'the refresh entering its recording step');
  assert.ok(stopping !== undefined, 'the stop began while the refresh was in progress');
  await within(stopping, 3_000, 'service shutdown during the refresh write chain');
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await settle();

  assert.equal(finishedLogs(started).length, 0, 'the cancelled refresh logs no finished outcome');
  assert.equal(entriesFor(started.logger.entries, 'source page refresh started').length, 1);

  // The next process reads what the stopped process durably wrote. An
  // unavailable refresh leaves that stored state alone, so it shows whether
  // the cancelled refresh had written its edit.
  const secondExtension = fakeExtension({
    id: 'fake',
    items: [original],
    availability: () => ({ kind: 'unavailable' }),
  });
  const second = await fixture.start({ extension: secondExtension });
  const afterStop = await within(
    fetch(`${second.base}/i/${page.opaqueId}`),
    3_000,
    'the snapshot response in the next process',
  );
  assert.equal(afterStop.status, 200);
  assert.ok(
    (await afterStop.text()).includes('Before the stop.'),
    'the cancelled refresh never wrote its edit to the stored snapshot',
  );
  await waitForFinished(second, 1);
  assert.equal(
    fields(finishedLogs(second)[0]!)['outcome'],
    'unavailable',
    'the stored snapshot is still the state the stopped refresh left',
  );

  // A later process with that edit available enqueues on its first eligible
  // request and applies it through the ordinary refresh path.
  await within(second.service.stop(), 3_000, 'stopping the process that left the snapshot alone');
  const thirdExtension = fakeExtension({ id: 'fake', items: [edited] });
  const third = await fixture.start({ extension: thirdExtension });
  const firstInThird = await within(
    fetch(`${third.base}/i/${page.opaqueId}`),
    3_000,
    'the first eligible request in the third process',
  );
  assert.equal(firstInThird.status, 200);
  assert.ok((await firstInThird.text()).includes('Before the stop.'));
  await waitForFinished(third, 1);
  assert.equal(fetchItemCalls(thirdExtension), 1);
  const next = await fetch(`${third.base}/i/${page.opaqueId}`);
  assert.equal(next.status, 200);
  assert.ok((await next.text()).includes('Edited after the stop.'));
});
