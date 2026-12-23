import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CollectingLogger,
  ControllableWait,
  FakeClock,
  deferred,
  one,
  settle,
} from '../support/doubles/test-doubles.ts';
import { ScheduledLoop } from '../../src/scheduling/scheduled-loop.ts';

/**
 * The loop's public contract: which pass runs, when the next wait targets,
 * which failures are logged, when stop resolves. Time is a fake clock and a
 * controllable wait; nothing here waits on a real timer.
 */

const START = '2026-01-01T00:00:00.000Z';
const INTERVAL_MS = 30_000;

test('start runs the first pass immediately and waits the full interval after the pass completes', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const passes: number[] = [];
  const first = deferred();
  const loop = new ScheduledLoop({
    run: async () => {
      passes.push(clock.now().getTime());
      if (passes.length === 1) await first.promise;
      return 'a result the loop ignores';
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  assert.equal(passes.length, 1, 'the first pass starts within start()');
  assert.equal(waits.calls.length, 0, 'no wait is scheduled while the first pass runs');

  clock.advance(5_000);
  first.resolve();
  await settle();

  assert.equal(waits.calls.length, 1);
  assert.equal(
    waits.calls[0]?.at.toISOString(),
    '2026-01-01T00:00:35.000Z',
    'the wait is measured from when the pass completed',
  );
  assert.equal(waits.calls[0]?.signal.aborted, false);

  await waits.fire(clock);
  assert.equal(passes.length, 2, 'the next pass runs when the date arrives');
  assert.equal(waits.calls.length, 2, 'and then the loop waits again');
  assert.equal(waits.calls[1]?.at.toISOString(), '2026-01-01T00:01:05.000Z');

  await loop.stop();
});

test('due-driven mode waits for the earlier of the due time and the idle ceiling, querying after every pass', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const fromNow = (ms: number): Date => new Date(clock.now().getTime() + ms);
  let queries = 0;
  const loop = new ScheduledLoop({
    run: async () => {},
    nextDueAt: async () => {
      queries += 1;
      if (queries === 1) return fromNow(4_000);
      if (queries === 2) return fromNow(60_000);
      if (queries === 3) return fromNow(12_000);
      return fromNow(INTERVAL_MS);
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(queries, 1, 'the due time is queried after the pass');
  assert.equal(waits.calls[0]?.at.toISOString(), '2026-01-01T00:00:04.000Z', 'a near due time is honoured');

  await waits.fire(clock);
  assert.equal(queries, 2, 'the due time is queried again after the next pass');
  assert.equal(
    waits.calls[1]?.at.toISOString(),
    '2026-01-01T00:00:34.000Z',
    'a far due time is capped at now plus the idle interval',
  );

  await waits.fire(clock);
  assert.equal(queries, 3);
  assert.equal(waits.calls[2]?.at.toISOString(), '2026-01-01T00:00:46.000Z');

  await waits.fire(clock);
  assert.equal(queries, 4);
  assert.equal(
    waits.calls[3]?.at.toISOString(),
    '2026-01-01T00:01:16.000Z',
    'a due time equal to the ceiling waits the same instant once',
  );

  await loop.stop();
});

test('a missing, current or past due time waits the full idle interval', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  let queries = 0;
  const loop = new ScheduledLoop({
    run: async () => {},
    nextDueAt: async () => {
      queries += 1;
      if (queries === 1) return undefined;
      if (queries === 2) return new Date(clock.now().getTime());
      return new Date(clock.now().getTime() - 5_000);
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(waits.calls[0]?.at.toISOString(), '2026-01-01T00:00:30.000Z', 'no due time');

  await waits.fire(clock);
  assert.equal(queries, 2);
  assert.equal(waits.calls[1]?.at.toISOString(), '2026-01-01T00:01:00.000Z', 'due exactly now');

  await waits.fire(clock);
  assert.equal(queries, 3);
  assert.equal(waits.calls[2]?.at.toISOString(), '2026-01-01T00:01:30.000Z', 'due in the past');

  await loop.stop();
});

test('wake during the wait cancels it, runs a pass at once, and later waits get a fresh signal', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(passes, 1);
  assert.equal(waits.calls.length, 1);
  const firstSignal = waits.calls[0]?.signal;
  assert.ok(firstSignal !== undefined);

  loop.wake();
  assert.equal(firstSignal.aborted, true, 'the current wait was cancelled');
  await settle();
  assert.equal(passes, 2, 'the wake ran another pass without waiting for the date');
  assert.equal(waits.calls.length, 2, 'the loop waits again after that pass');
  const secondSignal = waits.calls[1]?.signal;
  assert.ok(secondSignal !== undefined);
  assert.notEqual(secondSignal, firstSignal, 'each wait has its own signal');
  assert.equal(secondSignal.aborted, false, 'an earlier wake cannot abort a later wait');
  assert.equal(waits.calls[1]?.at.toISOString(), '2026-01-01T00:00:30.000Z');

  await loop.stop();
});

test('a wake during a pass runs one immediate follow-up pass and repeated wakes collapse', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const gates = [deferred(), deferred()];
  let passes = 0;
  let inFlight = 0;
  let mostInFlight = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      try {
        await gates[passes - 1]?.promise;
      } finally {
        inFlight -= 1;
      }
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(passes, 1);
  loop.wake();
  loop.wake();
  loop.wake();
  assert.equal(passes, 1, 'a wake does not start a pass beside the one in flight');
  assert.equal(waits.calls.length, 0);

  gates[0]?.resolve();
  await settle();
  assert.equal(passes, 2, 'the current pass is followed by exactly one more');
  assert.equal(waits.calls.length, 0, 'the follow-up pass starts without waiting');

  gates[1]?.resolve();
  await settle();
  assert.equal(passes, 2, 'the repeated wakes queued no further passes');
  assert.equal(waits.calls.length, 1, 'the loop waits normally after the follow-up pass');
  assert.equal(mostInFlight, 1, 'passes never overlap');

  await loop.stop();
});

test('a wake during the due-time query runs another pass without waiting', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const query = deferred<Date | undefined>();
  let passes = 0;
  let queries = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    nextDueAt: () => {
      queries += 1;
      return queries === 1 ? query.promise : Promise.resolve(undefined);
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(passes, 1);
  assert.equal(queries, 1);
  loop.wake();
  loop.wake();
  query.resolve(new Date(clock.now().getTime() + 5_000));
  await settle();

  assert.equal(passes, 2, 'the pending wake becomes an immediate pass once the query settles');
  assert.equal(queries, 2, 'the next pass queries its due time again');
  assert.equal(waits.calls.length, 1, 'only the later pass waits');
  assert.equal(waits.calls[0]?.at.toISOString(), '2026-01-01T00:00:30.000Z');

  await loop.stop();
});

test('wake before start and after stop does nothing', async () => {
  const waits = new ControllableWait();
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    waitUntil: waits.waitUntil,
  });

  loop.wake();
  await settle();
  assert.equal(passes, 0, 'a wake before start runs nothing');
  assert.equal(waits.calls.length, 0, 'and creates no wait');

  loop.start();
  await settle();
  assert.equal(passes, 1);
  const stopped = loop.stop();
  loop.wake();
  await stopped;
  await settle();
  assert.equal(passes, 1, 'a wake after stop starts no pass');
  assert.equal(waits.calls.length, 1, 'and creates no new wait');
});

test('a failing pass is logged with the configured message and error text, then the loop waits the idle interval', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const logger = new CollectingLogger();
  let passes = 0;
  let queries = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
      if (passes === 1) throw new Error('the store is busy');
      return 'ignored';
    },
    nextDueAt: async () => {
      queries += 1;
      return new Date(clock.now().getTime() + 4_000);
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a delivery pass failed',
    clock,
    logger,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();

  const failure = one(logger.entries, 'a delivery pass failed');
  assert.equal(failure.level, 'error');
  assert.deepEqual(failure.data, { error: 'Error: the store is busy' });
  assert.equal(queries, 0, 'the due query is skipped for the iteration whose pass failed');
  assert.equal(waits.calls.length, 1);
  assert.equal(
    waits.calls[0]?.at.toISOString(),
    '2026-01-01T00:00:30.000Z',
    'the failed iteration waits the idle interval',
  );

  await waits.fire(clock);
  assert.equal(passes, 2, 'the loop kept running after the failure');
  assert.equal(queries, 1, 'the next successful pass queries its due time again');
  assert.equal(waits.calls[1]?.at.toISOString(), '2026-01-01T00:00:34.000Z');
  assert.equal(logger.entries.length, 1, 'the successful pass logs nothing');

  await loop.stop();
});

test('a failing due-time query is logged with the same failure message and falls back to the idle interval', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const logger = new CollectingLogger();
  let queries = 0;
  const loop = new ScheduledLoop({
    run: async () => {},
    nextDueAt: async () => {
      queries += 1;
      if (queries === 1) throw new Error('the store is unavailable');
      return new Date(clock.now().getTime() + 4_000);
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'the poll loop could not complete a pass',
    clock,
    logger,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();

  const failure = one(logger.entries, 'the poll loop could not complete a pass');
  assert.equal(failure.level, 'error');
  assert.deepEqual(failure.data, { error: 'Error: the store is unavailable' });
  assert.equal(waits.calls[0]?.at.toISOString(), '2026-01-01T00:00:30.000Z');

  await waits.fire(clock);
  assert.equal(queries, 2, 'the loop kept running after the failed query');
  assert.equal(waits.calls[1]?.at.toISOString(), '2026-01-01T00:00:34.000Z');
  assert.equal(logger.entries.length, 1);

  await loop.stop();
});

test('a rejected wait is logged with the configured failure message and the loop keeps working', async () => {
  const clock = new FakeClock(START);
  const logger = new CollectingLogger();
  const controllable = new ControllableWait();
  const unhandled: unknown[] = [];
  const recordUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  let waits = 0;
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a delivery pass failed',
    clock,
    logger,
    waitUntil: (at, signal) => {
      waits += 1;
      if (waits === 1) return Promise.reject(new Error('the timer could not be scheduled'));
      return controllable.waitUntil(at, signal);
    },
  });

  process.on('unhandledRejection', recordUnhandled);
  try {
    loop.start();
    await settle();

    const failure = one(logger.entries, 'a delivery pass failed');
    assert.equal(failure.level, 'error');
    assert.deepEqual(failure.data, { error: 'Error: the timer could not be scheduled' });
    assert.deepEqual(unhandled, [], 'the loop handled the rejection; none escaped start()');
    assert.equal(passes, 2, 'after the rejected wait the loop ran another pass at once');
    assert.equal(controllable.calls.length, 1, 'the next iteration waits again');
    assert.equal(
      controllable.calls[0]?.at.toISOString(),
      '2026-01-01T00:00:30.000Z',
      'the pass that follows the rejected wait waits normally',
    );

    await controllable.fire(clock);
    assert.equal(passes, 3, 'the loop kept working once waits succeed again');
    assert.equal(logger.entries.length, 1, 'the successful wait and pass log nothing');
  } finally {
    process.off('unhandledRejection', recordUnhandled);
    await loop.stop();
  }
});

test('a wait rejected because the loop was stopped logs nothing and starts no further pass', async () => {
  const logger = new CollectingLogger();
  const unhandled: unknown[] = [];
  const recordUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  let rejected = false;
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    logger,
    waitUntil: (_at, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            rejected = true;
            reject(new Error('the wait was aborted'));
          },
          { once: true },
        );
      }),
  });

  process.on('unhandledRejection', recordUnhandled);
  try {
    loop.start();
    await settle();
    assert.equal(passes, 1);

    await loop.stop();
    await settle();
    assert.equal(rejected, true, 'stop aborted the pending wait, which rejected');
    assert.equal(passes, 1, 'no pass ran after stop');
    assert.equal(logger.entries.length, 0, 'a wait rejection caused by stop is not logged as a failure');
    assert.deepEqual(unhandled, [], 'the loop handled the rejection');
  } finally {
    process.off('unhandledRejection', recordUnhandled);
  }
});

