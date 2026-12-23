import { test } from 'node:test';
import assert from 'node:assert/strict';

import { WriteChannel } from '../../src/repository/write-channel.ts';

test('writes run one at a time, in the order they were submitted', async () => {
  const channel = new WriteChannel();
  const order: string[] = [];
  let inFlight = 0;
  let mostAtOnce = 0;

  const write = (name: string, delayMs: number) =>
    channel.run(async () => {
      inFlight += 1;
      mostAtOnce = Math.max(mostAtOnce, inFlight);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      inFlight -= 1;
      order.push(name);
      return name;
    });

  const results = await Promise.all([write('first', 5), write('second', 0), write('third', 0)]);

  assert.deepEqual(results, ['first', 'second', 'third']);
  assert.deepEqual(order, ['first', 'second', 'third'], 'submission order is preserved');
  assert.equal(mostAtOnce, 1, 'a slow write holds the lane');
});

test('a write that throws settles its own promise and leaves the lane open', async () => {
  const channel = new WriteChannel();
  const failing = channel.run(() => {
    throw new Error('the write failed');
  });
  const behind = channel.run(() => 'the write behind it ran');

  await assert.rejects(() => failing, /the write failed/);
  assert.equal(await behind, 'the write behind it ran');
  await channel.drain();
});

test('a closed channel refuses new writes while the queued ones still finish', async () => {
  const channel = new WriteChannel();
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const queued = channel.run(async () => {
    await gate;
    return 'queued before the close';
  });
  channel.close();

  await assert.rejects(() => channel.run(() => 'submitted after the close'), /closed/);
  release();
  assert.equal(await queued, 'queued before the close');
  await channel.drain();
});
