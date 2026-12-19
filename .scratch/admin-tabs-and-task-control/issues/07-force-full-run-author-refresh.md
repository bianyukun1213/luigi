# 07: Force full run — author refresh

**What to build:** The author-refresh task gains force semantics through its task row checkbox and the run API. A forced author-refresh pass considers every author with a live source page, a registered lookup-capable extension and a usable silo account, ignoring `nextDueAt`, failure backoff, the `unavailable` mark and the per-pass batch cap. It keeps the existing concurrency bound, per-author and per-account single-flight, and still honours a silo account's cooldown/retry-after: an author whose extension has only cooling accounts produces no request. Successful and failed refreshes write the normal bookkeeping, and success clears the unavailable mark as manual refresh already does. Ordinary passes and the per-author manual refresh API keep their current trigger labels and behaviour.

**Blocked by:** 04 — Force full run — shared loop plumbing and account polling

**Status:** ready-for-agent

- [ ] The author-refresh row shows the `Force full run` checkbox (unchecked by default) and `force: true` is accepted for the author-refresh task.
- [ ] A forced author-refresh pass selects authors with a live source page, a registered extension that implements `fetchAuthorProfile`, and at least one usable silo account; it ignores `nextDueAt`, failure backoff, the `unavailable` mark and the normal per-pass batch limit.
- [ ] The pass keeps its concurrency bound, per-author single-flight and per-account single-flight; overlapping triggers do not duplicate refresh requests.
- [ ] An extension whose usable silo accounts are all cooling makes no request during a forced pass; the silo retry-after rule still delays the author.
- [ ] Successful and failed forced refreshes update profile text, snapshots, avatar work and refresh bookkeeping through the normal paths; success clears the unavailable mark; the loop-driven pass keeps its existing scheduled trigger label.
- [ ] An ordinary author-refresh `Run now` keeps selecting only due, non-unavailable authors; the existing per-author manual refresh endpoint keeps its contract.
- [ ] Tests cover the forced candidate set, unavailable/not-due/beyond-batch authors, cooling accounts, concurrency/single-flight and bookkeeping. `npm run typecheck` and `npm test` pass.
