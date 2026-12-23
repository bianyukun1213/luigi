import { test } from 'node:test';
import assert from 'node:assert/strict';

import { item, link, walkthrough } from '../support/harness/harness.ts';
import { siloItemId } from '../../src/extension/interface.ts';
import {
  ScriptedTransport,
  erroredOutcome,
  failedOutcome,
  sentOutcome,
  skippedOutcome,
} from '../support/doubles/test-doubles.ts';
import { TargetNotResendableError } from '../../src/core/pipeline.ts';
import type {
  DeliveryContext,
  DeliveryOutcome,
  DeliveryRequest,
  DeliveryTransport,
} from '../../src/delivery/transport.ts';
import type { SourcePageRecord, TargetRecord } from '../../src/repository/interface.ts';

/**
 * Ticket 50: the operator tombstone end to end at the pipeline seam.
 *
 * The operator transition uses the same public tombstone effect as silo
 * deletion, records a different read-only cause, is terminal for later
 * observation-driven content, and keeps target delivery state mutable so
 * ordinary retries and manual resends still re-notify receivers.
 */

const OWN = 'https://own.example';

class CaptureTransport implements DeliveryTransport {
  readonly requests: DeliveryRequest[] = [];
  readonly rediscover: (boolean | undefined)[] = [];
  readonly #script: (request: DeliveryRequest, attempt: number) => DeliveryOutcome;
  readonly #attempts = new Map<string, number>();

  constructor(script: (request: DeliveryRequest, attempt: number) => DeliveryOutcome = () => sentOutcome()) {
    this.#script = script;
  }

  attemptCount(target: string): number {
    return this.#attempts.get(target) ?? 0;
  }

  async deliver(request: DeliveryRequest, context: DeliveryContext): Promise<DeliveryOutcome> {
    this.requests.push({ ...request });
    this.rediscover.push(context.rediscover);
    const attempt = (this.#attempts.get(request.target) ?? 0) + 1;
    this.#attempts.set(request.target, attempt);
    return this.#script(request, attempt);
  }
}

function pageOf(poll: { readonly sourcePagesMinted: readonly SourcePageRecord[] }): SourcePageRecord {
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined, 'the poll minted a source page');
  return page;
}

