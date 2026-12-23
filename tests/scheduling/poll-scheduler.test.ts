import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import type { PollBounds } from '../../src/extension/interface.ts';
import { SiloError } from '../../src/extension/interface.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import type { Walkthrough } from '../support/harness/harness.ts';
import { walkthrough } from '../support/harness/harness.ts';
import { deferred, fields, one, recordingWait, settle } from '../support/doubles/test-doubles.ts';
import type { SiloAccountRecord } from '../../src/repository/interface.ts';
import { SiloAccountUnavailableError } from '../../src/core/silo-account-access.ts';
import type { PollAccount, PollSchedulerOptions } from '../../src/scheduling/poll-scheduler.ts';
import { PollScheduler } from '../../src/scheduling/poll-scheduler.ts';

/**
 * The poll cadence: when each account is next asked, and what is remembered
 * about it.
 *
 * Every assertion is about what the store holds and what the silo was asked, so
 * none of them depends on how the scheduler is built inside.
 */

const FAST: PollBounds = { minMs: 1_000, maxMs: 8_000 };
const DEFAULT_BOUNDS: PollBounds = { minMs: 60_000, maxMs: 3_600_000 };

function schedulerFor(
  w: Walkthrough,
  poll: PollAccount,
  options: Partial<PollSchedulerOptions> = {},
): PollScheduler {
  return new PollScheduler({
    repo: w.repo,
    registry: w.registry,
    clock: w.clock,
    logger: w.logger,
    poll,
    ...options,
  });
}

/** The poll every test wants unless it is testing something else. */
function countingPoll(seen: string[], outcome = { created: 1, updated: 0 }): PollAccount {
  return async (siloAccountId) => {
    seen.push(siloAccountId);
    return outcome;
  };
}

/** A poll that found nothing new, which is what lengthens the interval. */
const quietPoll: PollAccount = async () => ({ created: 0, updated: 0 });

async function accountOf(w: Walkthrough, id = w.account.id): Promise<SiloAccountRecord> {
  const account = await w.repo.getSiloAccount(id);
  assert.ok(account !== undefined, `account ${id} is still connected`);
  return account;
}

/** How far the next poll is from the moment the tick ran, which is what the bounds govern. */
function waitOf(account: SiloAccountRecord, from: Date): number {
  assert.ok(account.nextPollAt !== undefined, 'a poll was scheduled');
  return account.nextPollAt.getTime() - from.getTime();
}

test('a newly connected account is polled on the first tick, without waiting for an interval', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const polled: string[] = [];
  const scheduler = schedulerFor(w, countingPoll(polled));

  assert.equal(w.account.nextPollAt, undefined, 'nothing is scheduled for it yet');
  assert.equal(w.account.pollIntervalMs, undefined);

  const report = await scheduler.tick();

  assert.deepEqual(polled, [w.account.id]);
  assert.deepEqual(
    report.runs.map((run) => [run.siloAccountId, run.outcome]),
    [[w.account.id, 'new-interactions']],
  );

  const account = await accountOf(w);
  assert.ok(account.nextPollAt !== undefined, 'and only now is a next run scheduled');
});

test('an account with nothing new moves toward the upper bound over successive polls', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const scheduler = schedulerFor(w, quietPoll);

  const intervals: number[] = [];
  for (let poll = 0; poll < 6; poll += 1) {
    const now = w.clock.now();
    await scheduler.tick();
    const account = await accountOf(w);
    intervals.push(account.pollIntervalMs ?? -1);
    const wait = waitOf(account, now);
    assert.ok(
      wait >= FAST.minMs && wait <= FAST.maxMs,
      `the wait of ${wait}ms after poll ${poll + 1} is inside the declared bounds`,
    );
    w.clock.set(account.nextPollAt ?? now);
  }

  assert.deepEqual(
    intervals,
    [2_000, 4_000, 8_000, 8_000, 8_000, 8_000],
    'it lengthens to the ceiling and stops there',
  );
});

