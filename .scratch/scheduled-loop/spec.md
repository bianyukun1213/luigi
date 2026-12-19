# Spec: a reusable scheduled loop

Status: ready-for-agent

Design input: [ADR-0004](../../docs/adr/0004-async-repository-sqlite.md), [ADR-0007](../../docs/adr/0007-single-process.md), [ADR-0008](../../docs/adr/0008-extension-contract.md), [ADR-0012](../../docs/adr/0012-administration-is-local-single-writer.md), [the author refresh spec](../author-records-and-refresh/spec.md).

## Problem Statement

Several background behaviours currently carry their own copy of the same scheduling loop. `PollScheduler` owns a loop, wake machinery, an in-flight account set and an idle ceiling around the next account poll. `AvatarWorker` owns a second loop with its own wake machinery and idle ceiling around the next avatar job. A private `RepeatingLoop` inside the service owns a fixed-interval loop used for both Webmention delivery and own-site discovery. A fourth timer, `RotatedLogArchiver`, waits for rotated log files to settle before compressing them.

The first three repeat start, one-pass-at-a-time, wait, wake, error logging and graceful stop. Their differences are only when the next pass is due and what one pass does. A new due-driven background task such as author refresh would copy the same loop again. The shared part is a timer and loop lifecycle. Due times, attempts, backoff, retry rules and everything persisted belong to each task's domain data.

## Solution

Add one small reusable `ScheduledLoop` module. Every background task owns an instance and supplies a pass to run. The loop starts with one pass immediately, then waits in one of two modes:

- fixed cadence: no due-time query; wait a fixed interval after every pass;
- due-driven: after every pass ask the task when it is next due and wait for the earlier of that time and an idle ceiling.

The loop owns only in-memory lifecycle state. It has no repository, writes no database rows and owns no domain policy. `PollScheduler`, `AvatarWorker` and the service's delivery and discovery loops delegate their existing `start`, `wake` and `stop` to a `ScheduledLoop`. Their domain methods and their storage stay as they are. The default wait implementation uses Croner one-shot date jobs, hidden behind an injectable wait seam.

## User Stories

### One reusable loop

1. As a maintainer, I want one reusable scheduled loop for start, wait, wake, error handling and stop, so that each background task does not copy the same loop again.
2. As a maintainer, I want each background task to own one loop instance and supply only its pass and its next-due query, so that task-specific state stays in the task's module.
3. As a maintainer, I want the loop to have no repository or database access, so that scheduling cannot become a second source of truth for domain state.
4. As a maintainer, I want no global task registry, so that each task remains self-contained and there is no central table of task names to keep in sync.
5. As a maintainer, I want the loop to support fixed-cadence tasks, so that delivery and discovery keep their existing timing.
6. As a maintainer, I want the loop to support tasks whose next run comes from domain data, so that polling, avatar work and future author refresh can use the same loop.
7. As a maintainer, I want one loop API with a single mode switch (`nextDueAt` present or absent), so that callers learn only one scheduling model.
8. As a maintainer, I want the loop to accept an injected clock, so that due-time calculations are testable without real time.
9. As a maintainer, I want an injectable wait function, so that tests can control time without real timers.
10. As a maintainer, I want the production wait implementation to be the only place that uses Croner, so that no domain module or caller depends on the timer library's types or API.

### Start, pass and wait semantics

11. As a maintainer, I want `start()` to run the first pass immediately, so that a freshly started service does not wait a full interval before doing its first job.
12. As a maintainer, I want a loop instance to run at most one pass at a time, so that concurrent timers cannot overlap the same task.
13. As a maintainer, I want a pass's resolved value to be ignored, so that a task reports its results through its own domain data rather than through the loop.
14. As a service owner, I want a fixed-cadence task to wait the full interval after its pass finishes, so that delivery remains every 30 seconds after completion and discovery every 15 minutes.
15. As a service owner, I want a due-driven task to query its next due time after every pass, so that the next wake reflects the state the pass just wrote.
16. As a service owner, I want the loop to wait until the earlier of the due time and `now + intervalMs`, so that a close due time is honoured while an idle ceiling still rechecks the store.
17. As a service owner, I want a missing due time or one already at or before now to make the loop wait the full idle interval, so that the loop cannot spin.
18. As a service owner, I want the loop to use the injected clock for "now", so that fake-clock tests and real operation take the same code path.
19. As a maintainer, I want the loop to keep running after a pass or due-time query throws, logging the configured failure message and waiting the idle interval, so that one bad pass does not kill the background work.
20. As an operator, I want the existing failure log messages for delivery, discovery, polling and avatars preserved, so that operator log output and tests do not change.
21. As an operator, I want the loop to log a failing pass with the error text and without credentials or other secrets, so that failures are diagnosable without leaking data.
22. As a maintainer, I want a failing `nextDueAt` query to fall back to the idle interval rather than stopping the loop, so that a temporary store error recovers on the next pass.

