import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fakeExtension } from '../support/doubles/fake-extension.ts';
import { item, link, walkthrough, type Walkthrough } from '../support/harness/harness.ts';
import {
  canonicalOf,
  entryUrlAnchors,
  refreshDestinationOf,
} from '../support/assertions/html-dom.ts';
import {
  ScriptedTransport,
  erroredOutcome,
  failedOutcome,
  sentOutcome,
  settle,
  skippedOutcome,
  type OutcomeScript,
} from '../support/doubles/test-doubles.ts';
import type { SourcePageRecord, TargetRecord } from '../../src/repository/interface.ts';

/**
 * Ticket 07: the source page is permanent, follows edits and deletion, and
 * distinguishes a deleted subject from one the silo cannot answer for.
 */

const OWN = 'https://own.example';
const FRIEND = 'https://friend.example';

function firstPage(poll: Awaited<ReturnType<Walkthrough['pipeline']['recordPoll']>>): SourcePageRecord {
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined, 'the poll minted a source page');
  return page;
}

function byTarget(targets: readonly TargetRecord[], url: string): TargetRecord {
  const found = targets.find((target) => target.targetUrl === url);
  assert.ok(found !== undefined, `target ${url} exists`);
  return found;
}

/**
 * A transport whose first attempt per target uses `first` and whose later
 * attempts succeed. This lets one poll leave a sent, a skipped, a failed, and
 * an errored row behind, and then observe all of them re-attempted.
 */
function firstAttemptScript(first: (target: string) => ReturnType<OutcomeScript>): ScriptedTransport {
  const attempts = new Map<string, number>();
  return new ScriptedTransport((request) => {
    const count = (attempts.get(request.target) ?? 0) + 1;
    attempts.set(request.target, count);
    return count === 1 ? first(request.target) : sentOutcome();
  });
}