test('an account that produces something again is polled at the floor', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  let produced = 0;
  const scheduler = schedulerFor(w, async () => {
    produced += 1;
    return produced === 3 ? { created: 1, updated: 0 } : { created: 0, updated: 0 };
  });

  for (let poll = 0; poll < 3; poll += 1) {
    await scheduler.tick();
    w.clock.set((await accountOf(w)).nextPollAt ?? w.clock.now());
  }

  const account = await accountOf(w);
  assert.equal(account.pollIntervalMs, 1_000, 'a poll with something in it resets the cadence');
  assert.ok(waitOf(account, w.clock.now()) <= 1_100, 'and the next run is at the floor');
});

test('a rate limit lengthens the next interval and the silo’s hint is honored', async () => {
  const hint = 6_000;
  const w = await walkthrough({
    extension: fakeExtension({ pollBounds: FAST, disposition: () => 'rateLimited' }),
  });
  const scheduler = schedulerFor(w, async () => {
    throw new SiloError('too many requests', 429, hint);
  });

  const now = w.clock.now();
  const report = await scheduler.tick();

  assert.equal(report.runs[0]?.outcome, 'rate-limited');
  const account = await accountOf(w);
  assert.equal(account.pollIntervalMs, hint, 'the hint wins over the interval the policy would pick');
  const wait = waitOf(account, now);
  assert.ok(wait >= hint, 'the next poll is no sooner than the silo asked for');
  assert.ok(wait <= FAST.maxMs, 'and still inside the bounds the extension declared');
});

test('a hint longer than the extension’s own ceiling is answered with the ceiling', async () => {
  const w = await walkthrough({
    extension: fakeExtension({ pollBounds: FAST, disposition: () => 'rateLimited' }),
  });
  const scheduler = schedulerFor(w, async () => {
    throw new SiloError('too many requests', 429, 60 * 60 * 1_000);
  });

  const now = w.clock.now();
  await scheduler.tick();

  const account = await accountOf(w);
  assert.equal(account.pollIntervalMs, FAST.maxMs);
  const wait = waitOf(account, now);
  assert.ok(
    wait <= FAST.maxMs && wait >= FAST.maxMs * 0.9,
    `the ceiling is the cadence, and jitter moves the run below it: ${wait}ms`,
  );
});

test('a rate limit with no hint still lengthens the interval', async () => {
  const w = await walkthrough({
    extension: fakeExtension({ pollBounds: FAST, disposition: () => 'rateLimited' }),
  });
  const scheduler = schedulerFor(w, async () => {
    throw new SiloError('too many requests', 429);
  });

  await scheduler.tick();
  assert.equal(
    (await accountOf(w)).pollIntervalMs,
    2 * FAST.minMs,
    'the first response to a rate limit is a longer interval, even with nothing to lengthen from',
  );
  w.clock.set((await accountOf(w)).nextPollAt ?? w.clock.now());
  await scheduler.tick();
  assert.equal((await accountOf(w)).pollIntervalMs, 4 * FAST.minMs, 'and it keeps lengthening');
});

test('a silo that fails without saying it is rate limiting is retried, more slowly each time', async () => {
  const w = await walkthrough({
    extension: fakeExtension({ pollBounds: FAST, disposition: () => 'transient' }),
  });
  const scheduler = schedulerFor(w, async () => {
    throw new Error('the silo answered 502');
  });

  const now = w.clock.now();
  const report = await scheduler.tick();

  assert.equal(report.runs[0]?.outcome, 'failed');
  const account = await accountOf(w);
  assert.equal(account.disabledAt, undefined, 'a broken silo is not a revoked credential');
  const wait = waitOf(account, now);
  assert.ok(wait >= FAST.minMs && wait <= FAST.maxMs);
});

test('a failure the silo will not recover from is left at the ceiling rather than retried often', async () => {
  const w = await walkthrough({
    extension: fakeExtension({ pollBounds: FAST, disposition: () => 'permanent' }),
  });
  const attempts: number[] = [];
  const scheduler = schedulerFor(w, async () => {
    attempts.push(w.clock.now().getTime());
    throw new Error('the silo answered 400');
  });

  const now = w.clock.now();
  await scheduler.tick();

  const account = await accountOf(w);
  assert.equal(account.pollIntervalMs, FAST.maxMs, 'the slowest cadence the extension allows');
  const wait = waitOf(account, now);
  assert.ok(
    wait <= FAST.maxMs && wait >= FAST.maxMs * 0.9,
    `the ceiling is the cadence, with jitter moving the run below it: ${wait}ms`,
  );

  w.clock.set(account.nextPollAt ?? now);
  await scheduler.tick();
  assert.deepEqual(
    attempts,
    [now.getTime(), account.nextPollAt?.getTime()],
    'and it is tried again only at that cadence',
  );
});