function fetchItemCalls(extension: Awaited<ReturnType<typeof walkthrough>>['extension']): number {
  return extension.log.calls.filter((call) => call.method === 'fetchItem').length;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test('operator tombstone applies the public tombstone effect, requeues every target with endpoint rediscovery and delivers immediately', async () => {
  const transport = new CaptureTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        body: 'Original body.',
        links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`, 'mentioned')],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = pageOf(poll);
  assert.equal(page.state, 'live');
  assert.equal(page.tombstoneCause, undefined);
  assert.equal(transport.requests.length, 2);
  const before = await w.repo.listTargets(page.id);
  assert.deepEqual(before.map((target) => target.state), ['sent', 'sent']);

  const tombstoned = await w.pipeline.tombstoneSourcePageByOperator(page.id);
  assert.ok(tombstoned !== undefined);
  assert.equal(tombstoned.id, page.id);
  assert.equal(tombstoned.opaqueId, page.opaqueId);
  assert.equal(tombstoned.state, 'tombstone');
  assert.equal(tombstoned.tombstoneCause, 'operator');

  const stored = await w.repo.getSourcePage(page.id);
  assert.deepEqual(stored, tombstoned);
  assert.equal(transport.requests.length, 4, 'every historical target was attempted again');
  assert.deepEqual(
    transport.requests.slice(2).map((request) => request.target),
    before.map((target) => target.targetUrl),
    'all historical targets were requeued in creation order',
  );
  assert.deepEqual(
    transport.rediscover.slice(2),
    [true, true],
    'the tombstone re-notification rediscovers endpoints',
  );
  for (const target of before) {
    const after = await w.repo.getTarget(target.id);
    assert.equal(after?.state, 'sent');
    assert.equal(after?.attempts, 2);
  }

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.state, 'tombstone');
  assert.equal(rendered.statusCode, 410);
  assert.equal(rendered.sourceUrl, `${w.baseUrl}/i/${page.opaqueId}`);
  assert.equal(rendered.html.includes('Original body.'), false, 'the rendered body is cleared');
  assert.equal(rendered.html.includes(`${OWN}/post/1`), false, 'rendered targets are cleared');
  assert.match(rendered.html, /deleted on the application/);
  assert.equal(transport.requests.length, 4, 'serving the tombstone delivers nothing');

  // A second DELETE of the operator tombstone is an idempotent no-op.
  const repeated = await w.pipeline.tombstoneSourcePageByOperator(page.id);
  assert.deepEqual(repeated, stored);
  assert.equal(transport.requests.length, 4, 'a repeated operator tombstone queues nothing');
  const targetsAfterRepeat = await w.repo.listTargets(page.id);
  assert.deepEqual(
    targetsAfterRepeat.map((target) => [target.attempts, target.state]),
    before.map(() => [2, 'sent']),
  );

  assert.equal(await w.pipeline.tombstoneSourcePageByOperator('missing-page'), undefined);
});

test('an operator tombstone skips later poll, edit, import, refresh and recalculation without changing snapshot, page, targets or author', async () => {
  const transport = new CaptureTransport();
  const original = item({
    id: 'reply-1',
    classified: 'in-reply-to',
    author: '@bob@fake.example',
    nativeId: 'bob-native',
    body: 'Original body.',
    siloPermalink: 'https://fake.example/@bob/1',
    links: [link(`${OWN}/post/1`)],
    profile: {
      displayName: 'Bob Original',
      handle: '@bob',
      profileUrl: 'https://fake.example/@bob',
    },
  });
  const w = await walkthrough({ items: [original], transport });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = pageOf(poll);
  const interactionBefore = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(interactionBefore !== undefined);
  const tombstoned = await w.pipeline.tombstoneSourcePageByOperator(page.id);
  assert.ok(tombstoned !== undefined);
  assert.equal(transport.requests.length, 2);

  const snapshot = {
    interaction: await w.repo.getInteraction(interactionBefore.id),
    page: await w.repo.getSourcePage(page.id),
    targets: await w.repo.listTargets(page.id),
    author: await w.repo.findAuthorByNativeId('fake', 'bob-native'),
  };
  assert.ok(snapshot.author !== undefined);
  assert.ok(snapshot.interaction !== undefined);
  assert.ok(snapshot.page !== undefined);

  const edited = item({
    id: 'reply-1',
    classified: 'in-reply-to',
    author: '@bob@fake.example',
    nativeId: 'bob-native',
    body: 'Edited body that must never be stored.',
    siloPermalink: 'https://fake.example/@bob/1',
    links: [link(`${OWN}/post/2`, 'reply-to'), link(`${OWN}/post/1`, 'mentioned')],
    profile: {
      displayName: 'Bob Edited',
      handle: '@bob-edited',
      profileUrl: 'https://fake.example/@bob-edited',
    },
  });

  // Poll observation carrying an edited_message-equivalent item.
  w.extension.setItems([edited]);
  const editedPoll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(editedPoll.created, 0);
  assert.equal(editedPoll.updated, 0);
  assert.equal(editedPoll.unchanged, 1);
  assert.deepEqual(editedPoll.sourcePagesMinted, []);
  assert.deepEqual(editedPoll.targetsCreated, []);
  assert.equal(transport.requests.length, 2, 'the edit stages no target redelivery');
  assert.deepEqual(await w.repo.getInteraction(interactionBefore.id), snapshot.interaction);
  assert.deepEqual(await w.repo.getSourcePage(page.id), snapshot.page);
  assert.deepEqual(await w.repo.listTargets(page.id), snapshot.targets);
  assert.deepEqual(await w.repo.findAuthorByNativeId('fake', 'bob-native'), snapshot.author);

  // History import of the same edited observation.
  const imported = await w.pipeline.importObservedItems(w.account.id, [
    { itemId: siloItemId('reply-1'), item: edited },
  ]);
  assert.equal(imported.outcomes.unchanged, 1);
  assert.equal(imported.outcomes.new, 0);
  assert.deepEqual(imported.targetsCreated, []);
  assert.deepEqual(imported.sourcePagesMinted, []);
  assert.equal(transport.requests.length, 2);
  assert.deepEqual(await w.repo.getInteraction(interactionBefore.id), snapshot.interaction);
  assert.deepEqual(await w.repo.getSourcePage(page.id), snapshot.page);
  assert.deepEqual(await w.repo.listTargets(page.id), snapshot.targets);
  assert.deepEqual(await w.repo.findAuthorByNativeId('fake', 'bob-native'), snapshot.author);

  // An eligible-looking refresh still must not touch the operator tombstone.
  w.clock.advance(60 * 60 * 1_000);
  const callsBefore = fetchItemCalls(w.extension);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.statusCode, 410);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchItemCalls(w.extension), callsBefore, 'a tombstone never fetches its silo item');
  assert.deepEqual(await w.repo.getInteraction(interactionBefore.id), snapshot.interaction);
  assert.deepEqual(await w.repo.getSourcePage(page.id), snapshot.page);
  assert.deepEqual(await w.repo.listTargets(page.id), snapshot.targets);

  // Target recalculation with a fresh mapping for the interaction's copy.
  await w.repo.upsertSyndicationMapping({
    siloCopyUrl: 'https://fake.example/@bob/1',
    ownSiteUrl: `${OWN}/mapped`,
    manual: true,
    discovered: false,
  });
  await w.pipeline.recalculateTargetsForRecordedInteractions();
  await w.pipeline.recalculateTargetsForRecordedInteractions();
  assert.deepEqual(await w.repo.getInteraction(interactionBefore.id), snapshot.interaction);
  assert.deepEqual(await w.repo.getSourcePage(page.id), snapshot.page);
  assert.deepEqual(await w.repo.listTargets(page.id), snapshot.targets);
  assert.equal(transport.requests.length, 2, 'no edit or recalculation notification is staged');
  assert.deepEqual(await w.repo.findAuthorByNativeId('fake', 'bob-native'), snapshot.author);
  assert.equal(
    w.logger.entries.filter((entry) => entry.message === 'target queued for redelivery').length,
    1,
    'only the operator tombstone staged a redelivery',
  );
});

test('an automatic silo-deleted tombstone keeps its cause and still accepts later observations and edits', async () => {
  const transport = new CaptureTransport();
  const original = item({
    id: 'reply-1',
    classified: 'in-reply-to',
    body: 'Original body.',
    links: [link(`${OWN}/post/1`)],
  });
  const w = await walkthrough({ items: [original], transport });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = pageOf(poll);
  assert.equal(transport.requests.length, 1);

  // Deleting the subject through the background source-page refresh path.
  w.clock.advance(11 * 60 * 1_000);
  w.extension.setItems([]);
  const triggering = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(triggering !== undefined);
  assert.equal(triggering.state, 'live');
  await waitFor(
    async () => (await w.repo.getSourcePage(page.id))?.state === 'tombstone',
    'the automatic tombstone refresh',
  );
  const automatic = await w.repo.getSourcePage(page.id);
  assert.equal(automatic?.state, 'tombstone');
  assert.equal(automatic?.tombstoneCause, 'silo-deleted');
  assert.equal(transport.requests.length, 2, 'the automatic tombstone re-notified the target');
  assert.equal(transport.rediscover[1], true);

  const edited = item({
    id: 'reply-1',
    classified: 'in-reply-to',
    body: 'A fresh observation after an automatic tombstone.',
    links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`, 'mentioned')],
  });
  w.extension.setItems([edited]);
  const later = await w.pipeline.recordPoll(w.account.id);
  assert.equal(later.updated, 1, 'automatic tombstones have no terminal guard');
  assert.equal(later.targetsCreated.length, 1);
  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.equal(interaction?.body, 'A fresh observation after an automatic tombstone.');
  const storedPage = await w.repo.getSourcePage(page.id);
  assert.equal(storedPage?.state, 'tombstone', 'the automatic page stays tombstoned');
  assert.equal(storedPage?.tombstoneCause, 'silo-deleted');
  assert.deepEqual(
    (await w.repo.listTargets(page.id)).map((target) => target.targetUrl).sort(),
    [`${OWN}/post/1`, `${OWN}/post/2`],
  );
  assert.equal(transport.requests.length, 4, 'the edit re-notified the old target and delivered the new one');
});

