# 05: Force full run — delivery

**What to build:** The delivery task gains force semantics through its task row checkbox and the run API. A forced delivery pass attempts every target in `unsent` or `error` state regardless of `nextAttemptAt`; `sent`, `skipped` and `failed` targets remain untouched. Attempt outcome, attempt count, endpoint rediscovery and next-attempt bookkeeping follow the normal delivery rules, and an ordinary `Run now` keeps attempting only targets awaiting delivery now. The repository gains a way to list all pending-delivery targets without the time predicate, with SQLite and in-memory implementations returning the same set in the same order.

**Blocked by:** 04 — Force full run — shared loop plumbing and account polling

**Status:** ready-for-agent

- [ ] The delivery row shows the `Force full run` checkbox (unchecked by default) and `force: true` is accepted for the delivery task.
- [ ] A forced delivery pass attempts every `unsent` and `error` target regardless of `nextAttemptAt`.
- [ ] `sent`, `skipped` and `failed` targets are not attempted by a forced pass; failed targets still rely on the existing manual Resend.
- [ ] Normal delivery outcome fields, attempt count, rediscovery and next attempt time are written by a forced pass just as by an ordinary attempt, and the delivery summary counts the attempts.
- [ ] An ordinary delivery `Run now` still attempts only targets awaiting delivery now.
- [ ] Repository support lists all pending-delivery targets ignoring time, with identical ordering and behaviour in both SQLite and in-memory implementations.
- [ ] Service-level tests cover forced and ordinary delivery selection through the Tasks trigger, plus repository contract tests for the new query. `npm run typecheck` and `npm test` pass.
