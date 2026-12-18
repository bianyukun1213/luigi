import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { DeliveryState } from '../repository/interface.ts';
import { backoffDelayMs, defaultDeliveryBackoff } from './delivery.ts';
import type { DeliveryTransport } from './transport.ts';
import {
  ScriptedTransport,
  erroredOutcome,
  failedOutcome,
  sentOutcome,
  skippedOutcome,
} from '../fixtures/test-doubles.ts';
import { item, link, sourcePages, walkthrough, type Walkthrough } from '../fixtures/harness.ts';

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