test('stop cancels the current wait, is idempotent, and starts no further pass', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(passes, 1);
  const pending = waits.calls[0];
  assert.ok(pending !== undefined);

  await loop.stop();
  assert.equal(pending.signal.aborted, true, 'the pending wait was cancelled');
  assert.equal(passes, 1, 'stop starts no further pass');
  await loop.stop();
  assert.equal(waits.calls.length, 1, 'stopping twice creates no new wait');

  pending.resolve();
  await settle();
  assert.equal(passes, 1, 'resolving an old wait after stop runs nothing');
});

test('stop during a pass waits for it to settle and starts nothing more', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const gate = deferred();
  let passes = 0;
  let queries = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
      await gate.promise;
    },
    nextDueAt: async () => {
      queries += 1;
      return undefined;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(passes, 1);

  let stopped = false;
  const stopping = Promise.all([loop.stop(), loop.stop()]).then(() => {
    stopped = true;
  });
  await settle();
  assert.equal(stopped, false, 'stop waits for the in-flight pass');

  gate.resolve();
  await stopping;
  assert.equal(stopped, true);
  assert.equal(passes, 1, 'no second pass started after stop');
  assert.equal(queries, 0, 'no due query ran after the stopping pass');
  assert.equal(waits.calls.length, 0, 'no wait was started after stop');
});

