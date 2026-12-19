# 07: Force full run — author refresh

**What to build:** The author-refresh task gains force semantics through its task row checkbox and the run API. A forced author-refresh pass considers every author with a live source page, a registered lookup-capable extension and a usable silo account, ignoring `nextDueAt`, failure backoff, the `unavailable` mark and the per-pass batch cap. It keeps the existing concurrency bound, per-author and per-account single-flight, and still honours a silo account's cooldown/retry-after: an author whose extension has only cooling accounts produces no request. Successful and failed refreshes write the normal bookkeeping, and success clears the unavailable mark as manual refresh already does. Ordinary passes and the per-author manual refresh API keep their current trigger labels and behaviour.

**Blocked by:** 04 — Force full run — shared loop plumbing and account polling

**Status:** done

- [x] The author-refresh row shows the `Force full run` checkbox (unchecked by default) and `force: true` is accepted for the author-refresh task.
- [x] A forced author-refresh pass selects authors with a live source page, a registered extension that implements `fetchAuthorProfile`, and at least one usable silo account; it ignores `nextDueAt`, failure backoff, the `unavailable` mark and the normal per-pass batch limit.
- [x] The pass keeps its concurrency bound, per-author single-flight and per-account single-flight; overlapping triggers do not duplicate refresh requests.
- [x] An extension whose usable silo accounts are all cooling makes no request during a forced pass; the silo retry-after rule still delays the author.
- [x] Successful and failed forced refreshes update profile text, snapshots, avatar work and refresh bookkeeping through the normal paths; success clears the unavailable mark; the loop-driven pass keeps its existing scheduled trigger label.
- [x] An ordinary author-refresh `Run now` keeps selecting only due, non-unavailable authors; the existing per-author manual refresh endpoint keeps its contract.
- [x] Tests cover the forced candidate set, unavailable/not-due/beyond-batch authors, cooling accounts, concurrency/single-flight and bookkeeping. `npm run typecheck` and `npm test` pass.

## Comments

Implemented on ticket commit `9f3a0137e3d811c7bf919cfe93555bc25bd36c86` (ticket
tip `13430310df6eb9cd8b07b5accc7b65255d24de5e`) and merged into
`feat/admin-tabs-and-task-control` in merge commit
`420181151fe41e4cbcebfda8a74b923ec51a6375`.

`AuthorRefreshService.tick(now, { force })` forced passes consider every author
with a live source page, a lookup-capable registered extension and a usable
silo account, ignoring `nextDueAt`, failure backoff, the `unavailable` mark
and the batch cap. They keep the concurrency bound, per-author and per-account
single-flight, and the silo account cooldown/`retryAfter` rule (all-cooling
accounts produce no request). Bookkeeping, profile text, snapshots and avatar
work follow the normal paths; success clears `unavailableAt`; loop passes keep
the `scheduled` label and the manual API keeps `manual`.
`AuthorRefreshScheduler` forwards `context.force`; author-refresh's descriptor
has `forceSupported: true` and its row renders the unchecked
`Force full run` checkbox.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
801/801 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
