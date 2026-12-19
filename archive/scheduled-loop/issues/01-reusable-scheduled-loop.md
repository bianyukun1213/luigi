# 01: Reusable ScheduledLoop with delivery and discovery on Croner

**What to build:** Add one reusable `ScheduledLoop` for background passes. It accepts a pass to run, an optional `nextDueAt` query, a fixed interval or idle ceiling, a failure message, an injectable clock, logger and signal, and an injectable `waitUntil` seam. Without `nextDueAt` it is a fixed-cadence loop that runs immediately and waits the interval after each pass. With `nextDueAt` it is a due-driven loop that waits until the earlier of the returned due time and `now + intervalMs`, using `intervalMs` for a missing or past due time. Both modes run one pass at a time, log `run` and `nextDueAt` failures with the configured message and error text and keep looping, turn `wake()` into an immediate rerun (or one pending rerun during a pass), and let `stop()` cancel the wait and await in-flight work. Start twice is a no-op, stop is idempotent, restart after stop works, and an external abort signal stops the loop or prevents it from starting.

The default `waitUntil` uses a Croner one-shot job at the absolute date. Aborting the wait resolves it normally, stops the job and leaves no pending timer; an already-aborted signal creates no job. Only the scheduling module and its adapter tests import Croner, and the runtime dependency manifest and lockfile include it. Replace the service's private `RepeatingLoop`: Webmention delivery and own-site discovery each construct one `ScheduledLoop` with their existing intervals, existing failure log messages, logger, clock and shutdown signal. Add `waitUntil` to the service options for those loops. Leave PollScheduler, AvatarWorker, their sleep options and the log archiver untouched in this ticket. No database rows are written by the loop.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] A caller can construct `ScheduledLoop` with the documented options and start it; the first pass runs immediately and later passes never overlap.
- [x] Fixed-cadence waiting is measured after the previous pass completes, and due-driven waiting chooses the earlier of the due time and idle ceiling while treating missing or past due times as the full idle wait.
- [x] `wake()` interrupts a wait, a wake during a pass causes exactly one immediate follow-up pass, repeated wakes collapse, and waking a non-running loop does nothing.
- [x] A failing pass or due-time query logs the configured failure message with `{ error: String(error) }`, stays alive and waits the idle interval; the four existing failure messages remain unchanged.
- [x] Start twice, stop before start, idempotent stop, stop during a wait/pass/query, restart after stop and external signal abort behave as specified.
- [x] `waitUntil` receives the exact absolute date and a fresh abort signal per wait; abort is a normal return; the Croner adapter uses one-shot dates, creates no job for an aborted signal and stops its job when aborted.
- [x] Delivery and discovery run through `ScheduledLoop` with their existing immediate start, intervals, error logs, shutdown and in-flight completion behaviour; `RepeatingLoop` is removed and `ServiceOptions.waitUntil` reaches both loops.
- [x] Focused tests cover the loop contract and adapter with a fake clock and controllable wait, plus one short real Croner delay/abort; existing service, delivery, discovery, admin and demo tests pass; typecheck passes; no production module outside the scheduling module imports Croner.

## Comments

Implemented on ticket commit `74b263921273827b3f7fd1991cb2ebf5635a7e06` and merged
into `feat/scheduled-loop` in merge commit
`bb2bb97eaed78f4c2b43101ea3f147b40175cc52` (no conflicts).

Added `src/scheduling/scheduled-loop.ts` with `WaitUntil`, `ScheduledLoopOptions`,
`ScheduledLoop` and the Croner-backed default wait, plus contract/adapter tests
and service wiring tests. Delivery and own-site discovery now own `ScheduledLoop`
instances; the private `RepeatingLoop` is removed and `ServiceOptions.waitUntil`
reaches both loops. `croner` `^11.2.0` is a declared runtime dependency with the
lockfile updated. `PollScheduler` and `AvatarWorker` were left for tickets 02/03.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
605/605 tests.

Code-review fixes landed on ticket commit
`3908a9734a965efa44573d37caa46eddcd35e558` and were merged in
`848be5a09a709e2a7d0f0cf6caedc8a3bf6fb7bf` (no conflicts): shared scheduling test
doubles moved into `src/fixtures/test-doubles.ts`, the avatar-loop suite trimmed
to its seam, stale comments corrected, and a rejected `waitUntil` now logs the
configured failure instead of escaping as an unhandled rejection.

Final verification on the merged integration branch: `npm run typecheck` passed;
`npm test` passed 622/622 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
