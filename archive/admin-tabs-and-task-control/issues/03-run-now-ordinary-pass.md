# 03: Run now — ordinary manual pass for every task

**What to build:** Every enabled task row gets a `Run now` form, and an authenticated task API can trigger the same wake. Triggering wakes the task's existing scheduled loop for one ordinary pass and returns immediately without waiting for the pass to finish: the HTML form redirects back to the Tasks tab, and the JSON API answers 202 with the task's current state. The task then shows running or queued. Ordinary semantics stay in force: poll considers only due silo accounts, delivery only targets awaiting delivery now, author-refresh only due eligible authors, avatars only due avatar jobs, and discovery a normal crawl that keeps its negative-result cache. A trigger during an in-flight pass queues exactly one extra pass after it finishes; repeated triggers coalesce; passes of one task never overlap. A manual trigger writes a structured lifecycle log naming the task.

**Blocked by:** 02 — Tasks tab shows the five scheduled tasks

**Status:** done

- [x] Each enabled task row has a `Run now` form posting to `<admin root>/tasks/:id/run`; success answers 303 back to the Tasks tab.
- [x] `POST <admin root>/api/tasks/:id/run` triggers the task and answers 202 with the task's current state immediately, before a deliberately slow pass finishes.
- [x] Unknown task id answers 404, a disabled task (avatars without avatar storage) 409, an unsupported method 405 and missing/invalid authentication 401.
- [x] Triggering each of the five enabled tasks wakes its existing scheduled loop for a normal pass: poll polls only due accounts, delivery attempts only targets awaiting delivery now, author-refresh refreshes only due eligible authors, avatars processes only due jobs, discovery runs normally with its negative-result cache.
- [x] A wake requested while a pass is running causes one extra pass immediately after the current pass; repeated wakes coalesce; two passes of one task never overlap.
- [x] After a successful trigger the Tasks tab shows the task as running or queued and continues its auto-refresh until the pass ends, when the last result and next times are shown.
- [x] A structured lifecycle event records each manual trigger with the task id; no token or credential appears in it.
- [x] Tests cover the form/API contracts and status codes, immediate response, ordinary due rules for every task, queued extra pass, coalescing and no overlap. `npm run typecheck` and `npm test` pass.

## Comments

Implemented on ticket commit `a743b3a1cfb4ffc7625f21b05c73a9a3ae6b3a71` and
merged into `feat/admin-tabs-and-task-control` in merge commit
`50a74e06720b5b64d45bc542c2c76cd7ff101fb4` (no conflicts).

Every enabled task row now has a `Run now` form posting to
`<admin root>/tasks/:id/run` and redirecting 303 back to the Tasks tab;
`POST <admin root>/api/tasks/:id/run` answers 202 with the task's current
state without awaiting the pass. Triggers wake the task's existing scheduled
loop and log the structured `task run requested` event with `taskId` and
`force`. Unknown ids answer 404, disabled tasks 409, unsupported methods 405
and missing credentials 401. Tests cover immediate responses, queued extra
passes, coalescing, no overlap and ordinary due rules for all five tasks.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
768/768 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
