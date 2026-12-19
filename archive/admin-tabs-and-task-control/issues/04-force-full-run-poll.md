# 04: Force full run — shared loop plumbing and account polling

**What to build:** The scheduled loop gains a force-aware pass context and force-aware wake, and the trigger surface gains an opt-in `Force full run`: a checkbox on the poll task row (unchecked by default) and an optional boolean `force` on the task run API, defaulting to false. Force flags combine with pending wakes so that any forced request makes the queued pass forced. The first task to gain force semantics is poll: a forced poll pass polls every enabled, credential-valid silo account regardless of `nextPollAt`, skips disabled and credential-error accounts, keeps per-account single-flight, and writes cadence normally afterwards. Until their own tickets land, other tasks refuse `force: true` with 400 and show no force checkbox, so a forced request is never silently treated as ordinary.

**Blocked by:** 03 — Run now — ordinary manual pass for every task

**Status:** done

- [x] A pass callback receives whether the pass is forced; `wake()` remains an ordinary immediate pass and `wake({ force: true })` marks the next pass forced; force is sticky when requests coalesce; a forced wake during an in-flight pass makes the queued extra pass forced.
- [x] The task API accepts an optional JSON body with optional boolean `force` (absent or `false` = ordinary; `true` = forced); invalid JSON or a non-boolean `force` answers 400; omitted or empty body stays ordinary.
- [x] The poll row shows a `Force full run` checkbox, unchecked by default; checking it forces the poll pass; the other task rows still have no force control and `force: true` for them answers 400.
- [x] A forced poll pass polls every enabled account without a credential error regardless of its `nextPollAt`, never polls disabled or credential-error accounts, keeps the per-account in-flight guard, and writes `pollIntervalMs`/`nextPollAt` through the normal cadence policy.
- [x] An ordinary `Run now` on poll still polls only due accounts; `force` defaulting to false leaves behaviour unchanged.
- [x] The task state exposes whether a pending wake is forced; the Tasks page and API expose it consistently.
- [x] Tests cover loop force-wake/coalescing, forced vs ordinary poll selection, disabled/credential-error exclusion, single-flight and cadence writes, API validation and the checkbox default. `npm run typecheck` and `npm test` pass.

## Comments

Implemented on ticket commit `6202c82e21ba5acb5091b0013167cadc1392a02d` and
merged into `feat/admin-tabs-and-task-control` in merge commit
`f55e03c3a4e12519562a5ee0913df6e28d890a8c` (no conflicts).

The task run API accepts an optional JSON body with an optional boolean
`force` (absent/false ordinary, invalid JSON or non-boolean `force` 400).
Tasks gained a `forceSupported` descriptor/view flag; only poll supports force
in this ticket, so other enabled tasks refuse `force: true` with 400 and show
no force checkbox. `PollScheduler.tick` accepts `{ force }` fed from the loop
pass context: forced ticks poll every enabled, credential-valid account
regardless of `nextPollAt`, skip disabled and credential-error accounts, keep
per-account single-flight and write the normal cadence. The Tasks page shows the
poll row's unchecked `Force full run` checkbox and marks a pending forced wake.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
777/777 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
