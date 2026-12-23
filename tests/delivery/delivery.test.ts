import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { DeliveryState } from '../../src/repository/interface.ts';
import { backoffDelayMs, defaultDeliveryBackoff } from '../../src/delivery/delivery.ts';
import type { DeliveryTransport } from '../../src/delivery/transport.ts';
import {
  ScriptedTransport,
  erroredOutcome,
  failedOutcome,
  sentOutcome,
  skippedOutcome,
} from '../support/doubles/test-doubles.ts';
import { item, link, sourcePages, walkthrough, type Walkthrough } from '../support/harness/harness.ts';

const TARGET = 'https://own.example/post/1';
const TARGET_URL = 'https://luigi.example/i/opaque-1';

function likeItem(id = 'like-1'): ReturnType<typeof item> {
  return item({ id, classified: 'like-of', links: [link(TARGET)] });
}

/** Poll once, delivering exactly one target through the given script. */
async function deliverOne(
  script: ConstructorParameters<typeof ScriptedTransport>[0],
): Promise<{ readonly w: Walkthrough; readonly state: DeliveryState }> {
  const w = await walkthrough({ items: [likeItem()], transport: new ScriptedTransport(script) });
  const result = await w.pipeline.recordPoll(w.account.id);

  assert.equal(result.targetsCreated.length, 1);
  const targets = await w.repo.listTargets(result.targetsCreated[0]!.sourcePageId);
  assert.equal(targets.length, 1);
  return { w, state: targets[0]!.state };
}

test('a 2xx moves a target from unsent to sent', async () => {
  const { w, state } = await deliverOne(() => sentOutcome(200));
  const [target] = await w.repo.listTargets((await onlyPageId(w)));

  assert.equal(state, 'sent');
  assert.equal(target?.attempts, 1);
  assert.equal(target?.statusCode, 200);
  assert.equal(target?.endpoint, 'https://own.example/webmention');
  assert.equal(target?.nextAttemptAt, undefined);
});

test('a 201 is success, and its status URL is kept', async () => {
  const { w } = await deliverOne(() => ({
    kind: 'sent',
    endpoint: 'https://own.example/webmention',
    statusCode: 201,
    statusUrl: 'https://own.example/status/9',
  }));
  const [target] = await w.repo.listTargets(await onlyPageId(w));

  assert.equal(target?.state, 'sent');
  assert.equal(target?.statusCode, 201);
  assert.equal(target?.statusUrl, 'https://own.example/status/9');
});

test('no endpoint found moves a target to skipped, not failed', async () => {
  const { w, state } = await deliverOne(() => skippedOutcome('no-endpoint'));
  const [target] = await w.repo.listTargets(await onlyPageId(w));

  assert.equal(state, 'skipped');
  assert.equal(target?.lastReason, 'no-endpoint');
  assert.equal(target?.nextAttemptAt, undefined);
});

test('a client error moves a target to failed and leaves it for a human', async () => {
  const { w, state } = await deliverOne(() => failedOutcome(404));
  const [target] = await w.repo.listTargets(await onlyPageId(w));

  assert.equal(state, 'failed');
  assert.equal(target?.statusCode, 404);
  assert.equal(target?.lastReason, 'client-error');
  assert.equal(target?.nextAttemptAt, undefined);
});

test('a server error moves a target to error with a retry due later', async () => {
  const { w, state } = await deliverOne(() => erroredOutcome('server-error'));
  const [target] = await w.repo.listTargets(await onlyPageId(w));

  assert.equal(state, 'error');
  assert.equal(target?.attempts, 1);
  assert.equal(
    target?.nextAttemptAt?.toISOString(),
    new Date('2026-01-01T00:01:00.000Z').toISOString(),
    'the first retry waits one base delay',
  );
});