test('fetching a source page twice returns identical content at the identical URL', async () => {
  const w = await walkthrough({
    items: [item({ id: 'reply-1', links: [link(`${OWN}/post/1`)] })],
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);

  const first = await w.pipeline.renderSourcePage(page.opaqueId);
  const second = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(first !== undefined);
  assert.ok(second !== undefined);

  assert.equal(second.sourceUrl, first.sourceUrl);
  assert.equal(second.html, first.html);
  assert.equal(second.state, 'live');
  assert.equal(second.etag, first.etag);
});

test('a live page follows the stored silo permalink on each render with no delivery or stored-data change', async () => {
  const transport = new ScriptedTransport();
  const extension = fakeExtension({
    items: [
      item({
        id: 'reply-1',
        classified: 'in-reply-to',
        siloPermalink: 'https://fake.example/@bob/original',
        links: [link(`${OWN}/post/1`)],
      }),
    ],
    capabilities: {
      canEnumerateReactions: true,
      canBackfillHistory: true,
      supportsSingleItemFetch: false,
    },
  });
  const w = await walkthrough({ extension, transport });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  assert.equal(transport.requests.length, 1);

  const interaction = await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1');
  assert.ok(interaction !== undefined);
  const pageBefore = await w.repo.getSourcePage(page.id);
  const targetsBefore = await w.repo.listTargets(page.id);
  const interactionBefore = await w.repo.getInteraction(interaction.id);
  assert.ok(interactionBefore !== undefined);

  const first = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(first !== undefined);
  assert.equal(first.sourceUrl, `${w.baseUrl}/i/${page.opaqueId}`, 'the source remains the luigi URL');
  const originalSilo = 'https://fake.example/@bob/original';
  assert.equal(canonicalOf(first.html), originalSilo);
  assert.equal(refreshDestinationOf(first.html), originalSilo);
  assert.deepEqual(entryUrlAnchors(first.html), [
    { href: originalSilo, rel: 'nofollow', text: 'fake.example' },
  ]);
  assert.equal(transport.requests.length, 1, 'rendering queues no delivery');
  assert.deepEqual(await w.repo.getSourcePage(page.id), pageBefore);
  assert.deepEqual(await w.repo.listTargets(page.id), targetsBefore);
  assert.deepEqual(await w.repo.getInteraction(interaction.id), interactionBefore);

  const moved = '  https://fake.example/@bob/moved?x=1&y=2#frag  ';
  await w.repo.updateInteraction({ ...interactionBefore, siloPermalink: moved });
  const storedAfterUpdate = await w.repo.getInteraction(interaction.id);

  const second = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(second !== undefined);
  assert.notEqual(second.etag, first.etag, 'the rendered bytes and validator follow the stored value');
  const movedSilo = moved.trim();
  assert.equal(refreshDestinationOf(second.html), movedSilo);
  assert.equal(canonicalOf(second.html), movedSilo);
  assert.equal(transport.requests.length, 1, 'no redelivery was queued proactively');
  assert.deepEqual(await w.repo.getSourcePage(page.id), pageBefore);
  assert.deepEqual(await w.repo.listTargets(page.id), targetsBefore);
  assert.deepEqual(
    await w.repo.getInteraction(interaction.id),
    storedAfterUpdate,
    'rendering leaves the stored silo value untouched',
  );
});

test('editing the interaction to remove one of two links re-notifies both and stops rendering the removed one', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        body: 'I link post/1 and post/2.',
        links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  assert.equal(transport.requests.length, 2);

  const before = await w.repo.listTargets(page.id);
  assert.deepEqual(
    before.map((target) => [target.targetUrl, target.state, target.attempts]),
    [
      [`${OWN}/post/1`, 'sent', 1],
      [`${OWN}/post/2`, 'sent', 1],
    ],
  );
  const renderedBefore = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(renderedBefore !== undefined);

  w.extension.setItems([
    item({
      id: 'reply-1',
      body: 'I only link post/1 now.',
      links: [link(`${OWN}/post/1`)],
    }),
  ]);
  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.updated, 1);

  assert.equal(transport.requests.length, 4, 'both targets were notified again');
  assert.equal(
    transport.requests.slice(2).filter((request) => request.target === `${OWN}/post/2`).length,
    1,
    'including the target no longer linked',
  );

  const after = await w.repo.listTargets(page.id);
  assert.equal(after.length, 2, 'the removed target row survives');
  const removed = byTarget(after, `${OWN}/post/2`);
  assert.equal(removed.id, byTarget(before, `${OWN}/post/2`).id);
  assert.equal(removed.state, 'sent');
  assert.equal(removed.attempts, 2, 'the previous attempt is still recorded');
  assert.equal(byTarget(after, `${OWN}/post/1`).attempts, 2);

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.sourceUrl, renderedBefore.sourceUrl, 'the URL never changes');
  assert.equal(rendered.html.includes(`${OWN}/post/2`), false);
  assert.ok(rendered.html.includes(`${OWN}/post/1`));
  assert.notEqual(rendered.etag, renderedBefore.etag, 'the representation changed');
});

test('an edit re-notifies targets that previously skipped or failed', async () => {
  const transport = firstAttemptScript((target) => {
    if (target.endsWith('/skipped')) return skippedOutcome('no-endpoint');
    if (target.endsWith('/failed')) return failedOutcome(404);
    return sentOutcome();
  });
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        body: 'original',
        links: [
          link(`${OWN}/sent`),
          link(`${OWN}/skipped`),
          link(`${OWN}/failed`),
        ],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  const before = await w.repo.listTargets(page.id);
  assert.deepEqual(
    before
      .map((target) => [target.targetUrl, target.state])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    [
      [`${OWN}/failed`, 'failed'],
      [`${OWN}/sent`, 'sent'],
      [`${OWN}/skipped`, 'skipped'],
    ],
  );

  w.extension.setItems([
    item({
      id: 'reply-1',
      body: 'edited',
      links: [
        link(`${OWN}/sent`),
        link(`${OWN}/skipped`),
        link(`${OWN}/failed`),
      ],
    }),
  ]);
  await w.pipeline.recordPoll(w.account.id);

  for (const target of before) {
    assert.equal(
      transport.requests.filter((request) => request.target === target.targetUrl).length,
      2,
      `${target.state} target was notified again`,
    );
    const stored = await w.repo.getTarget(target.id);
    assert.equal(stored?.attempts, 2);
    assert.equal(stored?.state, 'sent', 'the successful re-notification replaced the old state');
  }
});

