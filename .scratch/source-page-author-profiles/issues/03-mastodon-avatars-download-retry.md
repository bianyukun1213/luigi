# 03: Retry avatar downloads and show Mastodon avatars

**What to build:** Extend the durable avatar work to cover failed downloads and make Mastodon interactions carry avatars end-to-end. The extension contract gains an optional deferred avatar operation that fetches bytes from a small extension-owned credential-free descriptor using the account's current credential and injected HTTP client. Persist download jobs in either download or upload state, retry transient failures with the same backoff loop, transition successful downloads into upload jobs, pause retries for disabled/undecryptable accounts without losing work, permanently discard invalid images, discard stale/superseded/tombstoned jobs, and never block interaction recording or Webmention delivery. Mastodon downloads `avatar` first and falls back to `avatar_static` when absent/invalid/oversized, creates a retry descriptor for transient failures, and renders the resulting avatar with the previously built storage/rendering pipeline.

**Blocked by:** source-page-author-profiles/02 — Cache uploaded avatars through the official S3 SDK

**Status:** ready-for-agent

- [ ] Normalized interactions can carry already-fetched avatar bytes or a retryable credential-free descriptor; extensions without the optional deferred-avatar operation remain valid.
- [ ] Download jobs persistence and transitions work through both repositories and across restart, including account credential refresh/disabled-account pause, permanent invalid discard, upload handoff and missing/deleted interaction cleanup.
- [ ] Retry timing uses 5 seconds doubling to 30 minutes with no attempt cap; job start/stop integrates with service lifecycle; recovery logs are structured and contain no secrets or raw bytes.
- [ ] Mastodon maps `avatar` then `avatar_static`, downloads via `ctx.fetch`, falls back across candidates as documented, records descriptors for transient failures and updates only that interaction's source page on eventual success.
- [ ] Success fills `u-photo`/avatar URL and changes ETag without redelivery; a newer observation supersedes pending download/upload work and stale completion cannot overwrite it; tombstones stop work.
- [ ] Extension/pipeline/service tests cover transient retry, permanent invalid, fallback ordering, disabled account, restart and the no-redelivery invariant.