test('a credential the silo rejects disables the account instead of retrying it forever', async () => {
  const w = await walkthrough({
    extension: fakeExtension({ pollBounds: FAST, disposition: () => 'disable' }),
  });
  let attempts = 0;
  const scheduler = schedulerFor(w, async () => {
    attempts += 1;
    throw new SiloError('token revoked', 401);
  });

  const report = await scheduler.tick();
  assert.equal(report.runs[0]?.outcome, 'disabled');

  const account = await accountOf(w);
  assert.ok(account.disabledAt instanceof Date, 'the account records that it was disabled');
  assert.equal(account.disabledReason, 'token revoked', 'and the error that disabled it');

  w.clock.advance(90 * 24 * 3_600_000);
  assert.deepEqual((await scheduler.tick()).runs, [], 'and it is not polled again');
  assert.equal(attempts, 1);
});

test('two accounts with the same bounds are not given the same next run', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const second = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@carol@fake.example', displayName: 'Carol' },
    credential: 'another-credential',
  });

  const scheduler = schedulerFor(w, quietPoll);
  const now = w.clock.now();
  const report = await scheduler.tick();

  assert.equal(report.runs.length, 2, 'both were due');
  const first = await accountOf(w);
  const other = await accountOf(w, second.id);
  assert.notEqual(
    first.nextPollAt?.getTime(),
    other.nextPollAt?.getTime(),
    'jitter keeps two accounts connected at the same moment out of lockstep',
  );
  for (const account of [first, other]) {
    const wait = waitOf(account, now);
    assert.ok(wait >= FAST.minMs && wait <= FAST.maxMs);
  }
});

test('a poll that overruns its interval does not get a second, concurrent poll', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  let attempts = 0;
  let release: () => void = () => {};
  let held: Promise<void> | undefined;
  const scheduler = schedulerFor(w, async () => {
    attempts += 1;
    if (held !== undefined) {
      await held;
    }
    return { created: 0, updated: 0 };
  });

  // One poll that lands a schedule a second out, so the account is due on an
  // interval rather than because nothing was ever written for it.
  await scheduler.tick();
  w.clock.set((await accountOf(w)).nextPollAt ?? w.clock.now());

  held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const overrunning = scheduler.tick();
  const besideIt = await scheduler.tick();

  assert.deepEqual(besideIt.skippedInFlight, [w.account.id]);
  assert.deepEqual(besideIt.runs, []);
  assert.equal(attempts, 2, 'the second pass did not start a poll beside the one running');

  // And it is still one poll once that poll has overrun its interval by a day.
  w.clock.advance(24 * 3_600_000);
  const longAfter = await scheduler.tick();
  assert.deepEqual(longAfter.skippedInFlight, [w.account.id]);
  assert.equal(attempts, 2, 'however overdue the account is');

  release();
  await overrunning;
  assert.equal(attempts, 2);
});

test('after a restart the next poll runs at the time that was already scheduled', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: DEFAULT_BOUNDS }) });
  const polled: string[] = [];
  const poll = countingPoll(polled);

  const before = schedulerFor(w, poll);
  await before.tick();
  const scheduled = (await accountOf(w)).nextPollAt;
  assert.ok(scheduled !== undefined);

  // The process is restarted part way through the interval, over the same store.
  w.clock.set(new Date(scheduled.getTime() - 30_000));
  const after = schedulerFor(w, poll);

  assert.deepEqual((await after.tick()).runs, [], 'a restart does not poll immediately');
  assert.equal(polled.length, 1);
  assert.equal(
    (await accountOf(w)).nextPollAt?.getTime(),
    scheduled.getTime(),
    'and a pass that polls nothing leaves the schedule exactly as it found it',
  );

  w.clock.set(scheduled);
  assert.equal((await after.tick()).runs.length, 1, 'the stored time is the time it runs');
  assert.equal(polled.length, 2);
});