test('a target added by an edit is notified and appears on the page at the same URL', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [item({ id: 'reply-1', links: [link(`${OWN}/post/1`)] })],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  assert.equal(transport.requests.length, 1);

  w.extension.setItems([
    item({
      id: 'reply-1',
      body: 'Now also post/2.',
      links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
    }),
  ]);
  const second = await w.pipeline.recordPoll(w.account.id);

  assert.equal(second.targetsCreated.length, 1);
  assert.equal(second.targetsCreated[0]?.targetUrl, `${OWN}/post/2`);
  assert.equal(
    transport.requests.filter((request) => request.target === `${OWN}/post/2`).length,
    1,
  );
  assert.equal(
    transport.requests.filter((request) => request.target === `${OWN}/post/1`).length,
    2,
    'the existing target is re-notified too',
  );

  const samePage = await w.repo.findSourcePageByInteraction(
    (await w.repo.findInteractionBySiloItem(w.account.id, 'reply-1'))!.id,
  );
  assert.equal(samePage?.opaqueId, page.opaqueId, 'adding a target never changes the URL');

  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.sourceUrl, `${w.baseUrl}/i/${page.opaqueId}`);
  assert.ok(rendered.html.includes(`${OWN}/post/1`));
  assert.ok(rendered.html.includes(`${OWN}/post/2`));
});

test('a live source page fetch applies an edit from the silo and re-notifies its targets', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        body: 'original',
        links: [link(`${OWN}/post/1`), link(`${OWN}/post/2`)],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  assert.equal(transport.requests.length, 2);

  w.extension.setItems([
    item({
      id: 'reply-1',
      body: 'edited on the silo',
      links: [link(`${OWN}/post/1`)],
    }),
  ]);
  const triggering = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(triggering !== undefined);
  assert.equal(triggering.state, 'live');
  assert.ok(triggering.html.includes('original'));
  assert.ok(triggering.html.includes(`${OWN}/post/2`), 'the triggering response is the stored snapshot');
  assert.equal(transport.requests.length, 2, 'the background refresh has not delivered yet');
  await settle();

  assert.equal(transport.requests.length, 4);
  const targets = await w.repo.listTargets(page.id);
  assert.equal(targets.length, 2);
  for (const target of targets) {
    assert.equal(target.attempts, 2);
    assert.equal(target.state, 'sent');
  }
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('edited on the silo'));
  assert.equal(rendered.html.includes(`${OWN}/post/2`), false);
  await settle();
});

test('deleting the subject tombstones the page and re-notifies every target ever attempted', async () => {
  const transport = firstAttemptScript((target) => {
    if (target.endsWith('/skipped')) return skippedOutcome('no-endpoint');
    if (target.endsWith('/failed')) return failedOutcome(404);
    if (target.endsWith('/errored')) return erroredOutcome('server-error');
    return sentOutcome();
  });
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        links: [
          link(`${OWN}/sent`),
          link(`${OWN}/skipped`),
          link(`${OWN}/failed`),
          link(`${OWN}/errored`),
        ],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  const before = await w.repo.listTargets(page.id);
  assert.deepEqual(
    before
      .map((target) => [target.targetUrl, target.state])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    [
      [`${OWN}/errored`, 'error'],
      [`${OWN}/failed`, 'failed'],
      [`${OWN}/sent`, 'sent'],
      [`${OWN}/skipped`, 'skipped'],
    ],
  );
  const renderedBefore = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(renderedBefore !== undefined);
  assert.equal(transport.requests.length, 4);
  await settle();

  // The silo no longer has the item, which is what fetchItem answers deleted
  // to. The ticket #26 refresh TTL since the render above must have passed.
  w.clock.advance(10 * 60 * 1_000);
  w.extension.setItems([]);
  const triggering = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(triggering !== undefined);
  assert.equal(triggering.state, 'live');
  assert.equal(triggering.sourceUrl, renderedBefore.sourceUrl);
  assert.equal(transport.requests.length, 4, 'the deletion is applied in the background');
  await settle();

  const storedPage = await w.repo.getSourcePage(page.id);
  assert.equal(storedPage?.state, 'tombstone');

  assert.equal(transport.requests.length, 8, 'every previously attempted target was notified');
  for (const target of before) {
    assert.equal(
      transport.requests.filter((request) => request.target === target.targetUrl).length,
      2,
      `the ${target.state} target was notified again`,
    );
    const stored = await w.repo.getTarget(target.id);
    assert.equal(stored?.attempts, 2, 'the row survives with the earlier attempt counted');
    assert.equal(stored?.state, 'sent');
  }

  const gone = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(gone !== undefined);
  assert.equal(gone.state, 'tombstone');
  assert.equal(gone.sourceUrl, renderedBefore.sourceUrl);
  const again = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(again !== undefined);
  assert.equal(again.state, 'tombstone');
  assert.equal(again.html, gone.html);
  assert.equal(again.etag, gone.etag);
  assert.equal(transport.requests.length, 8, 'fetching a tombstone notifies nobody a second time');
});

