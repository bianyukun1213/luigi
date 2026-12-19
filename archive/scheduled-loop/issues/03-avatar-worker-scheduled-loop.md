# 03: AvatarWorker delegates to ScheduledLoop and the old sleep seam is removed

**What to build:** Replace AvatarWorker's private loop, wake controller and abortable sleep with one `ScheduledLoop`. It runs `runOnce()`, asks for the repository's next avatar job time, uses the existing avatar idle ceiling, logs the existing `an avatar pass failed` message, and receives the clock, logger, external signal and `waitUntil`. `start()`, `stop()` and `wake()` delegate to the loop; `runOnce()`, the avatar job state machine, attempts, backoff, supersede rules and persisted job fields remain unchanged. Service startup and `onAvatarWork` wake still reach the worker. Finish the timer-seam cleanup: remove the old `Sleep` type and all remaining `sleep` / `avatarSleep` injection fields from the avatar worker and service options, pass `ServiceOptions.waitUntil` to the worker, and update callers, demo wiring and tests. No compatibility alias remains.

**Blocked by:** 01 — Reusable ScheduledLoop with delivery and discovery on Croner; 02 — PollScheduler delegates its loop to ScheduledLoop

**Status:** done

- [x] A started AvatarWorker runs due jobs immediately, then wakes at the next job time or its idle ceiling and handles new enqueued work through `wake()` without waiting for the ceiling.
- [x] A wake during an avatar pass causes one follow-up pass after it; a pass failure logs `an avatar pass failed` and the loop stays alive.
- [x] `stop()` cancels the wait and awaits the in-flight pass; an external abort behaves like stop; startup resumes persisted due jobs as before.
- [x] Avatar job persistence, download/upload transitions, backoff, stale-version rejection, disabled-account pausing and no-storage behaviour are unchanged.
- [x] No `Sleep` type or `sleep` / `avatarSleep` option remains; all four background loops use `waitUntil` or their existing due state without an old timer alias; callers, demo and tests are updated; typecheck and the full suite pass.

## Comments

Implemented on ticket commit `17c14546d92cafa298241fc5478d7038d96d43ed` and merged
into `feat/scheduled-loop` in merge commit
`9da0b0ced00bfe669677db06e25c529b06e7735b` (no conflicts).

`AvatarWorker` now owns one `ScheduledLoop` with `run: () => this.runOnce()`,
`nextDueAt: () => repo.nextAvatarJobAt()`, `intervalMs: idleSleepMs`, failure
message `an avatar pass failed`, and pass-through clock/logger/signal/`waitUntil`.
`start()`, `stop()` and `wake()` delegate; the private loop and abortable sleep
are removed. The `Sleep` type and `sleep` / `avatarSleep` service options are
gone; `ServiceOptions.waitUntil` reaches all four loops. `runOnce()`, avatar job
persistence, retry/backoff, supersede and no-storage behaviour are unchanged.
New `avatar-worker-loop.test.ts` covers the avatar loop seam with a fake clock
and controllable wait.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
619/619 tests.

Final verification on the merged integration branch: `npm run typecheck` passed;
`npm test` passed 622/622 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
