import { test } from 'node:test';
import assert from 'node:assert/strict';

import { item, link, walkthrough } from '../support/harness/harness.ts';
import { NoopTransport } from '../../src/delivery/noop-transport.ts';

const OWN = 'https://own.example';

test('a no-op transport advances targets to skipped and sends nothing anywhere', async () => {
  const w = await walkthrough({
    items: [item({ id: 'like-1', classified: 'like-of', links: [link(`${OWN}/post/1`)] })],
    transport: new NoopTransport(),
  });

  const poll = await w.pipeline.recordPoll(w.account.id);

  assert.deepEqual(poll.delivery, {
    attempted: 1,
    sent: 0,
    skipped: 1,
    failed: 0,
    errored: 0,
  });

  const [target] = poll.targetsCreated;
  assert.ok(target !== undefined);
  const stored = await w.repo.getTarget(target.id);
  assert.equal(stored?.state, 'skipped');
  assert.equal(stored?.lastReason, 'delivery-disabled');
  assert.equal(stored?.attempts, 1);
  assert.equal(stored?.endpoint, undefined, 'nothing was consulted to find an endpoint');

  const second = await w.pipeline.deliverPending();
  assert.equal(second.attempted, 0, 'a skipped target is not retried');
});
