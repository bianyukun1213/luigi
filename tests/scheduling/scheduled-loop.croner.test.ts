import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';

import { ScheduledLoop, cronerWaitUntil } from '../../src/scheduling/scheduled-loop.ts';

/**
 * The default Croner wait adapter against real time: a date that arrives, an
 * abort that cuts the wait short, and no timer left behind either way.
 */

/** Pending Node timers right now, used to prove an aborted wait left none behind. */
function pendingTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

test('the Croner wait resolves once the absolute date arrives', async () => {
  const at = new Date(Date.now() + 40);
  const signal = new AbortController().signal;

  await cronerWaitUntil(at, signal);

  assert.ok(Date.now() + 2 >= at.getTime(), 'the wait did not return before its date');
  assert.equal(getEventListeners(signal, 'abort').length, 0, 'the abort listener was removed');
});

test('aborting the Croner wait resolves it normally and leaves no pending timer', async () => {
  const baseline = pendingTimers();
  const controller = new AbortController();
  const waiting = cronerWaitUntil(new Date(Date.now() + 60_000), controller.signal);

  assert.equal(pendingTimers(), baseline + 1, 'the wait owns exactly one timer');
  controller.abort();
  await waiting;

  assert.equal(pendingTimers(), baseline, 'the aborted job was stopped and its timer cleared');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'the abort listener was removed');
});

test('a signal that is already aborted returns at once and creates no job', async () => {
  const baseline = pendingTimers();

  await cronerWaitUntil(new Date(Date.now() + 60_000), AbortSignal.abort());

  assert.equal(pendingTimers(), baseline, 'no timer was created');
});

test('a date that has already passed resolves without waiting it out', async () => {
  const baseline = pendingTimers();
  const signal = new AbortController().signal;
  const before = Date.now();

  await cronerWaitUntil(new Date(before - 5_000), signal);

  assert.ok(Date.now() - before < 1_000, 'an elapsed date resolved promptly');
  assert.equal(getEventListeners(signal, 'abort').length, 0, 'the abort listener was removed');
  assert.equal(pendingTimers(), baseline, 'no timer was left behind');
});

test('a loop using the default wait stops promptly and leaves no timer behind', async () => {
  const baseline = pendingTimers();
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    intervalMs: 60_000,
    failureMessage: 'a pass failed',
  });

  loop.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(passes, 1);
  assert.equal(pendingTimers(), baseline + 1, 'the loop waits on one Croner job');

  await loop.stop();

  assert.equal(pendingTimers(), baseline, 'stopping the loop stopped its Croner job');
});