test('the loop polls what is due, waits for the next run, and gives up its place on stop', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const polled: string[] = [];
  const wait = recordingWait();
  const scheduler = schedulerFor(w, countingPoll(polled), { waitUntil: wait.waitUntil });

  scheduler.start();
  await settle();
  assert.deepEqual(polled, [w.account.id], 'the loop polls a due account on its own');
  assert.equal(wait.calls.length, 1, 'and then waits rather than spinning');
  const target = wait.calls[0]?.at;
  assert.ok(target !== undefined);
  const scheduled = await accountOf(w);
  assert.equal(
    target.getTime(),
    scheduled.nextPollAt?.getTime(),
    'the wait asks for the absolute run the pass just scheduled',
  );
  const waitMs = target.getTime() - w.clock.now().getTime();
  assert.ok(
    waitMs >= FAST.minMs && waitMs <= FAST.minMs * 1.1,
    `the wait target is ${waitMs}ms out, the interval that was just scheduled`,
  );

  await scheduler.stop();
  await settle();
  assert.equal(polled.length, 1, 'and nothing runs after it is stopped');
  assert.equal(wait.calls[0]?.signal.aborted, true, 'stopping cancels the pending wait');
});

test('the loop looks again on its own ceiling, however far out the next run is', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: DEFAULT_BOUNDS }) });
  const wait = recordingWait();
  const scheduler = schedulerFor(w, quietPoll, { idleSleepMs: 5_000, waitUntil: wait.waitUntil });

  scheduler.start();
  await settle();
  assert.deepEqual(
    wait.calls.map((call) => call.at.toISOString()),
    ['2026-01-01T00:00:05.000Z'],
    'the next run is a full minute out, and the loop comes back at its idle ceiling',
  );
  const scheduled = await accountOf(w);
  assert.ok(
    (scheduled.nextPollAt?.getTime() ?? 0) > (wait.calls[0]?.at.getTime() ?? 0),
    'the stored run is later than the ceiling the loop waited for',
  );

  await scheduler.stop();
});

test('the loop wakes to poll newly due work without waiting out its wait', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const polled: string[] = [];
  const wait = recordingWait();
  const scheduler = schedulerFor(w, countingPoll(polled), { waitUntil: wait.waitUntil });

  scheduler.start();
  await settle();
  assert.deepEqual(polled, [w.account.id]);
  assert.equal(wait.calls.length, 1);

  const second = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@carol@fake.example', displayName: 'Carol' },
    credential: 'another-credential',
  });
  scheduler.wake();
  await settle();

  assert.equal(wait.calls[0]?.signal.aborted, true, 'the pending wait is cancelled');
  assert.deepEqual(polled, [w.account.id, second.id], 'the newly due account is polled right away');
  assert.equal(wait.calls.length, 2, 'and the loop waits again on its new schedule');
  assert.ok(
    (wait.calls[1]?.at.getTime() ?? 0) > w.clock.now().getTime(),
    'the new wait targets the earliest scheduled run',
  );

  await scheduler.stop();
});

test('a pass that cannot complete is logged with the poll failure message and retried on the idle ceiling', async () => {
  const w = await walkthrough({
    extension: fakeExtension({ pollBounds: { minMs: 0, maxMs: 1_000 } }),
  });
  const wait = recordingWait();
  const scheduler = schedulerFor(w, quietPoll, { idleSleepMs: 5_000, waitUntil: wait.waitUntil });

  scheduler.start();
  await settle();

  const failure = one(w.logger.entries, 'the poll loop could not complete a pass');
  assert.equal(failure.level, 'error');
  assert.match(String(fields(failure).error), /unusable poll bounds/);
  assert.deepEqual(
    wait.calls.map((call) => call.at.toISOString()),
    ['2026-01-01T00:00:05.000Z'],
    'the loop falls back to the idle ceiling instead of stopping or spinning',
  );

  await scheduler.stop();
});

test('the shipped wait is cut short by a stop rather than waited out', async () => {
  // No injected wait: this is the real timer, with the next run a minute away.
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: DEFAULT_BOUNDS }) });
  const scheduler = schedulerFor(w, quietPoll);

  scheduler.start();
  await settle();

  // The fallback is cancelled rather than left to fire, so a passing test does
  // not hold the process open for it.
  const giveUp = new AbortController();
  const outcome = await Promise.race([
    scheduler.stop().then(() => 'stopped' as const),
    delay(2_000, undefined, { signal: giveUp.signal }).then(() => 'still waiting' as const),
  ]);
  giveUp.abort();
  assert.equal(outcome, 'stopped', 'the loop let go of its wait instead of holding shutdown for it');
});

