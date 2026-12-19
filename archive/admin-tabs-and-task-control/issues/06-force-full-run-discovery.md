# 06: Force full run — discovery

**What to build:** The discovery task gains force semantics through its task row checkbox and the run API. A forced discovery pass ignores the persisted no-syndication negative result and re-examines every own-site fallback permalink, including permalinks whose feed version is unchanged and the removed-mapping reconciliation path. Feed discovery, pagination, mapping updates and retractions, and recording the discovery run time behave as normal. An ordinary `Run now` keeps using the negative-result cache.

**Blocked by:** 04 — Force full run — shared loop plumbing and account polling

**Status:** done

- [x] The discovery row shows the `Force full run` checkbox (unchecked by default) and `force: true` is accepted for the discovery task.
- [x] A forced discovery pass re-fetches and re-parses every own-site fallback permalink that would otherwise be skipped by a persisted no-syndication negative result, even when the feed entry version is unchanged.
- [x] Removed-mapping reconciliation also re-examines a previously negative page during a forced pass.
- [x] Forced discovery still updates or retracts discovered syndication mappings correctly and records the run time; the new negative result is persisted for later ordinary runs.
- [x] An ordinary discovery `Run now` still skips pages whose persisted negative result and feed version allow the skip.
- [x] Crawler tests use a local own-site fixture to prove forced vs ordinary negative-cache behaviour and mapping reconciliation; service-level tests cover the trigger path. `npm run typecheck` and `npm test` pass.

## Comments

Implemented on ticket commit `25687d9f261c95119f728688fce2a7b3b1a18844` (ticket
tip `89de346fb0393e8eef6f6b280165d7c25b7e99dc` merged siblings) and merged into
`feat/admin-tabs-and-task-control` in merge commit
`4f097b4e2f4568a956ec4856b4a2ff4e49008ab3`.

`DiscoveryCrawler.run(options?: { force?: boolean })` bypasses the persisted
no-syndication negative-result skip when forced, both for fallback permalinks
with unchanged feed versions and for removed-mapping reconciliation, re-fetching
and re-parsing every own-site fallback permalink. Feed paging, mapping
updates/retractions and recording the discovery run time are unchanged, and the
new reading is persisted for later ordinary runs. The discovery descriptor has
`forceSupported: true` and its loop forwards `context.force`; the discovery
row renders the unchecked `Force full run` checkbox.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
795/795 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