test('an error is retried, and only once its back-off has elapsed', async () => {
  const transport = new ScriptedTransport((_request, attempt) =>
    attempt === 1 ? erroredOutcome('server-error') : sentOutcome(),
  );
  const w = await walkthrough({ items: [likeItem()], transport });

  await w.pipeline.recordPoll(w.account.id);
  assert.equal(transport.requests.length, 1);

  w.clock.advance(30_000);
  const early = await w.pipeline.deliverPending();
  assert.equal(early.attempted, 0, 'not due yet');
  assert.equal(transport.requests.length, 1);

  w.clock.advance(30_000);
  const due = await w.pipeline.deliverPending();
  assert.equal(due.attempted, 1);
  assert.equal(due.sent, 1);

  const [target] = await w.repo.listTargets(await onlyPageId(w));
  assert.equal(target?.state, 'sent');
  assert.equal(target?.attempts, 2);
  assert.equal(target?.lastReason, undefined, 'the last attempt alone describes the target');
});

test('a forced delivery pass attempts every unsent and error target regardless of nextAttemptAt while sent, skipped and failed targets stay untouched', async () => {
  const names = ['unsent', 'future', 'sent', 'skipped', 'failed'] as const;
  const targetUrl = (name: (typeof names)[number]): string => `https://own.example/post/${name}`;
  let phase: 'initial' | 'forced' | 'recover' = 'initial';
  const transport = new ScriptedTransport((request) => {
    if (phase === 'forced' && request.target === targetUrl('future')) {
      return erroredOutcome('server-error');
    }
    return sentOutcome(200);
  });
  const w = await walkthrough({
    items: names.map((name) =>
      item({ id: `like-${name}`, classified: 'like-of', links: [link(targetUrl(name))] }),
    ),
    transport,
  });
  await w.pipeline.recordPoll(w.account.id);
  assert.deepEqual(
    transport.requests.map((request) => request.target),
    names.map(targetUrl),
    'the poll attempted every target once in creation order',
  );

  const targets = (
    await Promise.all((await sourcePages(w)).map((page) => w.repo.listTargets(page.id)))
  ).flat();
  assert.equal(targets.length, names.length, 'every interaction produced its one target');
  const byName = new Map(
    targets.map((target) => [target.targetUrl.slice(target.targetUrl.lastIndexOf('/') + 1), target]),
  );
  const target = (name: (typeof names)[number]) => {
    const found = byName.get(name);
    assert.ok(found !== undefined, `target ${name} exists`);
    return found;
  };
  const clearOutcome = {
    endpoint: undefined,
    statusCode: undefined,
    statusUrl: undefined,
    lastReason: undefined,
    lastError: undefined,
    nextAttemptAt: undefined,
  };

  w.clock.advance(60_000);
  const now = w.clock.now();
  const future = new Date(now.getTime() + 60 * 60 * 1_000);
  const untouchedBefore = new Map<string, ReturnType<typeof target>>();

  // An unsent target is awaiting delivery now even when a leftover retry time is in the future.
  await w.repo.updateTarget({
    ...target('unsent'),
    ...clearOutcome,
    state: 'unsent',
    attempts: 2,
    nextAttemptAt: future,
  });
  // An errored target whose retry is far in the future is the one force must reach.
  await w.repo.updateTarget({
    ...target('future'),
    ...clearOutcome,
    state: 'error',
    attempts: 4,
    lastAttemptAt: new Date(now.getTime() - 5_000),
    nextAttemptAt: future,
    lastReason: 'rate-limited',
    lastError: 'destination rate-limited',
    statusCode: 429,
  });
  // Terminal states that neither ordinary nor forced delivery may revive.
  await w.repo.updateTarget({
    ...target('skipped'),
    ...clearOutcome,
    state: 'skipped',
    attempts: 3,
    lastAttemptAt: new Date(now.getTime() - 10_000),
    lastReason: 'no-endpoint',
  });
  await w.repo.updateTarget({
    ...target('failed'),
    ...clearOutcome,
    state: 'failed',
    attempts: 5,
    lastAttemptAt: new Date(now.getTime() - 20_000),
    lastReason: 'client-error',
    lastError: 'destination answered 404',
    statusCode: 404,
  });
  for (const name of ['sent', 'skipped', 'failed'] as const) {
    const snapshot = await w.repo.getTarget(target(name).id);
    assert.ok(snapshot !== undefined);
    untouchedBefore.set(name, snapshot);
  }

  // Ordinary delivery keeps the time predicate: only the unsent target is due.
  const ordinary = await w.pipeline.deliverPending();
  assert.deepEqual(ordinary, { attempted: 1, sent: 1, skipped: 0, failed: 0, errored: 0 });
  assert.deepEqual(
    transport.requests.slice(5).map((request) => request.target),
    [targetUrl('unsent')],
    'the ordinary pass attempted the unsent target alone',
  );
  const futureAfterOrdinary = await w.repo.getTarget(target('future').id);
  assert.ok(futureAfterOrdinary !== undefined);
  assert.equal(futureAfterOrdinary.state, 'error');
  assert.equal(futureAfterOrdinary.attempts, 4, 'the future retry was not attempted by the ordinary pass');
  assert.equal(futureAfterOrdinary.nextAttemptAt?.toISOString(), future.toISOString());

  // Put the unsent target back, then force the pass.
  const unsentAfterOrdinary = await w.repo.getTarget(target('unsent').id);
  assert.ok(unsentAfterOrdinary !== undefined);
  await w.repo.updateTarget({
    ...unsentAfterOrdinary,
    ...clearOutcome,
    state: 'unsent',
    attempts: 2,
    lastAttemptAt: new Date(now.getTime() - 30_000),
    nextAttemptAt: future,
  });
  for (const name of ['sent', 'skipped', 'failed'] as const) {
    const snapshot = await w.repo.getTarget(target(name).id);
    assert.ok(snapshot !== undefined);
    untouchedBefore.set(name, snapshot);
  }
  const requestsBeforeForced = transport.requests.length;
  phase = 'forced';

  const forced = await w.pipeline.deliverPending({ force: true });
  assert.deepEqual(forced, { attempted: 2, sent: 1, skipped: 0, failed: 0, errored: 1 });
  assert.deepEqual(
    transport.requests.slice(requestsBeforeForced).map((request) => request.target),
    [targetUrl('unsent'), targetUrl('future')],
    'the forced pass attempted every unsent and error target in creation order',
  );

  const unsentAfterForced = await w.repo.getTarget(target('unsent').id);
  assert.ok(unsentAfterForced !== undefined);
  assert.equal(unsentAfterForced.state, 'sent');
  assert.equal(unsentAfterForced.attempts, 3, 'the forced attempt incremented the existing count');
  assert.equal(unsentAfterForced.lastAttemptAt?.toISOString(), now.toISOString());
  assert.equal(unsentAfterForced.endpoint, 'https://own.example/webmention');
  assert.equal(unsentAfterForced.statusCode, 200);
  assert.equal(unsentAfterForced.lastReason, undefined);
  assert.equal(unsentAfterForced.lastError, undefined);
  assert.equal(unsentAfterForced.nextAttemptAt, undefined);

  const futureAfterForced = await w.repo.getTarget(target('future').id);
  assert.ok(futureAfterForced !== undefined);
  assert.equal(futureAfterForced.state, 'error');
  assert.equal(futureAfterForced.attempts, 5, 'the forced attempt incremented the existing count');
  assert.equal(futureAfterForced.lastAttemptAt?.toISOString(), now.toISOString());
  assert.equal(futureAfterForced.statusCode, 500);
  assert.equal(futureAfterForced.lastReason, 'server-error');
  assert.equal(futureAfterForced.lastError, 'destination server-error');
  assert.equal(
    futureAfterForced.nextAttemptAt?.toISOString(),
    new Date(now.getTime() + 960_000).toISOString(),
    'the fifth attempt schedules the normal doubled back-off',
  );

  for (const name of ['sent', 'skipped', 'failed'] as const) {
    const after = await w.repo.getTarget(target(name).id);
    assert.ok(after !== undefined);
    assert.deepEqual(after, untouchedBefore.get(name), `${name} stays untouched by the forced pass`);
  }

  // Straight after the forced pass, ordinary delivery still waits for the new retry time.
  phase = 'recover';
  const requestsBeforeOrdinaryAgain = transport.requests.length;
  const ordinaryAgain = await w.pipeline.deliverPending();
  assert.deepEqual(ordinaryAgain, { attempted: 0, sent: 0, skipped: 0, failed: 0, errored: 0 });
  assert.equal(transport.requests.length, requestsBeforeOrdinaryAgain);

  // Once the back-off written by the forced attempt elapses, ordinary delivery picks it up again.
  w.clock.set(futureAfterForced.nextAttemptAt ?? now);
  const recovered = await w.pipeline.deliverPending();
  assert.deepEqual(recovered, { attempted: 1, sent: 1, skipped: 0, failed: 0, errored: 0 });
  const sentAfterRecovery = await w.repo.getTarget(target('future').id);
  assert.ok(sentAfterRecovery !== undefined);
  assert.equal(sentAfterRecovery.state, 'sent');
  assert.equal(sentAfterRecovery.attempts, 6);
});

