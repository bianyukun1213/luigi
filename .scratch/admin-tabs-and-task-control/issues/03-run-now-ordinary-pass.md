# 03: Run now — ordinary manual pass for every task

**What to build:** Every enabled task row gets a `Run now` form, and an authenticated task API can trigger the same wake. Triggering wakes the task's existing scheduled loop for one ordinary pass and returns immediately without waiting for the pass to finish: the HTML form redirects back to the Tasks tab, and the JSON API answers 202 with the task's current state. The task then shows running or queued. Ordinary semantics stay in force: poll considers only due silo accounts, delivery only targets awaiting delivery now, author-refresh only due eligible authors, avatars only due avatar jobs, and discovery a normal crawl that keeps its negative-result cache. A trigger during an in-flight pass queues exactly one extra pass after it finishes; repeated triggers coalesce; passes of one task never overlap. A manual trigger writes a structured lifecycle log naming the task.

**Blocked by:** 02 — Tasks tab shows the five scheduled tasks

**Status:** ready-for-agent

- [ ] Each enabled task row has a `Run now` form posting to `<admin root>/tasks/:id/run`; success answers 303 back to the Tasks tab.
- [ ] `POST <admin root>/api/tasks/:id/run` triggers the task and answers 202 with the task's current state immediately, before a deliberately slow pass finishes.
- [ ] Unknown task id answers 404, a disabled task (avatars without avatar storage) 409, an unsupported method 405 and missing/invalid authentication 401.
- [ ] Triggering each of the five enabled tasks wakes its existing scheduled loop for a normal pass: poll polls only due accounts, delivery attempts only targets awaiting delivery now, author-refresh refreshes only due eligible authors, avatars processes only due jobs, discovery runs normally with its negative-result cache.
- [ ] A wake requested while a pass is running causes one extra pass immediately after the current pass; repeated wakes coalesce; two passes of one task never overlap.
- [ ] After a successful trigger the Tasks tab shows the task as running or queued and continues its auto-refresh until the pass ends, when the last result and next times are shown.
- [ ] A structured lifecycle event records each manual trigger with the task id; no token or credential appears in it.
- [ ] Tests cover the form/API contracts and status codes, immediate response, ordinary due rules for every task, queued extra pass, coalescing and no overlap. `npm run typecheck` and `npm test` pass.
