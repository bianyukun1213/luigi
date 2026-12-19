# 02: PollScheduler delegates its loop to ScheduledLoop

**What to build:** Replace PollScheduler's private loop, wait calculation, wake controller and abortable sleep with one `ScheduledLoop`. The loop runs `tick()`, asks for the existing earliest usable enabled account's `nextPollAt`, uses the existing idle ceiling as `intervalMs`, logs the existing `the poll loop could not complete a pass` message, and receives the clock, logger, external signal and `waitUntil`. `start()`, `stop()` and `wake()` delegate to it. Keep `tick(now)`, the cadence policy, jitter, rate-limit and retry behaviour, disabled/credential account handling, per-account in-flight reservations and public signatures intact. Replace the scheduler's `sleep` injection option with `waitUntil` and pass `ServiceOptions.waitUntil` through. Delete the old wait, sleep and wake fields and `abortableSleep`. Existing direct `tick(now)` tests stay; the two loop tests that inject `sleep` now control a fake `waitUntil` and assert absolute wake timing.

**Blocked by:** 01 — Reusable ScheduledLoop with delivery and discovery on Croner

**Status:** done

- [x] A running PollScheduler polls what is due immediately, waits using the earliest account due time capped by the idle ceiling, and wakes to poll new due work without waiting out the sleep.
- [x] A wake arriving during a pass causes one follow-up pass after it; concurrent ticks keep their per-account reservations and never poll one account twice.
- [x] Cadence, jitter, rate-limit hints, transient backoff, credential-error and disabled-account handling and their logs are unchanged.
- [x] The existing failure message is logged when the loop pass fails and the loop continues; `stop()` cancels the wait and waits for the in-flight pass.
- [x] `PollSchedulerOptions` accepts `waitUntil` instead of `sleep`; service wiring passes it through; old loop/wait fields no longer exist; direct `tick(now)` tests and updated loop tests pass; typecheck passes.

## Comments

Implemented on ticket commit `02cb1dcaf9bd277fa37947eadac78288fbcebbb5` and merged
into `feat/scheduled-loop` in merge commit
`63ffab12efa86ee09f9f11a81a2a5c2ad299eede` (no conflicts).

`PollScheduler` now owns one `ScheduledLoop` built with `run: () => this.tick()`,
`nextDueAt` from the existing enabled/credential-valid account `nextPollAt`,
`intervalMs: idleSleepMs`, the existing failure message and pass-through
clock/logger/signal/`waitUntil`. `start()`, `stop()` and `wake()` delegate; the
old loop state, wait calculation and abortable sleep are removed.
`PollSchedulerOptions` accepts `waitUntil` instead of `sleep`, and service wiring
passes it through. Direct `tick(now)` tests are unchanged; the two loop tests
assert absolute wake targets and new tests cover wake-during-wait work and
pass-failure retry.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
608/608 tests.

Final verification on the merged integration branch: `npm run typecheck` passed;
`npm test` passed 622/622 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