### Wake and stop

23. As a service owner, I want `wake()` to cancel the current wait and run another pass immediately, so that connecting an account, enqueueing avatar work or adding a new due item is noticed without waiting out the sleep.
24. As a service owner, I want `wake()` during a pass to record one pending run that starts right after the current pass ends, so that a wake arriving during work is not lost and cannot overlap it.
25. As a maintainer, I want a second `wake()` while one is already pending to collapse into that pending run, so that repeated wakes do not queue an unbounded number of passes.
26. As a service owner, I want `wake()` on a loop that is not running to do nothing, so that callers can call it unconditionally.
27. As a service owner, I want `stop()` to be idempotent and to cancel the current wait, so that shutdown is quick and safe to call twice.
28. As a service owner, I want `stop()` to let an in-flight pass or due-time query settle before resolving, so that a shutdown never abandons work halfway.
29. As a service owner, I want a stopped loop to start no further pass, so that shutdown is final for that run.
30. As a service owner, I want a loop to be startable again after `stop()` unless an external abort signal has been aborted, so that restart semantics match the existing classes.
31. As a service owner, I want an external abort signal to stop a running loop in the same way as `stop()` and to prevent a not-yet-started loop from starting, so that service shutdown wiring stays simple.
32. As a maintainer, I want calling `start()` twice to do nothing, so that startup paths cannot create two concurrent loops for one task.
33. As a maintainer, I want `stop()` before start and `wake()` after stop to be harmless, so that lifecycle edge cases need no special-casing by callers.

### Wait seam and Croner

34. As a maintainer, I want the wait function to receive an absolute `Date` and an abort signal, so that the loop asks for a time rather than a duration and the production timer can schedule an exact date.
35. As a maintainer, I want the wait function to resolve when the date arrives or when the signal aborts, whichever happens first, so that `wake()` and `stop()` never wait out a long sleep.
36. As a maintainer, I want an abort to be a normal early resolution rather than an error, so that the loop can exit cleanly without logging a failure.
37. As a maintainer, I want the loop to pass a fresh signal for each wait and abort it only for that wait, so that a previous wake can never abort a later sleep.
38. As a maintainer, I want the default wait implementation to create one Croner job for the absolute date, so that Croner handles timer scheduling and cancellation.
39. As a maintainer, I want the default wait implementation to create no job when the signal is already aborted, so that stopped loops leave no pending timers.
40. As a maintainer, I want an aborted wait to stop its Croner job and remove its listener, so that stopping or waking a loop leaves no timer that keeps the process alive.
41. As a maintainer, I want Croner to receive a date rather than a cron expression, so that both fixed and due-driven tasks use the same one-shot wait and no caller writes cron expressions.
42. As a maintainer, I want only the scheduling module and its tests to import Croner, so that the rest of the service depends only on the loop's interface.
43. As a self-hoster, I want Croner to be a declared runtime dependency with an updated lockfile, so that a production install resolves it normally.
44. As a maintainer, I want no leftover `sleep(ms, signal)` injection or compatibility alias in the domain option types, so that there is one timer seam to learn.

### Existing tasks move onto the loop