test('after an operator tombstone ordinary retries and manual resends follow target state rules while the page stays 410', async () => {
  const transport = new CaptureTransport((request, attempt) => {
    if (attempt === 1) return sentOutcome();
    const suffix = request.target.slice(request.target.lastIndexOf('/') + 1);
    if (attempt === 2) {
      if (suffix === 'failed') return failedOutcome(404);
      if (suffix === 'error') return erroredOutcome('server-error');
      if (suffix === 'skipped') return skippedOutcome('no-endpoint');
      return sentOutcome();
    }
    return sentOutcome();
  });
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        links: [
          link(`${OWN}/sent`),
          link(`${OWN}/failed`, 'mentioned'),
          link(`${OWN}/error`, 'mentioned'),
          link(`${OWN}/skipped`, 'mentioned'),
        ],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = pageOf(poll);
  const initialTargets = await w.repo.listTargets(page.id);
  assert.deepEqual(
    initialTargets.map((target) => [target.targetUrl, target.state]).sort(),
    [
      [`${OWN}/error`, 'sent'],
      [`${OWN}/failed`, 'sent'],
      [`${OWN}/sent`, 'sent'],
      [`${OWN}/skipped`, 'sent'],
    ],
  );

  const tombstoned = await w.pipeline.tombstoneSourcePageByOperator(page.id);
  assert.ok(tombstoned !== undefined);
  assert.equal(tombstoned.tombstoneCause, 'operator');
  const byUrl = new Map<string, TargetRecord>();
  for (const target of await w.repo.listTargets(page.id)) byUrl.set(target.targetUrl, target);
  const failed = byUrl.get(`${OWN}/failed`);
  const errored = byUrl.get(`${OWN}/error`);
  const skipped = byUrl.get(`${OWN}/skipped`);
  const sent = byUrl.get(`${OWN}/sent`);
  assert.ok(failed !== undefined && errored !== undefined && skipped !== undefined && sent !== undefined);
  assert.equal(failed.state, 'failed');
  assert.equal(errored.state, 'error');
  assert.equal(skipped.state, 'skipped');
  assert.equal(sent.state, 'sent');
  assert.equal(transport.requests.length, 8);
  assert.equal(failed.attempts, 2);
  assert.equal(errored.attempts, 2);

  // An ordinary retry for a due errored target still runs after the tombstone.
  w.clock.advance(60 * 60 * 1_000);
  const retry = await w.pipeline.deliverPending();
  assert.equal(retry.attempted, 1, 'only the due errored target is retried');
  assert.equal((await w.repo.getTarget(errored.id))?.state, 'sent');
  assert.equal((await w.repo.getTarget(errored.id))?.attempts, 3);
  const afterRetry = transport.requests.length;
  assert.equal(afterRetry, 9);

  // Manual resend is offered and accepted for failed, error and sent targets.
  const resentFailed = await w.pipeline.resendTarget(failed.id);
  assert.equal(resentFailed?.state, 'sent');
  assert.equal(resentFailed?.attempts, 3);
  const resentSent = await w.pipeline.resendTarget(sent.id);
  assert.equal(resentSent?.state, 'sent');
  assert.equal(resentSent?.attempts, 3);
  const resentErroredSent = await w.pipeline.resendTarget(errored.id);
  assert.equal(resentErroredSent?.state, 'sent');
  assert.equal(resentErroredSent?.attempts, 4);
  assert.equal(transport.requests.length, 12);

  // skipped and unsent stay non-resendable.
  const requestsBeforeSkipped = transport.requests.length;
  await assert.rejects(
    () => w.pipeline.resendTarget(skipped.id),
    (error: unknown) => error instanceof TargetNotResendableError,
  );
  assert.equal(transport.requests.length, requestsBeforeSkipped);

  // The page and its content presentation stay tombstoned after every resend.
  const storedPage = await w.repo.getSourcePage(page.id);
  assert.equal(storedPage?.state, 'tombstone');
  assert.equal(storedPage?.tombstoneCause, 'operator');
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.statusCode, 410);
  assert.equal(rendered.state, 'tombstone');
  assert.equal(transport.requests.length, requestsBeforeSkipped, 'serving the tombstone triggers no refresh or delivery');
});

test('DELETE-style repeated operator tombstone on an automatic tombstone is a no-op that keeps its cause', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [item({ id: 'reply-1', links: [link(`${OWN}/post/1`)] })],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = pageOf(poll);
  assert.equal(transport.requests.length, 1);
  const pageRecord = await w.repo.getSourcePage(page.id);
  assert.ok(pageRecord !== undefined);
  const automatic = { ...pageRecord, state: 'tombstone' as const, tombstoneCause: 'silo-deleted' as const };
  await w.repo.updateSourcePage(automatic);

  const result = await w.pipeline.tombstoneSourcePageByOperator(page.id);
  assert.deepEqual(result, automatic);
  assert.equal(transport.requests.length, 1, 'an existing tombstone queues nothing');
  assert.equal((await w.repo.getSourcePage(page.id))?.tombstoneCause, 'silo-deleted');
});
