# 04: Force full run — shared loop plumbing and account polling

**What to build:** The scheduled loop gains a force-aware pass context and force-aware wake, and the trigger surface gains an opt-in `Force full run`: a checkbox on the poll task row (unchecked by default) and an optional boolean `force` on the task run API, defaulting to false. Force flags combine with pending wakes so that any forced request makes the queued pass forced. The first task to gain force semantics is poll: a forced poll pass polls every enabled, credential-valid silo account regardless of `nextPollAt`, skips disabled and credential-error accounts, keeps per-account single-flight, and writes cadence normally afterwards. Until their own tickets land, other tasks refuse `force: true` with 400 and show no force checkbox, so a forced request is never silently treated as ordinary.

**Blocked by:** 03 — Run now — ordinary manual pass for every task

**Status:** ready-for-agent

- [ ] A pass callback receives whether the pass is forced; `wake()` remains an ordinary immediate pass and `wake({ force: true })` marks the next pass forced; force is sticky when requests coalesce; a forced wake during an in-flight pass makes the queued extra pass forced.
- [ ] The task API accepts an optional JSON body with optional boolean `force` (absent or `false` = ordinary; `true` = forced); invalid JSON or a non-boolean `force` answers 400; omitted or empty body stays ordinary.
- [ ] The poll row shows a `Force full run` checkbox, unchecked by default; checking it forces the poll pass; the other task rows still have no force control and `force: true` for them answers 400.
- [ ] A forced poll pass polls every enabled account without a credential error regardless of its `nextPollAt`, never polls disabled or credential-error accounts, keeps the per-account in-flight guard, and writes `pollIntervalMs`/`nextPollAt` through the normal cadence policy.
- [ ] An ordinary `Run now` on poll still polls only due accounts; `force` defaulting to false leaves behaviour unchanged.
- [ ] The task state exposes whether a pending wake is forced; the Tasks page and API expose it consistently.
- [ ] Tests cover loop force-wake/coalescing, forced vs ordinary poll selection, disabled/credential-error exclusion, single-flight and cadence writes, API validation and the checkbox default. `npm run typecheck` and `npm test` pass.