test('a forced tick polls every enabled credential-valid account regardless of nextPollAt and writes cadence normally', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const polled: string[] = [];
  const scheduler = schedulerFor(w, countingPoll(polled, { created: 0, updated: 0 }), {
    random: () => 0,
  });

  // Give the default account a schedule in the future, using the ordinary path once.
  await scheduler.tick();
  assert.deepEqual(polled, [w.account.id]);
  polled.length = 0;
  w.clock.advance(100);

  const now = w.clock.now();
  const farFuture = new Date(now.getTime() + 60 * 60_000);
  const notDue = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@not-due@fake.example', displayName: 'Not due' },
    credential: 'not-due-credential',
    pollIntervalMs: 2_000,
    nextPollAt: farFuture,
  });
  const unscheduled = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@unscheduled@fake.example', displayName: 'Unscheduled' },
    credential: 'unscheduled-credential',
  });
  const disabled = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@disabled@fake.example', displayName: 'Disabled' },
    credential: 'disabled-credential',
    nextPollAt: new Date(now.getTime() - 1_000),
    disabledAt: new Date(now.getTime() - 5_000),
    disabledReason: 'the silo revoked the credential',
  });
  const credentialError = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@credential-error@fake.example', displayName: 'Credential error' },
    credential: 'credential-error-credential',
    nextPollAt: new Date(now.getTime() - 1_000),
    credentialError: 'the stored credential could not be decrypted',
  });
  const missingCredential = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: {
      accountId: '@missing-credential@fake.example',
      displayName: 'Missing credential',
    },
    credential: '',
    nextPollAt: new Date(now.getTime() - 1_000),
  });

  const report = await scheduler.tick(now, { force: true });

  assert.deepEqual(
    polled.slice().sort(),
    [w.account.id, notDue.id, unscheduled.id].sort(),
    'every enabled credential-valid account is polled, including those not yet due',
  );
  assert.deepEqual(
    report.runs.map((run) => run.siloAccountId).sort(),
    [w.account.id, notDue.id, unscheduled.id].sort(),
    'disabled and credential-error accounts are never polled',
  );
  assert.ok(report.runs.every((run) => run.outcome === 'quiet'));
  assert.deepEqual(report.skippedInFlight, []);

  // The normal quiet-poll cadence writes double the previous interval, or start
  // from the floor for an account that has never been polled. With no jitter
  // the next run is exactly the interval after the tick's clock reading.
  const afterDefault = await accountOf(w);
  assert.equal(afterDefault.pollIntervalMs, 4_000);
  assert.equal(afterDefault.nextPollAt?.getTime(), now.getTime() + 4_000);
  const afterNotDue = await accountOf(w, notDue.id);
  assert.equal(afterNotDue.pollIntervalMs, 4_000, 'a forced poll advances a not-due account through the normal policy');
  assert.equal(afterNotDue.nextPollAt?.getTime(), now.getTime() + 4_000);
  const afterUnscheduled = await accountOf(w, unscheduled.id);
  assert.equal(afterUnscheduled.pollIntervalMs, 2_000);
  assert.equal(afterUnscheduled.nextPollAt?.getTime(), now.getTime() + 2_000);

  const afterDisabled = await accountOf(w, disabled.id);
  assert.equal(afterDisabled.pollIntervalMs, undefined, 'a disabled account keeps its record untouched');
  assert.equal(afterDisabled.nextPollAt?.getTime(), disabled.nextPollAt?.getTime());
  const afterCredentialError = await accountOf(w, credentialError.id);
  assert.equal(afterCredentialError.pollIntervalMs, undefined, 'a credential-error account keeps its record untouched');
  assert.equal(afterCredentialError.nextPollAt?.getTime(), credentialError.nextPollAt?.getTime());
  assert.equal(afterCredentialError.credentialError, credentialError.credentialError);
  const afterMissing = await accountOf(w, missingCredential.id);
  assert.equal(afterMissing.pollIntervalMs, undefined);
  assert.equal(afterMissing.nextPollAt?.getTime(), missingCredential.nextPollAt?.getTime());
});