test('stop during the due-time query waits for it to settle and starts no wait', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const query = deferred<Date | undefined>();
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    nextDueAt: () => query.promise,
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  loop.start();
  await settle();
  assert.equal(passes, 1);

  let stopped = false;
  const stopping = loop.stop().then(() => {
    stopped = true;
  });
  await settle();
  assert.equal(stopped, false, 'stop waits for the in-flight due query');

  query.resolve(new Date(clock.now().getTime() + 1_000));
  await stopping;
  assert.equal(stopped, true);
  assert.equal(passes, 1, 'no pass started after stop');
  assert.equal(waits.calls.length, 0, 'no wait was started after stop');
});

test('start twice does nothing, stop before start is harmless, and a stopped loop starts again', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
  });

  await loop.stop();
  assert.equal(passes, 0, 'stop before start runs nothing');

  loop.start();
  loop.start();
  await settle();
  assert.equal(passes, 1, 'starting twice still runs one loop');
  assert.equal(waits.calls.length, 1);
  await loop.stop();
  await loop.stop();

  loop.start();
  await settle();
  assert.equal(passes, 2, 'a stopped loop can be started again');
  assert.equal(waits.calls.length, 2);
  await loop.stop();
});

test('an external abort stops a running loop like stop and prevents it starting again', async () => {
  const clock = new FakeClock(START);
  const waits = new ControllableWait();
  const external = new AbortController();
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    clock,
    waitUntil: waits.waitUntil,
    signal: external.signal,
  });

  loop.start();
  await settle();
  assert.equal(passes, 1);
  const pending = waits.calls[0];
  assert.ok(pending !== undefined);

  external.abort();
  await settle();
  assert.equal(pending.signal.aborted, true, 'the external abort cancelled the wait');
  await loop.stop();
  assert.equal(passes, 1, 'no pass ran after the external abort');

  loop.start();
  await settle();
  assert.equal(passes, 1, 'an externally aborted loop cannot start again');
  assert.equal(waits.calls.length, 1, 'and creates no new wait');
});

test('a loop constructed with an already aborted signal never starts', async () => {
  const waits = new ControllableWait();
  let passes = 0;
  const loop = new ScheduledLoop({
    run: async () => {
      passes += 1;
    },
    intervalMs: INTERVAL_MS,
    failureMessage: 'a pass failed',
    waitUntil: waits.waitUntil,
    signal: AbortSignal.abort(),
  });

  loop.start();
  await settle();
  assert.equal(passes, 0);
  assert.equal(waits.calls.length, 0);
  await loop.stop();
});