45. As a service owner, I want Webmention delivery to keep running immediately at startup and then every 30 seconds after completion, so that delivery timing is unchanged.
46. As a service owner, I want own-site discovery to keep running immediately at startup and then every 15 minutes after completion, so that discovery timing is unchanged.
47. As a service owner, I want both service loops to keep using the configured override intervals and the existing interval floor, so that tests and configuration keep their current behaviour.
48. As a service owner, I want both service loops to stop with the service and still await in-flight work, so that graceful shutdown remains intact.
49. As a service owner, I want `PollScheduler` to keep its `tick(now)` method, cadence policy, jitter, rate-limit handling and per-account in-flight reservations, so that polling behaviour and direct tests stay unchanged.
50. As a service owner, I want `PollScheduler` to delegate only its loop lifecycle to a `ScheduledLoop`, with `nextDueAt` returning the existing earliest usable account `nextPollAt` and `intervalMs` using the existing idle ceiling, so that the scheduler's policy code is untouched.
51. As a service owner, I want `PollScheduler.start()`, `stop()` and `wake()` to keep their public signatures, so that the service and admin wiring change only where the loop is constructed.
52. As a service owner, I want `AvatarWorker` to keep `runOnce()`, its avatar job state machine and its `idleSleepMs` option, so that avatar retry behaviour is unchanged.
53. As a service owner, I want `AvatarWorker` to delegate its loop to `ScheduledLoop` with `nextDueAt` equal to the next avatar job time and `intervalMs` equal to its idle ceiling, so that it shares the loop without changing avatar policy.
54. As a service owner, I want `AvatarWorker.start()`, `stop()` and `wake()` to keep their public signatures, so that the pipeline's avatar wake callback and service shutdown continue to work.
55. As a service owner, I want `ServiceOptions.waitUntil` to be passed to all four loops and the old `sleep` / `avatarSleep` options removed, so that tests and deployments have one timer seam.
56. As a maintainer, I want `RepeatingLoop`, its private class and its old wake/sleep implementations removed, so that there is only one loop implementation in the codebase.
57. As a maintainer, I want callers that passed only timing values to keep working without changes, so that demo and configuration are unaffected.

### Boundaries that stay outside the loop

58. As a maintainer, I want the loop to own no due filtering, claim, retry counter, backoff, jitter, rate limit or per-account/per-author lock, so that domain policy stays with the domain.
59. As a maintainer, I want `PollScheduler` to keep its account in-flight set and `tick()` reservations, so that a direct `tick()` call respects the same invariants as a loop-driven pass.
60. As a maintainer, I want avatar job claiming, attempts and superseding, delivery target state, and author refresh eligibility to stay in their own modules, so that the loop remains a timer and lifecycle abstraction.
61. As a maintainer, I want no new database table, column, migration or repository method for the loop, so that existing domain rows remain the only schedule state.
62. As a maintainer, I want `RotatedLogArchiver` and the winston daily-rotation transport unchanged, so that log rotation and compression keep their own event-driven behaviour.
63. As a maintainer, I want no BullMQ or external queue dependency, so that the project keeps its single-process SQLite shape.
64. As a maintainer, I want author refresh not implemented in this change, so that the reusable loop can land as a behaviour-preserving refactor first.

### Verification and future use

65. As a future task author, I want to add a due-driven task by providing a pass function and a next-due query and by owning a `ScheduledLoop`, so that new background work needs no new scheduling code.
66. As a future task author, I want the author refresh feature to reuse this loop through its own service and next-due query, so that its automatic schedule shares the same timer and wake semantics.
67. As a maintainer, I want direct `tick(now)` and `runOnce()` tests to continue working, so that domain tests stay fast and deterministic.
68. As a maintainer, I want the loop's public interface to be the only new test seam, with injectable clock and wait, so that tests assert scheduling behaviour through the same interface callers use.
69. As a maintainer, I want the existing service, delivery, discovery, avatar, admin and demo tests to pass with the new loop, so that the refactor is demonstrably behaviour-preserving.
70. As a reviewer, I want typecheck and the full test suite to pass, so that the replacement of four loops is verified mechanically.

## Implementation Decisions

### Module shape and scope

- Add a new scheduling module exporting `WaitUntil`, `ScheduledLoopOptions` and `ScheduledLoop`. The loop is a class constructed with options, exposing `start(): void`, `wake(): void` and `stop(): Promise<void>`. It has no repository, database, network or logger dependency beyond the injected logger.
- Each background task owns its own instance. There is no global scheduler or task registry.
- Adopt the loop in the service's Webmention delivery and own-site discovery loops, in `PollScheduler`, and in `AvatarWorker`. Remove the private `RepeatingLoop` and each class's duplicated loop/wait/wake fields.
- Leave `RotatedLogArchiver`, the winston rotation transport, and all log rotation/compression/retention code untouched.
- Do not implement author refresh, do not add BullMQ or another queue, and do not change delivery, polling, discovery or avatar policy.

### Options and invariants

`ScheduledLoopOptions` contains:

- required `run: () => Promise<unknown>` — one pass; its result is ignored;
- required `intervalMs: number` — the fixed post-pass wait, or the idle ceiling when due-driven;
- required `failureMessage: string` — the message logged for a failed pass or due query;
- optional `nextDueAt?: () => Promise<Date | undefined>` — presence selects due-driven mode;
- optional `clock` (defaults to the system clock), `logger` (defaults to the silent logger), `signal?: AbortSignal`, and `waitUntil?: WaitUntil`.