test('a targetless interaction has no page until a later edit adds a target, and the page URL stays fixed from then on', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'mention-1',
        classified: 'mention-of',
        links: [link(`${FRIEND}/post/1`)],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  assert.equal(poll.created, 1);
  assert.deepEqual(poll.sourcePagesMinted, []);
  assert.deepEqual(poll.targetsCreated, []);
  assert.equal(transport.requests.length, 0);
  const targetless = await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1');
  assert.ok(targetless !== undefined);
  assert.equal(await w.repo.findSourcePageByInteraction(targetless.id), undefined);
  assert.deepEqual(await w.repo.listPendingDeliveryTargets(), []);

  w.extension.setItems([
    item({
      id: 'mention-1',
      classified: 'mention-of',
      links: [link(`${FRIEND}/post/1`), link(`${OWN}/post/9`)],
    }),
  ]);
  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 1);
  assert.equal(second.sourcePagesMinted.length, 1);
  const page = second.sourcePagesMinted[0];
  assert.ok(page !== undefined);
  assert.deepEqual(
    second.targetsCreated.map((target) => target.targetUrl),
    [`${OWN}/post/9`],
  );
  assert.equal(transport.requests.length, 1);
  const firstTargets = await w.repo.listTargets(page.id);
  assert.deepEqual(
    firstTargets.map((target) => [target.targetUrl, target.state, target.attempts]),
    [[`${OWN}/post/9`, 'sent', 1]],
  );

  const samePage = await w.repo.findSourcePageByInteraction(
    (await w.repo.findInteractionBySiloItem(w.account.id, 'mention-1'))!.id,
  );
  assert.equal(samePage?.opaqueId, page.opaqueId);
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.equal(rendered.sourceUrl, `${w.baseUrl}/i/${page.opaqueId}`);
  assert.ok(rendered.html.includes(`${OWN}/post/9`));

  // Once minted, the URL stays the same through later edits, which re-notify
  // every existing target instead of creating a new page or target.
  w.extension.setItems([
    item({
      id: 'mention-1',
      classified: 'mention-of',
      body: 'A later edit after the page exists.',
      links: [link(`${FRIEND}/post/1`), link(`${OWN}/post/9`)],
    }),
  ]);
  const third = await w.pipeline.recordPoll(w.account.id);
  assert.equal(third.updated, 1);
  assert.deepEqual(third.sourcePagesMinted, []);
  assert.deepEqual(third.targetsCreated, []);
  const afterEdit = await w.repo.findSourcePageByInteraction(targetless.id);
  assert.equal(afterEdit?.opaqueId, page.opaqueId, 'the URL stays stable after an edit');
  const editedTargets = await w.repo.listTargets(page.id);
  assert.equal(editedTargets.length, 1);
  assert.equal(editedTargets[0]?.id, firstTargets[0]?.id);
  assert.equal(editedTargets[0]?.state, 'sent');
  assert.equal(editedTargets[0]?.attempts, 2);
  assert.equal(transport.requests.length, 2);
});

test('a subject the silo reports temporarily unavailable keeps serving its live snapshot and notifies nothing', async () => {
  const original = item({ id: 'like-1', links: [link(`${OWN}/post/1`)] });
  let availability: 'ok' | 'unavailable' = 'ok';
  const extension = fakeExtension({
    items: [original],
    availability: () =>
      availability === 'unavailable'
        ? { kind: 'unavailable' }
        : { kind: 'ok', item: original },
  });
  const transport = new ScriptedTransport();
  const w = await walkthrough({ extension, transport });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  assert.equal(transport.requests.length, 1);
  const targetBefore = await w.repo.listTargets(page.id);

  availability = 'unavailable';
  const triggering = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(triggering !== undefined);
  assert.equal(triggering.state, 'live');
  assert.equal(triggering.statusCode, 200);
  assert.ok(triggering.html.includes('What a lovely post.'));
  assert.ok(triggering.html.includes(`${OWN}/post/1`));
  await settle();
  assert.equal(transport.requests.length, 1, 'nothing was notified');
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'live');
  assert.deepEqual(await w.repo.listTargets(page.id), targetBefore);

  availability = 'ok';
  const healed = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(healed !== undefined);
  assert.equal(healed.state, 'live');
  assert.equal(healed.statusCode, 200);
  assert.equal(healed.html, triggering.html);
  assert.equal(healed.etag, triggering.etag);
  await settle();
  assert.equal(transport.requests.length, 1);
});

