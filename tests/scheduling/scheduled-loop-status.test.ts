import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ControllableWait,
  FakeClock,
  deferred,
  settle,
} from '../support/doubles/test-doubles.ts';
import type {
  ScheduledLoopPassContext,
  ScheduledLoopStatus,
} from '../../src/scheduling/scheduled-loop.ts';
import { ScheduledLoop } from '../../src/scheduling/scheduled-loop.ts';

/**
 * The reusable loop's observable runtime status and its force-carrying pass
 * context. Time is a fake clock and waits are controlled by hand: every
 * assertion is a snapshot of the public `status()` between passes, at waits
 * and while a pass is in flight.
 */

const START = '2026-01-01T00:00:00.000Z';
const INTERVAL_MS = 30_000;

function emptyStatus(): ScheduledLoopStatus {
  return {
    running: false,
    pendingWake: false,
    pendingForce: false,
    nextCheckAt: undefined,
    lastStartedAt: undefined,
    lastFinishedAt: undefined,
    lastOutcome: undefined,
    lastError: undefined,
  };
}

test('a fresh loop reports an empty, idle runtime status', () => {
  const loop = new ScheduledLoop({
    run: async () => undefined,
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
  });

  assert.deepEqual(loop.status(), emptyStatus());
});

test('status follows one pass from start through its wait, and wake clears the next check target while queued', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const gate = deferred<string>();
  const contexts: ScheduledLoopPassContext[] = [];
  const loop = new ScheduledLoop({
    run: async (context) => {
      contexts.push(context);
      if (contexts.length === 1) return gate.promise;
      return 'second result';
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  assert.deepEqual(contexts, [{ force: false }], 'the first pass is ordinary');
  let status = loop.status();
  assert.equal(status.running, true);
  assert.equal(status.pendingWake, false);
  assert.equal(status.pendingForce, false);
  assert.equal(status.nextCheckAt, undefined, 'no timer target while a pass runs');
  assert.equal(status.lastStartedAt?.toISOString(), START, 'the start time comes from the injected clock');
  assert.equal(status.lastFinishedAt, undefined);
  assert.equal(status.lastOutcome, undefined);
  assert.equal(status.lastError, undefined);

  clock.advance(5_000);
  gate.resolve('first result');
  await settle();

  status = loop.status();
  assert.equal(status.running, false);
  assert.equal(status.lastStartedAt?.toISOString(), START);
  assert.equal(status.lastFinishedAt?.toISOString(), '2026-01-01T00:00:05.000Z');
  assert.equal(status.lastOutcome, 'first result');
  assert.equal(status.lastError, undefined);
  assert.equal(waits.calls.length, 1);
  assert.equal(
    status.nextCheckAt?.toISOString(),
    waits.calls[0]?.at.toISOString(),
    'nextCheckAt is the exact target handed to the wait',
  );
  assert.equal(status.nextCheckAt?.toISOString(), '2026-01-01T00:00:35.000Z');

  loop.wake();
  status = loop.status();
  assert.equal(status.pendingWake, true);
  assert.equal(status.pendingForce, false);
  assert.equal(status.nextCheckAt, undefined, 'a pending wake leaves no next check target');
  await settle();

  status = loop.status();
  assert.equal(status.running, false, 'the woken pass ran to completion');
  assert.equal(status.pendingWake, false, 'the queued pass consumed the pending wake');
  assert.equal(status.pendingForce, false);
  assert.equal(status.lastStartedAt?.toISOString(), '2026-01-01T00:00:05.000Z');
  assert.equal(status.lastFinishedAt?.toISOString(), '2026-01-01T00:00:05.000Z');
  assert.equal(status.lastOutcome, 'second result');
  assert.equal(waits.calls.length, 2, 'the loop waited again after the woken pass');
  assert.equal(status.nextCheckAt?.toISOString(), waits.calls[1]?.at.toISOString());
  assert.deepEqual(
    contexts.map((context) => context.force),
    [false, false],
    'a bare wake is an ordinary pass',
  );
  await loop.stop();
});

test('nextCheckAt equals the capped due target handed to the wait in due-driven mode', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  let queries = 0;
  const loop = new ScheduledLoop({
    run: async () => 'done',
    nextDueAt: async () => {
      queries += 1;
      return new Date(clock.now().getTime() + (queries === 1 ? 4_000 : 60_000));
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(loop.status().nextCheckAt?.toISOString(), '2026-01-01T00:00:04.000Z');
  assert.equal(loop.status().nextCheckAt?.toISOString(), waits.calls[0]?.at.toISOString());

  await waits.fire(clock);
  assert.equal(waits.calls.length, 2);
  assert.equal(
    waits.calls[1]?.at.toISOString(),
    '2026-01-01T00:00:34.000Z',
    'a due time beyond the ceiling is capped at now plus the idle ceiling',
  );
  assert.equal(loop.status().nextCheckAt?.toISOString(), waits.calls[1]?.at.toISOString());
  await loop.stop();
});

test('a wake during a pass is queued, force is sticky, and each follow-up pass receives the merged context', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const gates = [deferred(), deferred(), deferred(), deferred()];
  const contexts: ScheduledLoopPassContext[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const loop = new ScheduledLoop({
    run: async (context) => {
      contexts.push(context);
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      try {
        await gates[contexts.length - 1]?.promise;
      } finally {
        inFlight -= 1;
      }
      return `pass ${contexts.length}`;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.deepEqual(contexts, [{ force: false }]);

  loop.wake();
  let status = loop.status();
  assert.equal(status.running, true);
  assert.equal(status.pendingWake, true);
  assert.equal(status.pendingForce, false);
  assert.equal(status.nextCheckAt, undefined);

  loop.wake({ force: true });
  status = loop.status();
  assert.equal(status.pendingWake, true);
  assert.equal(status.pendingForce, true, 'a forced request makes the queued pass forced');

  gates[0]?.resolve();
  await settle();
  assert.deepEqual(
    contexts.map((context) => context.force),
    [false, true],
    'the pending pass starts immediately after the in-flight one and is forced',
  );
  status = loop.status();
  assert.equal(status.running, true);
  assert.equal(status.pendingWake, false, 'starting the queued pass consumes the pending wake');
  assert.equal(status.pendingForce, false, 'and its pending force flag');
  assert.equal(status.lastOutcome, 'pass 1');
  assert.equal(waits.calls.length, 0, 'no wait between the pass and its queued follow-up');

  loop.wake({ force: true });
  loop.wake();
  status = loop.status();
  assert.equal(status.pendingWake, true);
  assert.equal(status.pendingForce, true, 'a later ordinary wake never clears a pending force');

  gates[1]?.resolve();
  await settle();
  assert.deepEqual(
    contexts.map((context) => context.force),
    [false, true, true],
  );

  loop.wake();
  status = loop.status();
  assert.equal(status.pendingWake, true);
  assert.equal(status.pendingForce, false, 'an ordinary wake after a forced pass is ordinary');

  gates[2]?.resolve();
  await settle();
  assert.deepEqual(
    contexts.map((context) => context.force),
    [false, true, true, false],
  );

  gates[3]?.resolve();
  await settle();
  status = loop.status();
  assert.equal(status.running, false);
  assert.equal(status.pendingWake, false);
  assert.equal(status.pendingForce, false);
  assert.equal(status.lastOutcome, 'pass 4');
  assert.equal(waits.calls.length, 1, 'the loop waits normally once no pass is queued');
  assert.equal(status.nextCheckAt?.toISOString(), waits.calls[0]?.at.toISOString());
  assert.equal(mostInFlight, 1, 'passes never overlap');
  await loop.stop();
});

test('a forced wake during the wait runs a forced pass at once', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const contexts: ScheduledLoopPassContext[] = [];
  const loop = new ScheduledLoop({
    run: async (context) => {
      contexts.push(context);
      return 'ok';
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(waits.calls.length, 1);
  loop.wake({ force: true });
  await settle();

  assert.deepEqual(
    contexts.map((context) => context.force),
    [false, true],
  );
  assert.equal(waits.calls.length, 2);
  assert.equal(loop.status().nextCheckAt?.toISOString(), waits.calls[1]?.at.toISOString());
  await loop.stop();
});

test('a failed pass records the error and finish time, keeps the earlier outcome, waits the idle ceiling, and a later success clears the error', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
      if (passes === 1) return 'first outcome';
      if (passes === 2) throw new Error('the store is busy');
      return 'third outcome';
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(loop.status().lastOutcome, 'first outcome');

  clock.advance(INTERVAL_MS);
  await waits.fire(clock);
  let status = loop.status();
  assert.equal(passes, 2);
  assert.equal(status.running, false, 'the loop keeps running after a failed pass');
  assert.equal(status.lastStartedAt?.toISOString(), '2026-01-01T00:00:30.000Z');
  assert.equal(status.lastFinishedAt?.toISOString(), '2026-01-01T00:00:30.000Z');
  assert.equal(status.lastError, 'the store is busy');
  assert.equal(status.lastOutcome, 'first outcome', 'the last successful outcome is kept');
  assert.equal(waits.calls.length, 2);
  assert.equal(
    status.nextCheckAt?.toISOString(),
    waits.calls[1]?.at.toISOString(),
    'the failed pass still hands the idle wait target to the wait',
  );
  assert.equal(status.nextCheckAt?.toISOString(), '2026-01-01T00:01:00.000Z');

  clock.advance(INTERVAL_MS);
  await waits.fire(clock);
  status = loop.status();
  assert.equal(passes, 3);
  assert.equal(status.lastError, undefined, 'a later successful pass clears the error');
  assert.equal(status.lastOutcome, 'third outcome');
  assert.equal(status.lastFinishedAt?.toISOString(), '2026-01-01T00:01:00.000Z');
  assert.equal(status.nextCheckAt?.toISOString(), waits.calls[2]?.at.toISOString());
  assert.equal(status.nextCheckAt?.toISOString(), '2026-01-01T00:01:30.000Z');
  await loop.stop();
});

test('a wake queued behind a failing pass still runs the follow-up pass', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const gate = deferred();
  let passes = 0;
  const contexts: ScheduledLoopPassContext[] = [];
  const loop = new ScheduledLoop({
    run: async (context) => {
      passes += 1;
      contexts.push(context);
      if (passes === 1) {
        await gate.promise;
        throw new Error('first pass failed');
      }
      return 'recovered';
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  loop.wake({ force: true });
  gate.resolve();
  await settle();

  assert.equal(passes, 2, 'the queued pass ran despite the failure');
  assert.deepEqual(contexts.map((context) => context.force), [false, true]);
  assert.equal(loop.status().lastError, undefined, 'the success cleared the earlier error');
  assert.equal(loop.status().lastOutcome, 'recovered');
  assert.equal(waits.calls.length, 1);
  await loop.stop();
});

test('a failing due-time query is not a pass failure and waits the idle ceiling; nextCheckAt matches that fallback wait', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  let queries = 0;
  const loop = new ScheduledLoop({
    run: async () => 'ok',
    nextDueAt: async () => {
      queries += 1;
      if (queries === 1) throw new Error('the store is unavailable');
      return new Date(clock.now().getTime() + 4_000);
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'the loop could not complete a pass',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  let status = loop.status();
  assert.equal(status.lastError, undefined, 'the due-time query failure is not a pass error');
  assert.equal(status.lastOutcome, 'ok');
  assert.equal(status.nextCheckAt?.toISOString(), '2026-01-01T00:00:30.000Z');
  assert.equal(status.nextCheckAt?.toISOString(), waits.calls[0]?.at.toISOString());

  await waits.fire(clock);
  assert.equal(queries, 2);
  status = loop.status();
  assert.equal(status.nextCheckAt?.toISOString(), waits.calls[1]?.at.toISOString());
  assert.equal(status.nextCheckAt?.toISOString(), '2026-01-01T00:00:34.000Z');
  await loop.stop();
});

test('a rejected wait still runs another pass and nextCheckAt follows the next wait target', async () => {
  const clock = new FakeClock(START);
  const controllable = new ControllableWait();
  let waits = 0;
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
      return `pass ${passes}`;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: (at, signal) => {
      waits += 1;
      if (waits === 1) return Promise.reject(new Error('the timer could not be scheduled'));
      return controllable.waitUntil(at, signal);
    },
  });

  loop.start();
  await settle();
  assert.equal(passes, 2, 'the loop ran another pass at once');
  assert.equal(controllable.calls.length, 1);
  const status = loop.status();
  assert.equal(status.nextCheckAt?.toISOString(), controllable.calls[0]?.at.toISOString());
  assert.equal(status.lastError, undefined, 'a rejected wait is logged but leaves the last pass error clear');
  assert.equal(status.lastOutcome, 'pass 2');
  await loop.stop();
});

test('stop clears the pending wake flags and the next check target while keeping the last pass facts', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const loop = new ScheduledLoop({
    run: async () => 'done',
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(loop.status().nextCheckAt?.toISOString(), '2026-01-01T00:00:30.000Z');
  await loop.stop();

  const stopped = loop.status();
  assert.equal(stopped.running, false);
  assert.equal(stopped.pendingWake, false);
  assert.equal(stopped.pendingForce, false);
  assert.equal(stopped.nextCheckAt, undefined, 'the cancelled timer is no longer a next check');
  assert.equal(stopped.lastStartedAt?.toISOString(), START);
  assert.equal(stopped.lastFinishedAt?.toISOString(), START);
  assert.equal(stopped.lastOutcome, 'done');

  const fresh = new ScheduledLoop({
    run: async () => 'new process',
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });
  assert.deepEqual(fresh.status(), emptyStatus(), 'a newly started process has no runtime history');
});