`WaitUntil` is `(at: Date, signal: AbortSignal) => Promise<void>`. Its contract: resolve when `at` arrives or when `signal` aborts, whichever is first. Abort is a normal early return, never a rejection. The loop passes a fresh signal for each wait and aborts it on `wake()` or `stop()`.

Lifecycle and semantics:

- The constructor starts no work. `start()` runs the first pass immediately. Calling `start()` while running is a no-op. A stopped loop may be started again unless its external signal is aborted.
- Aborting the external signal stops the loop like `stop()`. A loop constructed with an already aborted signal never starts.
- At most one pass is in flight. The loop awaits `run`.
- After a pass, fixed mode targets `now + intervalMs`. Due mode awaits `nextDueAt()`: a returned date later than `now` gives target `min(due, now + intervalMs)`; `undefined` or a time at or before `now` waits the full `intervalMs`. `now` is read from the injected clock.
- A successful pass then waits for the target through `waitUntil`. `wake()` while waiting aborts the current wait and immediately runs another pass. `wake()` while a pass or due query is running records one pending run; when the current pass completes the loop runs again without waiting. Additional wakes during that pending state collapse into one. `wake()` on a non-running loop does nothing.
- A rejection from `run` or `nextDueAt` is logged as `logger.error(failureMessage, { error: String(error) })`. The loop stays alive and uses `intervalMs` as the idle wait for that iteration. A failing due query therefore falls back to the idle interval.
- `stop()` is idempotent, cancels any wait, lets an in-flight pass or due query settle, and resolves when the loop has exited. It never starts another pass. `stop()` before start, `stop()` twice, and `wake()` after stop are harmless.
- The loop's caller-supplied failure messages preserve existing log text: delivery `a delivery pass failed`; discovery `a discovery run failed`; polling `the poll loop could not complete a pass`; avatars `an avatar pass failed`.

### Wait adapter and dependency

- The default wait implementation creates one Croner job at the absolute `Date` and resolves when it fires. If the supplied signal is already aborted it returns immediately without creating a job. When the signal aborts while a job is pending, the job is stopped and the promise resolves; the abort listener is removed after firing. Ordinary timer firing or abort never rejects.
- Croner receives one-shot dates only; no caller writes cron expressions. Only the scheduling module and the adapter tests may import Croner.
- Add `croner` to runtime dependencies and update the lockfile consistently.
- Remove the old `Sleep` injection type and the `sleep` / `avatarSleep` service options. `PollSchedulerOptions`, `AvatarWorkerOptions` and `ServiceOptions` accept `waitUntil?: WaitUntil`; `ServiceOptions.waitUntil` is passed to all four loops, and the domain classes pass it through. No compatibility alias is retained.
- Existing timing options keep their names and defaults: `idleSleepMs`, `avatarIdleSleepMs`, `deliveryIntervalMs`, `discoveryIntervalMs`.

### Service loops

- Delivery is a fixed-cadence loop: `run` calls `pipeline.deliverPending()`; `intervalMs` uses the existing `max(1, deliveryIntervalMs ?? 30_000)` rule.
- Discovery is a fixed-cadence loop: `run` calls `crawler.run()`, logs `discovery run complete` with its result; `intervalMs` uses the existing `max(1, discoveryIntervalMs ?? 15 minutes)` rule.
- Both receive the service logger, clock and controller signal. Service start starts them; shutdown stops and awaits them exactly as before.
- No length of fixed-cadence history or scheduler state is persisted; startup always runs a pass immediately.

### PollScheduler integration

- Keep public `tick(now)`, cadence policy, jitter, rate-limit handling, disabled/credential handling, account in-flight reservation and logging.
- Construct one `ScheduledLoop` with `run: () => this.tick()`, `nextDueAt` returning the existing earliest usable enabled account `nextPollAt`, `intervalMs: idleSleepMs`, failure message `the poll loop could not complete a pass`, and pass-through clock, logger, external signal and `waitUntil`.
- `start()`, `stop()` and `wake()` delegate to the loop. Delete the old wait calculation, abortable sleep and wake/sleep fields. The loop's own single-pass guarantee supplements, and does not replace, `tick()`'s account in-flight reservations.

### AvatarWorker integration

