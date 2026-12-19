# 03: AvatarWorker delegates to ScheduledLoop and the old sleep seam is removed

**What to build:** Replace AvatarWorker's private loop, wake controller and abortable sleep with one `ScheduledLoop`. It runs `runOnce()`, asks for the repository's next avatar job time, uses the existing avatar idle ceiling, logs the existing `an avatar pass failed` message, and receives the clock, logger, external signal and `waitUntil`. `start()`, `stop()` and `wake()` delegate to the loop; `runOnce()`, the avatar job state machine, attempts, backoff, supersede rules and persisted job fields remain unchanged. Service startup and `onAvatarWork` wake still reach the worker. Finish the timer-seam cleanup: remove the old `Sleep` type and all remaining `sleep` / `avatarSleep` injection fields from the avatar worker and service options, pass `ServiceOptions.waitUntil` to the worker, and update callers, demo wiring and tests. No compatibility alias remains.

**Blocked by:** 01 — Reusable ScheduledLoop with delivery and discovery on Croner; 02 — PollScheduler delegates its loop to ScheduledLoop

**Status:** ready-for-agent

- [ ] A started AvatarWorker runs due jobs immediately, then wakes at the next job time or its idle ceiling and handles new enqueued work through `wake()` without waiting for the ceiling.
- [ ] A wake during an avatar pass causes one follow-up pass after it; a pass failure logs `an avatar pass failed` and the loop stays alive.
- [ ] `stop()` cancels the wait and awaits the in-flight pass; an external abort behaves like stop; startup resumes persisted due jobs as before.
- [ ] Avatar job persistence, download/upload transitions, backoff, stale-version rejection, disabled-account pausing and no-storage behaviour are unchanged.
- [ ] No `Sleep` type or `sleep` / `avatarSleep` option remains; all four background loops use `waitUntil` or their existing due state without an old timer alias; callers, demo and tests are updated; typecheck and the full suite pass.