test('an ordinary tick with force false or absent still polls only due accounts', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const polled: string[] = [];
  const scheduler = schedulerFor(w, countingPoll(polled), { random: () => 0 });
  await scheduler.tick();
  polled.length = 0;

  const notDue = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@not-due@fake.example', displayName: 'Not due' },
    credential: 'not-due-credential',
    pollIntervalMs: 2_000,
    nextPollAt: new Date(w.clock.now().getTime() + 60 * 60_000),
  });
  const due = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@due@fake.example', displayName: 'Due' },
    credential: 'due-credential',
    nextPollAt: new Date(w.clock.now().getTime() - 1_000),
  });

  await scheduler.tick(w.clock.now(), { force: false });
  assert.deepEqual(polled, [due.id], 'only the due account is polled');
  assert.equal(polled.includes(notDue.id), false);
  assert.equal(polled.includes(w.account.id), false, 'the default account is not due either');

  polled.length = 0;
  await scheduler.tick(w.clock.now());
  assert.deepEqual(polled, [], 'an absent force option behaves as an ordinary tick');
});

test('a direct poll reports a missing credential as unavailable without inventing a decryption failure', async () => {
  const w = await walkthrough();
  const stored = await w.repo.getSiloAccount(w.account.id);
  assert.ok(stored !== undefined);
  await w.repo.updateSiloAccount({ ...stored, credential: '' });

  await assert.rejects(
    () => w.pipeline.recordPoll(w.account.id),
    (error: unknown) => {
      assert.ok(error instanceof SiloAccountUnavailableError);
      assert.equal(error.reason, 'missing-credential');
      return true;
    },
  );

  assert.equal((await w.repo.getSiloAccount(w.account.id))?.credentialError, undefined);
  assert.equal(w.log.methods().includes('fetchItems'), false);
});

test('a poll that meets an unavailable account after selection reports the account unavailable', async () => {
  const w = await walkthrough();
  const scheduler = schedulerFor(w, async (accountId) => {
    throw new SiloAccountUnavailableError(accountId, 'missing-credential');
  });

  const report = await scheduler.tick();

  assert.deepEqual(
    report.runs.map((run) => [run.siloAccountId, run.outcome]),
    [[w.account.id, 'account-unavailable']],
  );
});

test('an ordinary poll pass skips an account whose extension is not registered and leaves it out of the earliest due time', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const polled: string[] = [];
  const scheduler = schedulerFor(w, countingPoll(polled), { random: () => 0 });
  const now = w.clock.now();
  await w.repo.updateSiloAccount({
    ...w.account,
    pollIntervalMs: 2_000,
    nextPollAt: new Date(now.getTime() + 60 * 60_000),
  });
  const due = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@due@fake.example', displayName: 'Due' },
    credential: 'due-credential',
    nextPollAt: new Date(now.getTime() - 1_000),
  });
  const unregistered = await w.repo.createSiloAccount({
    extensionId: 'absent',
    identity: { accountId: '@absent@absent.example', displayName: 'Absent' },
    credential: 'absent-credential',
    nextPollAt: new Date(now.getTime() - 60_000),
  });

  const report = await scheduler.tick(now);

  assert.deepEqual(polled, [due.id], 'only the registered due account is polled');
  assert.deepEqual(report.runs, [{ siloAccountId: due.id, outcome: 'new-interactions' }]);
  assert.deepEqual(
    await w.repo.getSiloAccount(unregistered.id),
    unregistered,
    'the unregistered account is left untouched',
  );
  const scheduled = await accountOf(w, due.id);
  assert.equal(
    report.nextDueAt?.getTime(),
    scheduled.nextPollAt?.getTime(),
    'the earlier time of the unregistered account is ignored',
  );
  assert.deepEqual(await scheduler.nextDueAt(), scheduled.nextPollAt);
});