- Keep public `runOnce()`, `idleSleepMs`, the avatar job state machine and its persistence.
- Construct one `ScheduledLoop` with `run: () => this.runOnce()`, `nextDueAt: () => repo.nextAvatarJobAt()`, `intervalMs: idleSleepMs`, failure message `an avatar pass failed`, and pass-through clock, logger, external signal and `waitUntil`.
- `start()`, `stop()` and `wake()` delegate to the loop. Delete the old loop, abortable sleep and wake/sleep fields.

### Data ownership

- The loop reads and writes no database. No table, column or migration is added for scheduling.
- `PollScheduler` continues to persist `nextPollAt` / `pollIntervalMs` through the account repository; `AvatarWorker` continues to persist avatar jobs and `next_attempt_at`; the delivery module continues to own target attempt state; the discovery crawler continues to own discovery state; author refresh (separate feature) will own its author due state. The loop only calls those modules and waits.

## Testing Decisions

Good tests assert observable behaviour at public seams: which pass runs, when the next wait targets, which failures are logged, when stop resolves, and that existing domain state transitions still happen. They use an injected fake clock and a controllable `waitUntil`, so scheduling tests never wait on real time and never inspect private fields. Domain tests keep calling public `tick(now)` / `runOnce()` / pipeline methods. The loop's interface is the single new test seam.

Approved seams:

1. **`ScheduledLoop` public interface.** Use a fake `Clock` and a fake `WaitUntil` to cover:
   - immediate first pass; fixed wait after completion; due wait equal to the earlier of the due time and the ceiling; missing or past due time waiting the full `intervalMs`; a due query after every pass; using the injected clock for the target date;
   - at most one pass at a time; wake during wait; wake during pass producing exactly one extra pass; repeated wake collapsing; wake ignored when not running;
   - pass and due-query errors logged with the configured message and error text, then continued looping after the idle wait;
   - stop during wait; stop during pass and during a due query; idempotent stop; start twice; stop before start; restart after stop; external signal abort. Pre-start/after-stop wake is harmless.
2. **Wait seam and Croner adapter.** Through the same wait seam, verify `waitUntil` receives the exact absolute date and a fresh abort signal, and an aborted wait is a normal return. Exercise the production adapter at least once with a short real delay and once by aborting a pending wait; confirm no pending job remains after abort. Only the adapter tests may import Croner beyond the scheduling module. Existing test style uses `node:test`, fake clocks and injected sleeps; see the poll scheduler, avatar service and delivery tests.
3. **Existing domain and service seams.** Keep all direct `tick(now)` and `runOnce()` tests. Update the two poll-scheduler loop tests that currently inject `sleep` to assert the absolute wake target through a fake `waitUntil`. Existing `startService` tests, delivery/discovery tests, avatar-service tests, admin-view tests and local-demo tests must still observe the same start-immediate cadence, wake behaviour, error logs, graceful shutdown and in-flight completion. The existing scheduler test that stops a real-timer wait early should use the Croner-backed default wait and still finish promptly. The full test suite and `tsc --noEmit` pass.

Prior art: the poll scheduler tests for start/tick/wait/stop and the abortable default sleep; avatar-service tests for persisted avatar jobs and real-timer wake; pipeline delivery tests; discovery service tests; service start/stop tests; the fake clock and recording-log fixtures.

## Out of Scope

- Author records and author refresh implementation; that feature has its own spec and will reuse this loop later.
- BullMQ, Redis, PostgreSQL or any external queue.
- A global task registry, database task table, lease system or persisted scheduler state.
- Changing delivery, polling, discovery, avatar, jitter, backoff, rate-limit or retry policies.
- Log rotation, log compression, log retention, or replacing `RotatedLogArchiver`'s temporary 10 ms readiness check.
- Compatibility aliases for the removed `sleep` / `avatarSleep` options.
- Cron expressions, time-zone-aware wall-clock scheduling, clustering or distribution.
- Making the scheduler write domain rows, manage retention, or implement retries.

## Further Notes

- The loop replaces only the shared timer and lifecycle code. `PollScheduler` still decides when an account is due and persists its cadence; `AvatarWorker` still owns avatar job persistence; the service still owns its fixed cadences. This keeps due times beside the data they describe and avoids cross-table atomicity problems.
- Croner is deliberately limited to a one-shot absolute-date wait. Fixed and due-driven tasks share that one mechanism; callers never write cron expressions.
- The author refresh specification is written independently and lists this loop as its wake mechanism.