test('a rate limit waits at least as long as the destination asked', async () => {
  const { w } = await deliverOne(() => erroredOutcome('rate-limited', 10 * 60_000));
  const [target] = await w.repo.listTargets(await onlyPageId(w));

  assert.equal(target?.lastReason, 'rate-limited');
  assert.equal(
    target?.nextAttemptAt?.toISOString(),
    new Date('2026-01-01T00:10:00.000Z').toISOString(),
  );
});

test('the back-off doubles per attempt and stops at the ceiling', () => {
  const backoff = { baseMs: 1_000, maxMs: 4_000 };

  assert.deepEqual(
    [1, 2, 3, 4, 5].map((attempts) => backoffDelayMs(attempts, backoff)),
    [1_000, 2_000, 4_000, 4_000, 4_000],
  );
  assert.equal(defaultDeliveryBackoff.maxMs, 6 * 60 * 60 * 1_000);
});

test('the transport is handed the source page URL and the target, unmodified', async () => {
  const transport = new ScriptedTransport();
  const w = await walkthrough({ items: [likeItem()], transport });
  await w.pipeline.recordPoll(w.account.id);

  assert.deepEqual(transport.requests, [{ source: TARGET_URL, target: TARGET }]);
});

test('a manual resend stages the target as due with no stale outcome while the next attempt runs', async () => {
  let release!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const transport: DeliveryTransport = {
    async deliver() {
      calls += 1;
      if (calls === 1) {
        return {
          kind: 'failed',
          reason: 'client-error',
          error: 'the endpoint answered 404',
          statusCode: 404,
          endpoint: 'https://own.example/webmention',
        };
      }
      markStarted();
      await gate;
      return sentOutcome(200);
    },
  };
  const w = await walkthrough({ items: [likeItem()], transport });
  await w.pipeline.recordPoll(w.account.id);
  const [target] = await w.repo.listTargets(await onlyPageId(w));
  assert.ok(target !== undefined);
  assert.equal(target.state, 'failed');

  const resending = w.pipeline.resendTarget(target.id);
  await started;
  const staged = await w.repo.getTarget(target.id);
  assert.equal(staged?.state, 'unsent');
  assert.equal(staged?.attempts, 1, 'the attempt in flight has not been counted yet');
  assert.equal(staged?.lastReason, undefined);
  assert.equal(staged?.lastError, undefined);
  assert.equal(staged?.statusCode, undefined);
  assert.equal(staged?.endpoint, undefined);
  assert.equal(staged?.nextAttemptAt, undefined);
  release();

  const updated = await resending;
  assert.equal(updated?.state, 'sent');
  assert.equal(updated?.attempts, 2);
  assert.equal(updated?.statusCode, 200);
});

async function onlyPageId(w: Walkthrough): Promise<string> {
  const [page] = await sourcePages(w);
  assert.ok(page !== undefined, 'a source page exists');
  return page.id;
}