test('a forced poll pass skips an account whose extension is not registered and leaves it out of the earliest due time', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const polled: string[] = [];
  const scheduler = schedulerFor(w, countingPoll(polled, { created: 0, updated: 0 }), {
    random: () => 0,
  });
  const now = w.clock.now();
  const notDue = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@not-due@fake.example', displayName: 'Not due' },
    credential: 'not-due-credential',
    pollIntervalMs: 2_000,
    nextPollAt: new Date(now.getTime() + 60 * 60_000),
  });
  const unregistered = await w.repo.createSiloAccount({
    extensionId: 'absent',
    identity: { accountId: '@absent@absent.example', displayName: 'Absent' },
    credential: 'absent-credential',
    nextPollAt: new Date(now.getTime() - 60_000),
  });

  const report = await scheduler.tick(now, { force: true });

  assert.deepEqual(
    polled.slice().sort(),
    [w.account.id, notDue.id].sort(),
    'every other eligible account is polled',
  );
  assert.deepEqual(
    report.runs.map((run) => run.siloAccountId).sort(),
    [w.account.id, notDue.id].sort(),
    'the unregistered account has no run',
  );
  assert.deepEqual(report.skippedInFlight, []);
  assert.deepEqual(
    await w.repo.getSiloAccount(unregistered.id),
    unregistered,
    'the unregistered account is left untouched',
  );
  const scheduled = await Promise.all(
    [w.account.id, notDue.id].map((id) => accountOf(w, id)),
  );
  const earliest = Math.min(
    ...scheduled.map((account) => account.nextPollAt?.getTime() ?? Number.POSITIVE_INFINITY),
  );
  assert.equal(report.nextDueAt?.getTime(), earliest);
  assert.equal((await scheduler.nextDueAt())?.getTime(), earliest);
});

test('a forced tick skips an account already being polled while polling the other pollable accounts', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  const gate = deferred();
  let attempts = 0;
  let held = false;
  const polled: string[] = [];
  const scheduler = schedulerFor(
    w,
    async (siloAccountId) => {
      attempts += 1;
      polled.push(siloAccountId);
      if (held && siloAccountId === w.account.id) await gate.promise;
      return { created: 0, updated: 0 };
    },
    { random: () => 0 },
  );
  await scheduler.tick();
  polled.length = 0;
  w.clock.set((await accountOf(w)).nextPollAt ?? w.clock.now());
  held = true;

  const other = await w.repo.createSiloAccount({
    extensionId: 'fake',
    identity: { accountId: '@other@fake.example', displayName: 'Other' },
    credential: 'other-credential',
    pollIntervalMs: 2_000,
    nextPollAt: new Date(w.clock.now().getTime() + 60 * 60_000),
  });

  const overrunning = scheduler.tick();
  await settle();
  assert.deepEqual(polled, [w.account.id], 'the ordinary pass is polling the due account');

  const before = attempts;
  const forced = await scheduler.tick(w.clock.now(), { force: true });
  assert.deepEqual(forced.skippedInFlight, [w.account.id]);
  assert.deepEqual(
    forced.runs.map((run) => run.siloAccountId),
    [other.id],
    'the forced pass polls the other pollable account and leaves the in-flight one alone',
  );
  assert.equal(attempts, before + 1, 'no second poll of the in-flight account was started');

  gate.resolve();
  await overrunning;
  assert.equal(
    polled.filter((id) => id === w.account.id).length,
    1,
    'the in-flight account was polled exactly once across both passes',
  );
});

test('the poll loop forwards a forced wake to its tick and a bare wake remains ordinary', async () => {
  const w = await walkthrough({ extension: fakeExtension({ pollBounds: FAST }) });
  await w.repo.updateSiloAccount({
    ...w.account,
    pollIntervalMs: 2_000,
    nextPollAt: new Date(w.clock.now().getTime() + 60 * 60_000),
  });
  const polled: string[] = [];
  const wait = recordingWait();
  const scheduler = schedulerFor(w, countingPoll(polled, { created: 0, updated: 0 }), {
    waitUntil: wait.waitUntil,
    random: () => 0,
  });

  scheduler.start();
  await settle();
  assert.deepEqual(polled, [], 'the startup pass is ordinary and the account is not due');
  assert.equal(wait.calls.length, 1);

  scheduler.wake({ force: true });
  await settle();
  assert.deepEqual(polled, [w.account.id], 'the forced wake polled the not-due account');
  assert.equal(wait.calls.length, 2);

  scheduler.wake();
  await settle();
  assert.deepEqual(polled, [w.account.id], 'the ordinary wake left the account alone until it is due');
  assert.equal(wait.calls.length, 3);
  await scheduler.stop();
});
