import type { PollBounds, PollingMode } from '../extension/interface.ts';

/**
 * The core's poll cadence policy, between the bounds an extension declares
 * (ADR-0008).
 *
 * A newly connected account polls promptly; an account that keeps finding
 * nothing new lengthens its interval toward the extension's upper bound; a poll
 * that failed backs off, at the ceiling when the extension says the failure will
 * not go away; and a silo that reports a rate limit lengthens the next interval,
 * honoring the silo's own retry hint where it gives one.
 *
 * Every interval this produces is inside the declared bounds. The policy is
 * pure, so what happens at each end of them is testable without a clock, a
 * repository, or an extension.
 */

export interface CadencePolicy {
  /** What a poll with nothing in it multiplies the interval by, up to the ceiling. */
  readonly growthFactor: number;
  /**
   * The most jitter may move an interval, as a fraction of that interval.
   *
   * Jitter exists so several accounts on one silo do not poll in lockstep.
   */
  readonly jitterFraction: number;
}

export const defaultCadencePolicy: CadencePolicy = {
  growthFactor: 2,
  jitterFraction: 0.1,
};

/**
 * What one poll attempt turned out to be, as far as cadence is concerned.
 *
 * Named in the spec's own words — an account "with no new interactions" slows
 * down — and deliberately not `activity`, which the glossary rules out as a name
 * for an interaction. A failure carries the core's reading of the extension's
 * disposition rather than the disposition itself: whether it is worth retrying
 * is the policy, and the policy is the core's.
 */
export type PollSignal =
  | { readonly kind: 'new-interactions' }
  | { readonly kind: 'quiet' }
  | { readonly kind: 'failed'; readonly worthRetrying: boolean }
  | { readonly kind: 'rate-limited'; readonly retryAfterMs?: number };

/**
 * The next interval after a poll, before jitter.
 *
 * `previousMs` is the interval the last poll settled on, absent for an account
 * that has never been polled: the floor is then what it is grown from, because
 * its first poll was the prompt one rather than one that came after an interval.
 *
 * A poll that found something new resets to the floor, so an account that starts
 * producing again is watched as closely as a fresh one. A failure the extension
 * says will not go away goes straight to the ceiling rather than walking up to it
 * over successive polls, since there is no reason to spend the quota the climb
 * would cost. Everything else doubles.
 */
export function intervalAfter(
  bounds: PollBounds,
  previousMs: number | undefined,
  signal: PollSignal,
  policy: CadencePolicy = defaultCadencePolicy,
  pollingMode: PollingMode = 'interval',
): number {
  // A long poll that returned is ready to listen again. Re-arming at the floor
  // keeps the next request close without hot-looping if the server returned
  // immediately. Failures and rate limits still use the ordinary backoff below.
  if (
    signal.kind === 'new-interactions' ||
    (pollingMode === 'long-poll' && signal.kind === 'quiet')
  ) {
    return bounds.minMs;
  }
  if (signal.kind === 'failed' && !signal.worthRetrying) {
    return bounds.maxMs;
  }

  const backedOff = grown(bounds, previousMs, policy);
  if (signal.kind !== 'rate-limited') {
    return backedOff;
  }
  // The silo's hint is honored up to the ceiling the extension declared. A hint
  // beyond that ceiling cannot be honored without breaking that declaration, and
  // the declaration is the extension's own statement about this silo's limits.
  return clampToBounds(Math.max(backedOff, signal.retryAfterMs ?? 0), bounds);
}

/**
 * The interval a poll that produced nothing lengthens to: twice what it was,
 * from the floor for an account that has no interval yet, up to the ceiling.
 */
function grown(
  bounds: PollBounds,
  previousMs: number | undefined,
  policy: CadencePolicy,
): number {
  const base = clampToBounds(previousMs ?? bounds.minMs, bounds);
  return clampToBounds(base * policy.growthFactor, bounds);
}

/**
 * Move an interval within its bounds by up to `jitterFraction` of itself.
 *
 * The jitter goes toward whichever bound has room, capped by that room, so it
 * can neither leave the bounds nor collapse onto one of them. A floor-only or
 * ceiling-only jitter would do exactly that collapse, putting two accounts
 * connected at the same moment back into lockstep at whichever bound it clipped
 * against.
 *
 * `floorMs` is the earliest this interval may be scheduled at, which is where a
 * silo's own retry hint lands: jitter spreads runs out, and an instruction to
 * wait is not something to spread below.
 */
export function jitteredInterval(
  intervalMs: number,
  bounds: PollBounds,
  random: () => number = Math.random,
  policy: CadencePolicy = defaultCadencePolicy,
  floorMs: number = bounds.minMs,
): number {
  const lower = Math.max(bounds.minMs, Math.min(floorMs, bounds.maxMs));
  const roomUp = bounds.maxMs - intervalMs;
  const roomDown = intervalMs - lower;
  const magnitude = Math.min(policy.jitterFraction * intervalMs, Math.max(roomUp, roomDown));

  const jittered =
    roomUp >= roomDown ? intervalMs + random() * magnitude : intervalMs - random() * magnitude;

  return clampToBounds(jittered, bounds);
}

export function clampToBounds(ms: number, bounds: PollBounds): number {
  return Math.min(Math.max(ms, bounds.minMs), bounds.maxMs);
}

/** When a poll run `intervalMs` after `from` is due. */
export function nextRunAt(from: Date, intervalMs: number): Date {
  return new Date(from.getTime() + intervalMs);
}

/**
 * The bounds as declared, or a refusal.
 *
 * Bounds are a declaration, not a measurement, so a pair that cannot express a
 * cadence — an interval of zero, a floor above or equal to the ceiling, a `NaN`
 * — is a bug in the extension rather than a condition to work around. Clamping
 * such a pair would quietly break the one guarantee the bounds exist to make,
 * and a floor equal to the ceiling would leave no room for the jitter that keeps
 * two accounts out of lockstep.
 */
export function usableBounds(bounds: PollBounds, extensionId: string): PollBounds {
  const { minMs, maxMs } = bounds;
  if (
    !Number.isFinite(minMs) ||
    !Number.isFinite(maxMs) ||
    minMs <= 0 ||
    minMs >= maxMs
  ) {
    throw new Error(
      `extension ${extensionId} declared unusable poll bounds: ` +
        `min ${String(minMs)}, max ${String(maxMs)}; ` +
        'an interval must be a positive number of milliseconds, below a higher ceiling',
    );
  }
  return bounds;
}
