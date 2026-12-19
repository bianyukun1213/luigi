# 05: Force full run — delivery

**What to build:** The delivery task gains force semantics through its task row checkbox and the run API. A forced delivery pass attempts every target in `unsent` or `error` state regardless of `nextAttemptAt`; `sent`, `skipped` and `failed` targets remain untouched. Attempt outcome, attempt count, endpoint rediscovery and next-attempt bookkeeping follow the normal delivery rules, and an ordinary `Run now` keeps attempting only targets awaiting delivery now. The repository gains a way to list all pending-delivery targets without the time predicate, with SQLite and in-memory implementations returning the same set in the same order.

**Blocked by:** 04 — Force full run — shared loop plumbing and account polling

**Status:** done

- [x] The delivery row shows the `Force full run` checkbox (unchecked by default) and `force: true` is accepted for the delivery task.
- [x] A forced delivery pass attempts every `unsent` and `error` target regardless of `nextAttemptAt`.
- [x] `sent`, `skipped` and `failed` targets are not attempted by a forced pass; failed targets still rely on the existing manual Resend.
- [x] Normal delivery outcome fields, attempt count, rediscovery and next attempt time are written by a forced pass just as by an ordinary attempt, and the delivery summary counts the attempts.
- [x] An ordinary delivery `Run now` still attempts only targets awaiting delivery now.
- [x] Repository support lists all pending-delivery targets ignoring time, with identical ordering and behaviour in both SQLite and in-memory implementations.
- [x] Service-level tests cover forced and ordinary delivery selection through the Tasks trigger, plus repository contract tests for the new query. `npm run typecheck` and `npm test` pass.

## Comments

Implemented on ticket commit `c53ba260a3afb014eeb06937e0a2e528f7b14c68` and
merged into `feat/admin-tabs-and-task-control` in merge commit
`ef5909a0e0c2c9767342211eec47f433358c8e94` (no conflicts).

Delivery force support: descriptor `forceSupported: true`, delivery loop passes
`context.force` into `pipeline.deliverPending`, and `DeliveryService.run({ force })`
selects the new repository query `listPendingDeliveryTargets()` (unsent and
error targets regardless of `nextAttemptAt`; sent/skipped/failed never
selected). Both SQLite and in-memory repositories implement the query with
identical creation-order results and contract tests. Attempts, endpoint
rediscovery, backoff and summary stay on the normal delivery path. The delivery
row renders the unchecked `Force full run` checkbox.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
781/781 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
