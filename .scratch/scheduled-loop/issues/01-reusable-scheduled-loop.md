# 01: Reusable ScheduledLoop with delivery and discovery on Croner

**What to build:** Add one reusable `ScheduledLoop` for background passes. It accepts a pass to run, an optional `nextDueAt` query, a fixed interval or idle ceiling, a failure message, an injectable clock, logger and signal, and an injectable `waitUntil` seam. Without `nextDueAt` it is a fixed-cadence loop that runs immediately and waits the interval after each pass. With `nextDueAt` it is a due-driven loop that waits until the earlier of the returned due time and `now + intervalMs`, using `intervalMs` for a missing or past due time. Both modes run one pass at a time, log `run` and `nextDueAt` failures with the configured message and error text and keep looping, turn `wake()` into an immediate rerun (or one pending rerun during a pass), and let `stop()` cancel the wait and await in-flight work. Start twice is a no-op, stop is idempotent, restart after stop works, and an external abort signal stops the loop or prevents it from starting.

The default `waitUntil` uses a Croner one-shot job at the absolute date. Aborting the wait resolves it normally, stops the job and leaves no pending timer; an already-aborted signal creates no job. Only the scheduling module and its adapter tests import Croner, and the runtime dependency manifest and lockfile include it. Replace the service's private `RepeatingLoop`: Webmention delivery and own-site discovery each construct one `ScheduledLoop` with their existing intervals, existing failure log messages, logger, clock and shutdown signal. Add `waitUntil` to the service options for those loops. Leave PollScheduler, AvatarWorker, their sleep options and the log archiver untouched in this ticket. No database rows are written by the loop.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A caller can construct `ScheduledLoop` with the documented options and start it; the first pass runs immediately and later passes never overlap.
- [ ] Fixed-cadence waiting is measured after the previous pass completes, and due-driven waiting chooses the earlier of the due time and idle ceiling while treating missing or past due times as the full idle wait.
- [ ] `wake()` interrupts a wait, a wake during a pass causes exactly one immediate follow-up pass, repeated wakes collapse, and waking a non-running loop does nothing.
- [ ] A failing pass or due-time query logs the configured failure message with `{ error: String(error) }`, stays alive and waits the idle interval; the four existing failure messages remain unchanged.
- [ ] Start twice, stop before start, idempotent stop, stop during a wait/pass/query, restart after stop and external signal abort behave as specified.
- [ ] `waitUntil` receives the exact absolute date and a fresh abort signal per wait; abort is a normal return; the Croner adapter uses one-shot dates, creates no job for an aborted signal and stops its job when aborted.
- [ ] Delivery and discovery run through `ScheduledLoop` with their existing immediate start, intervals, error logs, shutdown and in-flight completion behaviour; `RepeatingLoop` is removed and `ServiceOptions.waitUntil` reaches both loops.
- [ ] Focused tests cover the loop contract and adapter with a fake clock and controllable wait, plus one short real Croner delay/abort; existing service, delivery, discovery, admin and demo tests pass; typecheck passes; no production module outside the scheduling module imports Croner.