test('a disconnected account keeps serving its permanent page from the stored snapshot', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link(`${OWN}/post/1`)],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  const before = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(before !== undefined);
  const requests = transport.requests.length;

  await w.pipeline.disconnectAccount(w.account.id);
  const after = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(after !== undefined);
  assert.equal(after.state, 'live');
  assert.equal(after.sourceUrl, before.sourceUrl);
  assert.equal(after.html, before.html);
  assert.equal(transport.requests.length, requests, 'no silo call is possible or needed');
});

test('an edit interrupted before the interaction is updated repeats on the next poll', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'reply-1',
        body: 'original',
        links: [link(`${OWN}/post/1`)],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  assert.equal(transport.requests.length, 1);

  w.extension.setItems([
    item({
      id: 'reply-1',
      body: 'edited',
      links: [link(`${OWN}/post/1`)],
    }),
  ]);
  const realUpdate = w.repo.updateInteraction.bind(w.repo);
  let failures = 1;
  w.repo.updateInteraction = async (interaction) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('simulated write failure');
    }
    return realUpdate(interaction);
  };

  await assert.rejects(
    () => w.pipeline.recordPoll(w.account.id),
    /simulated write failure/,
  );
  assert.equal(transport.requests.length, 1, 'the failed edit sent nothing yet');
  const staged = await w.repo.listTargets(page.id);
  assert.equal(staged[0]?.state, 'unsent', 'the target was durably staged for redelivery');

  const second = await w.pipeline.recordPoll(w.account.id);
  assert.equal(second.updated, 1, 'the unchanged old hash makes the edit repeat');
  assert.equal(transport.requests.length, 2, 'the target is re-notified once');
  const stored = await w.repo.listTargets(page.id);
  assert.equal(stored[0]?.attempts, 2);
  assert.equal(stored[0]?.state, 'sent');
  const rendered = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('edited'));
});

test('a deletion interrupted before the tombstone is committed repeats on the next fetch', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({
    items: [
      item({
        id: 'like-1',
        classified: 'like-of',
        links: [link(`${OWN}/post/1`)],
      }),
    ],
    transport,
  });
  const poll = await w.pipeline.recordPoll(w.account.id);
  const page = firstPage(poll);
  assert.equal(transport.requests.length, 1);

  w.extension.setItems([]);
  const realUpdate = w.repo.updateSourcePage.bind(w.repo);
  let failures = 1;
  w.repo.updateSourcePage = async (sourcePage) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('simulated write failure');
    }
    return realUpdate(sourcePage);
  };

  const triggering = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(triggering !== undefined);
  assert.equal(triggering.statusCode, 200);
  await settle();
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'live');
  const staged = await w.repo.listTargets(page.id);
  assert.equal(staged[0]?.state, 'unsent', 'the target was staged before the tombstone');
  assert.equal(transport.requests.length, 1, 'the failed deletion sent nothing yet');

  // A capped queue may require the TTL to pass before the next eligible request.
  w.clock.advance(10 * 60 * 1_000);
  const retried = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(retried !== undefined);
  assert.equal(retried.state, 'live', 'the retrying request still serves the stored snapshot');
  await settle();
  const gone = await w.pipeline.renderSourcePage(page.opaqueId);
  assert.ok(gone !== undefined);
  assert.equal(gone.state, 'tombstone');
  assert.equal(transport.requests.length, 2, 'the target is re-notified once');
  const stored = await w.repo.getTarget(staged[0]!.id);
  assert.equal(stored?.attempts, 2);
  assert.equal(stored?.state, 'sent');
  assert.equal((await w.repo.getSourcePage(page.id))?.state, 'tombstone');
});
