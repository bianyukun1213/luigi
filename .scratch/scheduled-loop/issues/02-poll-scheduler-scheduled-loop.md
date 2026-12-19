# 02: PollScheduler delegates its loop to ScheduledLoop

**What to build:** Replace PollScheduler's private loop, wait calculation, wake controller and abortable sleep with one `ScheduledLoop`. The loop runs `tick()`, asks for the existing earliest usable enabled account's `nextPollAt`, uses the existing idle ceiling as `intervalMs`, logs the existing `the poll loop could not complete a pass` message, and receives the clock, logger, external signal and `waitUntil`. `start()`, `stop()` and `wake()` delegate to it. Keep `tick(now)`, the cadence policy, jitter, rate-limit and retry behaviour, disabled/credential account handling, per-account in-flight reservations and public signatures intact. Replace the scheduler's `sleep` injection option with `waitUntil` and pass `ServiceOptions.waitUntil` through. Delete the old wait, sleep and wake fields and `abortableSleep`. Existing direct `tick(now)` tests stay; the two loop tests that inject `sleep` now control a fake `waitUntil` and assert absolute wake timing.

**Blocked by:** 01 — Reusable ScheduledLoop with delivery and discovery on Croner

**Status:** ready-for-agent

- [ ] A running PollScheduler polls what is due immediately, waits using the earliest account due time capped by the idle ceiling, and wakes to poll new due work without waiting out the sleep.
- [ ] A wake arriving during a pass causes one follow-up pass after it; concurrent ticks keep their per-account reservations and never poll one account twice.
- [ ] Cadence, jitter, rate-limit hints, transient backoff, credential-error and disabled-account handling and their logs are unchanged.
- [ ] The existing failure message is logged when the loop pass fails and the loop continues; `stop()` cancels the wait and waits for the in-flight pass.
- [ ] `PollSchedulerOptions` accepts `waitUntil` instead of `sleep`; service wiring passes it through; old loop/wait fields no longer exist; direct `tick(now)` tests and updated loop tests pass; typecheck passes.
