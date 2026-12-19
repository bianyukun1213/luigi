# 06: Force full run — discovery

**What to build:** The discovery task gains force semantics through its task row checkbox and the run API. A forced discovery pass ignores the persisted no-syndication negative result and re-examines every own-site fallback permalink, including permalinks whose feed version is unchanged and the removed-mapping reconciliation path. Feed discovery, pagination, mapping updates and retractions, and recording the discovery run time behave as normal. An ordinary `Run now` keeps using the negative-result cache.

**Blocked by:** 04 — Force full run — shared loop plumbing and account polling

**Status:** ready-for-agent

- [ ] The discovery row shows the `Force full run` checkbox (unchecked by default) and `force: true` is accepted for the discovery task.
- [ ] A forced discovery pass re-fetches and re-parses every own-site fallback permalink that would otherwise be skipped by a persisted no-syndication negative result, even when the feed entry version is unchanged.
- [ ] Removed-mapping reconciliation also re-examines a previously negative page during a forced pass.
- [ ] Forced discovery still updates or retracts discovered syndication mappings correctly and records the run time; the new negative result is persisted for later ordinary runs.
- [ ] An ordinary discovery `Run now` still skips pages whose persisted negative result and feed version allow the skip.
- [ ] Crawler tests use a local own-site fixture to prove forced vs ordinary negative-cache behaviour and mapping reconciliation; service-level tests cover the trigger path. `npm run typecheck` and `npm test` pass.
