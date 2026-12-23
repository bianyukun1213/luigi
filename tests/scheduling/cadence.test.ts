import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { PollBounds } from '../../src/extension/interface.ts';
import {
  clampToBounds,
  defaultCadencePolicy,
  intervalAfter,
  jitteredInterval,
  nextRunAt,
  usableBounds,
} from '../../src/scheduling/cadence.ts';

/**
 * The cadence policy, on its own: no clock, no repository, no extension.
 *
 * Everything the ticket claims about intervals is a claim about these
 * functions, so they are where the claims are cheapest to state and hardest to
 * fudge.
 */

const BOUNDS: PollBounds = { minMs: 60_000, maxMs: 3_600_000 };

/** A random source that answers from a script, so jitter is asserted, not sampled. */
function draws(...values: number[]): () => number {
  let index = 0;
  return () => {
    const value = values[index % values.length] ?? 0;
    index += 1;
    return value;
  };
}

test('a poll that found something new goes back to the floor', () => {
  assert.equal(intervalAfter(BOUNDS, 3_600_000, { kind: 'new-interactions' }), BOUNDS.minMs);
});

test('a quiet poll lengthens the interval, doubling toward the ceiling and stopping there', () => {
  const seen: number[] = [];
  let current: number | undefined;
  for (let poll = 0; poll < 8; poll += 1) {
    current = intervalAfter(BOUNDS, current, { kind: 'quiet' });
    seen.push(current);
  }

  assert.deepEqual(
    seen,
    [120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000, 3_600_000],
    'the first quiet poll doubles the floor it was polled at, and each one after doubles again',
  );
});

test('a long-poll extension re-arms at the floor after success and still backs off on failure', () => {
  assert.equal(
    intervalAfter(BOUNDS, BOUNDS.maxMs, { kind: 'quiet' }, defaultCadencePolicy, 'long-poll'),
    BOUNDS.minMs,
    'an empty long poll returns ready to listen again',
  );
  assert.equal(
    intervalAfter(
      BOUNDS,
      BOUNDS.maxMs,
      { kind: 'new-interactions' },
      defaultCadencePolicy,
      'long-poll',
    ),
    BOUNDS.minMs,
  );
  assert.equal(
    intervalAfter(
      BOUNDS,
      BOUNDS.minMs,
      { kind: 'failed', worthRetrying: true },
      defaultCadencePolicy,
      'long-poll',
    ),
    120_000,
    'a failed long poll uses the ordinary transient backoff',
  );
  assert.equal(
    intervalAfter(
      BOUNDS,
      BOUNDS.minMs,
      { kind: 'failed', worthRetrying: false },
      defaultCadencePolicy,
      'long-poll',
    ),
    BOUNDS.maxMs,
    'a permanently refused long poll still reaches the ceiling',
  );
  assert.equal(
    intervalAfter(
      BOUNDS,
      BOUNDS.minMs,
      { kind: 'rate-limited', retryAfterMs: 900_000 },
      defaultCadencePolicy,
      'long-poll',
    ),
    900_000,
    'a rate-limited long poll still honors the silo retry hint',
  );
});

test('a failed poll backs off like a quiet one, and has nothing to reset it', () => {
  const retrying = { kind: 'failed', worthRetrying: true } as const;

  assert.equal(intervalAfter(BOUNDS, 240_000, retrying), 480_000);
  assert.equal(intervalAfter(BOUNDS, undefined, retrying), 120_000);
});

test('a failure the extension says will not go away is retried at the ceiling, not walked up to it', () => {
  const hopeless = { kind: 'failed', worthRetrying: false } as const;

  assert.equal(intervalAfter(BOUNDS, undefined, hopeless), BOUNDS.maxMs);
  assert.equal(intervalAfter(BOUNDS, BOUNDS.minMs, hopeless), BOUNDS.maxMs);
});

test('a rate limit lengthens the interval and honors the hint the silo gave', () => {
  const hint = 900_000;
  const after = intervalAfter(BOUNDS, 60_000, { kind: 'rate-limited', retryAfterMs: hint });

  assert.equal(after, hint, 'the hint wins over the interval the policy would have picked');
  assert.equal(
    intervalAfter(BOUNDS, 60_000, { kind: 'rate-limited' }),
    120_000,
    'with no hint the back-off is the policy’s own',
  );
  assert.equal(
    intervalAfter(BOUNDS, undefined, { kind: 'rate-limited' }),
    120_000,
    'and a rate limit on the very first poll lengthens too, which a quiet one would not',
  );
});

