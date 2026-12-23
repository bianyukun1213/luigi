import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SOURCE_PAGE_REFRESH_TTL_MS,
  SourcePageRefreshQueue,
  pruneExpiredLastFinished,
} from '../../src/core/source-page-refresh-queue.ts';

/** Let the queue's microtask drain and the refresh settle. */
async function settled(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

test('last-finished pruning keeps entries inside the TTL and drops entries at or beyond the boundary', () => {
  const now = 1_000_000;
  const lastFinished = new Map<string, number>([
    ['inside', now - (SOURCE_PAGE_REFRESH_TTL_MS - 1)],
    ['boundary', now - SOURCE_PAGE_REFRESH_TTL_MS],
    ['expired', now - SOURCE_PAGE_REFRESH_TTL_MS - 5],
  ]);

  pruneExpiredLastFinished(lastFinished, now);

  assert.deepEqual(
    [...lastFinished.keys()],
    ['inside'],
    'only interactions whose TTL still suppresses a refresh remain tracked',
  );
});

test('a finished refresh suppresses the interaction until exactly the TTL, then the next request enqueues again', async () => {
  let now = 0;
  let runs = 0;
  const queue = new SourcePageRefreshQueue({
    run: async () => {
      runs += 1;
    },
    now: () => now,
  });
  const work = { interactionId: 'interaction-1', opaqueId: 'opaque-1' };

  assert.equal(queue.enqueue(work), true);
  await settled();
  assert.equal(runs, 1);

  now = SOURCE_PAGE_REFRESH_TTL_MS - 1;
  assert.equal(queue.enqueue(work), false, 'one millisecond before the TTL nothing is enqueued');
  await settled();
  assert.equal(runs, 1);

  now = SOURCE_PAGE_REFRESH_TTL_MS;
  assert.equal(queue.enqueue(work), true, 'at exactly the TTL the next request is eligible');
  await settled();
  assert.equal(runs, 2);
});