test('no interval leaves the declared bounds, whatever the silo asked for', () => {
  const signals = [
    { kind: 'new-interactions' } as const,
    { kind: 'quiet' } as const,
    { kind: 'failed', worthRetrying: true } as const,
    { kind: 'failed', worthRetrying: false } as const,
    { kind: 'rate-limited' } as const,
    { kind: 'rate-limited', retryAfterMs: 0 } as const,
    { kind: 'rate-limited', retryAfterMs: 10 * BOUNDS.maxMs } as const,
  ];

  for (const previous of [undefined, 0, 1, BOUNDS.minMs, BOUNDS.maxMs, 10 * BOUNDS.maxMs]) {
    for (const signal of signals) {
      const interval = intervalAfter(BOUNDS, previous, signal);
      assert.ok(
        interval >= BOUNDS.minMs && interval <= BOUNDS.maxMs,
        `${JSON.stringify(signal)} from ${String(previous)} gave ${interval}`,
      );
    }
  }

  assert.equal(
    intervalAfter(BOUNDS, BOUNDS.minMs, { kind: 'rate-limited', retryAfterMs: 10 * BOUNDS.maxMs }),
    BOUNDS.maxMs,
    'a hint longer than the extension’s own ceiling is answered with the ceiling',
  );
});

test('jitter stays inside the bounds and never collapses onto one of them', () => {
  // At either bound the interesting case is the one that would clip: a floor-only
  // or a ceiling-only jitter puts two accounts connected at the same moment back
  // into lockstep at that bound.
  for (const interval of [BOUNDS.minMs, 120_000, BOUNDS.maxMs]) {
    for (const draw of [0, 0.25, 0.5, 0.75, 0.999]) {
      const jittered = jitteredInterval(interval, BOUNDS, draws(draw));
      assert.ok(
        jittered >= BOUNDS.minMs && jittered <= BOUNDS.maxMs,
        `jitter on ${interval} with ${draw} gave ${jittered}`,
      );
    }
    assert.notEqual(
      jitteredInterval(interval, BOUNDS, draws(0)),
      jitteredInterval(interval, BOUNDS, draws(0.999)),
      `two accounts at ${interval} do not move together`,
    );
  }
});

test('jitter is no more than the policy allows, and no more than the room there is', () => {
  const policy = { ...defaultCadencePolicy, jitterFraction: 0.25 };
  const at = (interval: number): number => jitteredInterval(interval, BOUNDS, draws(1), policy);

  assert.equal(at(60_000), 75_000, 'a quarter of the interval, at the floor');
  assert.equal(at(3_600_000), 2_700_000, 'downward at the ceiling, because that is where the room is');
  assert.ok(at(600_000) <= 600_000 + 0.25 * 600_000);
});

test('jitter never schedules a run before the earliest it was told to wait', () => {
  const hint = 600_000;

  for (const draw of [0, 0.5, 0.999]) {
    assert.ok(
      jitteredInterval(hint, BOUNDS, draws(draw), defaultCadencePolicy, hint) >= hint,
      `a hint in the middle of the bounds holds with jitter ${draw}`,
    );
  }

  assert.equal(
    jitteredInterval(BOUNDS.maxMs, BOUNDS, draws(0.5), defaultCadencePolicy, 10 * BOUNDS.maxMs),
    BOUNDS.maxMs,
    'and one longer than the ceiling still leaves the ceiling where it is',
  );
});

test('a thing that is not a cadence is refused rather than clamped', () => {
  assert.deepEqual(usableBounds(BOUNDS, 'fake'), BOUNDS);

  // A floor equal to the ceiling is refused with the rest: it leaves no room for
  // the jitter that keeps two accounts on the same bounds out of lockstep, so
  // the two guarantees the bounds exist to make could not both hold.
  for (const bounds of [
    { minMs: 0, maxMs: 60_000 },
    { minMs: -1, maxMs: 60_000 },
    { minMs: 120_000, maxMs: 60_000 },
    { minMs: 60_000, maxMs: 60_000 },
    { minMs: 60_000, maxMs: Number.POSITIVE_INFINITY },
    { minMs: Number.NaN, maxMs: 60_000 },
  ]) {
    assert.throws(
      () => usableBounds(bounds, 'fake'),
      /unusable poll bounds/,
      `${JSON.stringify(bounds)} is not a cadence an extension may declare`,
    );
  }
});

test('clamping is total, and the next run is the interval after the moment it is measured from', () => {
  assert.equal(clampToBounds(1, BOUNDS), BOUNDS.minMs);
  assert.equal(clampToBounds(99_999_999, BOUNDS), BOUNDS.maxMs);
  assert.equal(clampToBounds(120_000, BOUNDS), 120_000);

  const from = new Date('2026-01-01T00:00:00.000Z');
  assert.equal(nextRunAt(from, 90_000).toISOString(), '2026-01-01T00:01:30.000Z');
  assert.equal(from.toISOString(), '2026-01-01T00:00:00.000Z', 'and it does not move the moment');
});
