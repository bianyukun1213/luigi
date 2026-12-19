# Spec: author records and author refresh

Status: done

> Historical record. ADR-0023 removed the own-action refusal and connected-author avatar shortcuts described in this spec; the author-record, identity and refresh rules remain as amended by ADR-0021 and ADR-0023.

This specification implements the pre-release fresh-data policy in ADR-0021. That policy is temporary: before a stable or production release, `luigi` must restore versioned schema migrations from the production baseline so released data survives upgrades.

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0021](../../docs/adr/0021-author-records-and-refresh.md), [ADR-0019](../../docs/adr/0019-author-profiles-and-avatar-storage.md), [ADR-0008](../../docs/adr/0008-extension-contract.md), [ADR-0004](../../docs/adr/0004-async-repository-sqlite.md), [ADR-0012](../../docs/adr/0012-administration-is-local-single-writer.md), [the scheduled loop spec](../scheduled-loop/spec.md).

## Problem Statement

Every source page currently renders an author profile captured per **interaction**. When someone changes their display name, handle, profile URL or avatar, the change reaches only the pages that happen to be observed again. The other live pages of that same person keep an older presentation, and there is no record of the person behind the interactions: no stable identity to ask a silo about, no one place to schedule a refresh, and no avatar work shared across that person's pages.

This is visible in two ways. Readers see old names and avatars on some pages after an author changes them, and the site owner has no way to refresh every page by that author. Separately, Mastodon's comparable **author identity** is derived from the mutable username (`acct`). Renaming an account changes the key used for own-action detection, deduplication, link attribution, the re-send hash, favourite and boost interaction ids, blocklist matching and the account's channel scope. A rename can therefore make an old reply look edited and be re-sent, make an old reaction page look deleted, create second interactions, or stop a blocklist entry from matching. Telegram's numeric user id is already stable, but it too lacks a shared author record and an operation that looks up an author's current profile.

The project is pre-release and the operator can discard its database. Preserving old rows, legacy identities, aliases or historical channel keys has no value here.

## Solution

`luigi` keeps one durable **author** record for each `(extensionId, author native id)` it observes as the author of a recorded non-own-post interaction. The record owns that author's latest profile, refresh state and author-level avatar work. Every interaction points to its author while keeping its own rendered profile snapshot; source pages continue to render from the interaction snapshot.

Any successful profile observation — a poll item, a source-page refetch or an **author refresh** — updates the author's latest profile and copies changed fields into every live interaction snapshot of that author. An unchanged profile writes nothing. Profile changes alter page bytes and ETag and never stage Webmention redelivery. Tombstoned interactions and authors with no live page are not changed and cause no network work.

The extension contract gains an optional `fetchAuthorProfile` operation. Mastodon account authors and Telegram user authors are the first implementations. Authors refresh automatically about every 24 hours with jitter, persisted due times, retry backoff and single-flight protection; the operator can also refresh one author immediately through the authenticated admin API or the CLI. A refresh that gets a new avatar downloads, validates and uploads one image per author, and copies the resulting public URL to every live page of that author.

From the first observation onward, Mastodon uses the stable author identity `mastodon:<instance host>:<account.id>` instead of its username-derived form. Telegram user identity stays `telegram:<id>`. That stable **author identity** is the key for own-action detection, deduplication, link attribution, the re-send hash, reaction item ids, blocklist matching and Mastodon channel scopes.

The build starts from fresh data. The schema is created from scratch, any older or unrecognised database is refused with instructions to delete the data directory, and accounts are connected again on the fresh database. There is no migration, lazy adoption, alias table, legacy channel key or Telegram historical backfill. Capability fallbacks that express missing silo data or disabled optional features remain.

## User Stories

### Fresh data and setup

1. As a self-hoster, I want a fresh data directory to start on the current schema without running a migration chain, so that pre-release development stays simple.
2. As a self-hoster, I want an older or unrecognised database to be refused with a message naming the data directory to delete, so that I know exactly how to recover.
3. As a self-hoster, I want the service to create a fresh database after I delete the old one and let me reconnect silo accounts, so that the new identity model starts clean.
4. As a self-hoster, I want no adoption, alias table, pinned legacy channel key, identity re-derivation or historical backfill, so that old pre-release shapes never complicate the code.
5. As a maintainer, I want the old single-user append-only migration chain, its old-row migration tests and the special multi-user schema check replaced by one fresh schema and one refusal rule, so that schema compatibility has one answer.
6. As a self-hoster, I want optional profile data to still fall back through display name, handle and author identity when a silo supplies no profile, so that incomplete silo data never leaves a blank author.
7. As a self-hoster, I want avatar storage to remain optional and an extension to omit optional operations such as avatar or author-profile lookup, so that capability differences stay valid.
8. As a receiver on the open web, I want Webmention discovery to keep accepting the historical `http://webmention.org/` relation, so that endpoints that advertise only that relation remain discoverable.

### Author records and native ids

9. As a site owner, I want one durable author record per author I have observed, shared by all interactions that person authored, so that a person has one latest profile and one refresh place.
10. As a site owner, I want every silo account of the same extension to share that author record, so that reconnecting or adding an account does not split one person into duplicate author records.
11. As a site owner, I want an author record created from the first recorded interaction by that author, so that no interaction ever waits for a later adoption step.
12. As a site owner, I want own posts and refused observations to create no author record, so that the store describes only recorded interactions.
13. As an extension author, I want to supply an optional opaque `authorNativeId` for each normalized interaction, unique within my extension, so that the core can file authors without knowing my silo's API.
14. As an extension author whose silo provides no stable author id, I want to omit the native id and keep per-interaction profiles, so that my extension remains valid.
15. As a site owner, I want Mastodon's author native id to include the instance host together with the numeric account id, so that identical numeric ids on different instances cannot collide.
16. As a site owner, I want the first implementation to cover Mastodon account authors and Telegram user authors, so that author records start with the two silos this service supports.
17. As a site owner, I want Telegram channel and group sender identities excluded from author records in this version, so that their different identity shape is not guessed at.
18. As a site owner, I want an author record to survive all of its source pages becoming tombstones, so that history stays intact.
19. As a site owner, I want an author with no live source page skipped by scheduled refresh, manual refresh and avatar work, so that dead pages cause no network traffic.
20. As an operator, I want the authors listing to show current profile values only, with no alias history, so that mutable handles are never treated as identity.

### Stable author identity

21. As a site owner, I want an author's canonical `authorIdentity` derived from the native id, so that a username or handle change cannot change it.
22. As a site owner, I want Mastodon authors to use `mastodon:<instance host>:<account.id>` and Telegram users to keep `telegram:<id>`, so that both are stable across handle changes.
23. As a site owner, I want that stable identity used for own-action detection, deduplication, link attribution, the re-send hash, reaction item ids, blocklist matching and Mastodon channel scopes from the first observation, so that a rename changes presentation only.
24. As a site owner, I want my own connected Mastodon account identity and its channel scope to use the same stable form, so that own-action detection and blocklists agree with author records.
25. As a site owner, I want no pre-change identity shape or channel key retained, so that there is one identity vocabulary on the fresh database.
26. As a site owner, I want a Mastodon username change to leave existing author identity, interaction identity, reaction ids and blocklist matching untouched, so that renaming causes no edit detection, duplicate interaction or blocklist bypass.

### Profile snapshots and fan-out

27. As a site owner, I want the author record to hold the latest display name, handle, profile URL, avatar URL, avatar version and refresh bookkeeping, so that shared author data has one home.
28. As a reader, I want each source page to continue rendering its interaction's own profile snapshot, so that a permanent source URL keeps a well-defined stored author card.
29. As a site owner, I want a successful poll observation of any interaction by an author to update that author's latest profile and every live interaction snapshot of that author, so that all live pages stay consistent.
30. As a site owner, I want a successful source-page refetch to do the same, so that the four observation paths cannot diverge.
31. As a site owner, I want a successful author refresh to do the same, so that a bulk refresh updates every live page of that author.
32. As a site owner, I want writes for one author to be serialized, so that two concurrent observations cannot leave live pages showing different profile versions.
33. As a site owner, I want an unchanged profile observation to write nothing and advance no version, so that repeated polling does not churn rows.
34. As a reader, I want a missing display name, handle or profile URL to clear that field on the snapshots and fall back through display name, handle and author identity, so that pages never show stale text.
35. As a reader, I want a missing avatar candidate to keep the last uploaded avatar URL, so that a silo response that simply omits a picture does not erase a good avatar.
36. As a site owner, I want only a new valid avatar candidate to advance the author avatar version and replace the URL on live snapshots, so that picture changes follow one controlled path.
37. As a self-hoster, I want avatar storage being unconfigured to cause no avatar network work and to keep existing avatar URLs, so that optional storage stays optional.
38. As a Webmention receiver, I want profile-only changes to update page bytes and ETag without staging any target for redelivery, so that new names or avatars never spam receivers.
39. As a site owner, I want tombstoned interactions to keep their last snapshot and never be updated by profile fan-out, so that gone pages stay gone.
40. As a site owner, I want observing one interaction to update the author's other live pages without refetching each interaction's item, so that one silo response improves every page of that author.

### Author-level avatar work

41. As a site owner, I want one durable avatar job to belong to one author, so that a person with many interactions still has one avatar lifecycle.
42. As a site owner, I want an author refresh to download, validate and upload at most one image per author, so that one profile change costs one picture fetch and one object upload.
43. As a site owner, I want the content-addressed public URL and new author avatar version copied into every live interaction snapshot of that author, so that all live pages show the new avatar.
44. As a site owner, I want a completion for a superseded author avatar version to be discarded, so that an older upload cannot overwrite a newer observation.
45. As a site owner, I want newer observations to replace or cancel pending author avatar work as they do today for interactions, so that stale bytes are never published later.
46. As a site owner, I want an author with no live page to run no avatar work, so that tombstoned-only authors stop consuming network and storage work.
47. As a maintainer, I want the fresh schema to store avatar work against an author and carry no per-interaction avatar job, so that there is one owner for avatar retries.

### Author profile lookup on the extension contract

48. As an extension author, I want an optional `fetchAuthorProfile` operation that takes the authenticated identity, an author native id and the current credential, so that the core can ask for a person's current profile without knowing the silo API.
49. As an extension author, I want that operation to return either an ok result with the existing `AuthorProfile` shape or a permanent unavailable result, so that permanent absence and retryable failure are distinct.
50. As an extension author, I want a thrown error from the lookup to mean a retryable failure, so that network and rate-limit problems follow the normal retry path.
51. As a self-hoster, I want `avatarsEnabled` to continue gating every avatar network request, so that a deployment without avatar storage performs text-only lookups.
52. As a site owner, I want the Mastodon lookup to fetch the account by its numeric id using the extension's injected fetch and error rules, so that the guarded transport, proxy and rate-limit classification still apply.
53. As a site owner, I want the Telegram lookup to fetch a user by numeric id through the Bot API using the extension's injected fetch, so that both first-cut silos implement the same seam.
54. As an extension author, I want extensions without `fetchAuthorProfile` to remain valid with per-interaction profiles, so that adding the operation is optional.

### Refresh outcomes and retry policy

55. As a site owner, I want a successful lookup to update the author's latest profile and fan out changed fields, with missing text fields cleared and a missing avatar candidate leaving the last uploaded URL, so that one set of write rules applies to every observation path.
56. As a site owner, I want a permanent unavailable answer to mark the author unavailable while keeping every stored snapshot, so that a deleted or disabled account does not blank existing pages.
57. As a site owner, I want an unavailable author excluded from automatic refresh, so that the service stops asking about an account the silo says is gone.
58. As an operator, I want a manual refresh to remain possible for an unavailable author, so that I can retry after the account returns.
59. As a site owner, I want a successful manual refresh or a successful ordinary observation to clear the unavailable mark and resume the schedule, so that recovery needs no restart.
60. As a site owner, I want a temporary failure to back off from one minute, doubling to a 24-hour cap with no attempt limit, and a success to reset the backoff, so that transient outages heal without hammering a silo.

### Scheduling and concurrency

61. As a site owner, I want a new author's first automatic refresh due about 24 hours after first observation, so that a fresh profile is not fetched immediately after it was just observed.
62. As a site owner, I want each successful author refresh to set the next due time to now plus about 24 hours with ±10% jitter, persisted on the author record, so that refreshes survive restart and spread out.
63. As a site owner, I want only authors with at least one live source page and at least one usable silo account of their extension to be eligible, so that dead pages and broken connections trigger no requests.
64. As a site owner, I want all silo accounts of the extension to be candidates for its shared authors, preferring the earliest usable one and skipping unusable ones, so that an author pauses only when the extension has no usable account.
65. As a site owner, I want at most one refresh request in flight per extension account, so that a slow silo call cannot stack up requests.
66. As a site owner, I want due authors processed in bounded work that honours the extension's `retryAfterMs` hint, so that provider limits are respected.
67. As a site owner, I want at most one refresh in flight per author, so that scheduled and manual attempts cannot race over the same snapshots.
68. As an operator, I want a manual refresh that meets a scheduled refresh in flight to wait for and report that same result, so that I do not trigger a duplicate request.
69. As an operator, I want a manual refresh requested after the in-flight refresh completes to start a new refresh, so that my later request is honoured.
70. As an operator, I want manual refresh to bypass the due time and unavailable mark while still obeying the live-page rule, the single-flight rule and account usability, so that an explicit request is useful without breaking invariants.
71. As an operator, I want the synchronous part of a refresh to write profile text and enqueue or update author avatar work and then return, so that the CLI is not held up by a slow object storage upload.
72. As a site owner, I want avatar download or upload completion to update the author avatar URL and live snapshots without redelivery, so that background completion follows the same presentation rules.

### Admin API and CLI

73. As an operator, I want an authenticated `GET /api/authors` endpoint that lists author records with an optional extension filter, native id, stable identity, current profile summary, refresh state and next due time, so that I can see who is recorded and when each will refresh.
74. As an operator, I want an authenticated `POST /api/authors/refresh` endpoint taking an extension id and an author reference, so that I can trigger a refresh of one author through the running service.
75. As an operator, I want that reference to accept the author native id, the canonical author identity or the handle stored on the current author record, so that I can name an author the way I know them.
76. As an operator, I want an unknown author reference to fail clearly and an ambiguous handle to return the matching candidates, so that a refresh never targets the wrong person silently.
77. As an operator, I want the refresh response to summarise how many pages were updated, the avatar job outcome and any failure reason, so that I can tell what happened.
78. As a self-hoster, I want both endpoints to use the existing local admin API and its authentication, so that no new access path is introduced.
79. As an operator, I want a `luigi authors list [--extension <id>]` command, so that I can inspect recorded authors from the CLI.
80. As an operator, I want a `luigi authors refresh <extension> <author>` command that is a client of the running serve process, prints the result and exits non-zero on failure, so that it follows every other management command.
81. As a self-hoster, I want no new web admin view, so that this feature does not expand the browser UI.
82. As an operator, I want the authors list and CLI lookup to use only the current stored handle and stable ids, so that no historical alias data is kept.

## Implementation Decisions

### Vocabulary

Use the glossary terms throughout: **author**, **author native id**, **author identity**, **author profile**, **author refresh**, **interaction**, **source page**, **avatar job**, **avatar descriptor**, **channel scope**, **account blocklist**. An author is a durable record; an author identity is the stable comparable key derived from the native id; an author refresh updates presentation only.

### Schema and fresh start

- Reset the pre-release SQLite schema to one fresh schema for this build. Remove the append-only single-user migration chain, its old-row migration tests and the special legacy multi-user schema check. Startup accepts an empty database or one already at the current schema version. Any other database is refused with an error naming the data directory to delete; after deletion the service creates a fresh database and the operator reconnects silo accounts.
- There is no migration, adoption, alias table, backfill, legacy identity remapping or pinned legacy channel key. Old interactions, author identities, reaction item ids, re-send hashes, avatars, avatar jobs, blocklist entries and channel scopes are discarded with the old data directory.
- The fresh schema adds authors with a unique key of `(extensionId, authorNativeId)`. An author stores the latest display name, handle, profile URL, avatar URL, avatar version and refresh bookkeeping (at least last attempt, last success, next due time, failure state and unavailable state). Interactions reference their author and keep their rendered snapshot fields. Avatar jobs belong to an author instead of an interaction.
- Repository contracts and both repository implementations (SQLite and in-memory) gain the author operations needed by observation, fan-out, refresh scheduling, listing and manual refresh. Existing interactions remain readable through their own snapshot fields.

### Identity and author records

- A normalized interaction carries an optional extension-supplied `authorNativeId`, opaque to the core and unique within the extension. The core derives nothing from its text.
- Mastodon's native id is `<instance host>:<account.id>`; its canonical author identity is `mastodon:<instance host>:<account.id>`. Telegram user authors use the numeric user id as native id and keep `telegram:<id>` as author identity.
- `SiloIdentity.accountId` for a connected Mastodon account uses the same stable `mastodon:<instance host>:<account.id>` form. Mastodon channel scopes use that stable identity. No pre-change identity or channel key is retained.
- Canonical author identity is used from the first observation for own-action detection, deduplication, link attribution, the re-send hash, reaction item ids, blocklist matching and channel scopes. Mastodon favourite/boost interaction ids and their fetches use it; a rename does not change them.
- A recorded non-own-post interaction whose extension supplies both a native id and the author capability creates or attaches to its author on the same observation. Own posts and refused observations create no author record.
- First implementations: Mastodon account authors and Telegram user authors only. Telegram channel and group sender identities are excluded.
- An author record survives tombstoning of all its source pages. Authors with no live source page are ineligible for scheduled refresh, manual refresh and avatar work, although the record remains visible in listings.

### Profile observation, fan-out and rendering

- The author record owns the latest profile; each interaction keeps its own rendered snapshot and points to its author. Rendering reads only the interaction snapshot.
- The successful observation paths are poll recording, source-page refetch and author refresh. Each updates the author's latest profile and copies changed fields into every live interaction snapshot of that author. Writes for one author are serialized. When display name, handle, profile URL, avatar URL and version produce no change, nothing is written and no version advances.
- Display name, handle and profile URL follow the existing absent-clears rule: an absent or empty value in a successful observation clears that snapshot field and the rendered page falls back through display name, handle and author identity.
- A missing avatar candidate never clears an existing uploaded avatar URL. A new valid candidate advances the author avatar version and replaces the URL. With avatar storage unconfigured, no avatar work is performed and existing URLs stay.
- Profile-only changes update the stored snapshots and rendered bytes/ETag and never stage a target for Webmention redelivery. Tombstoned interactions are not updated by fan-out.

### Author-level avatar work

- One durable avatar job belongs to one author and keeps the existing download → validate → upload lifecycle, attempt counting, backoff, descriptor and validated-bytes rules. A refresh downloads, validates and uploads at most one image per author.
- A successful upload yields one content-addressed public URL and one author avatar version; the URL is copied into every live interaction snapshot of that author. A completion for a superseded author avatar version is discarded.
- Newer observations replace or cancel pending author avatar work as they do for interactions today. An author with no live source page runs no avatar work.
- The fresh schema stores avatar work against an author. There are no per-interaction avatar jobs to preserve.

### Extension contract

- Add an optional extension operation `fetchAuthorProfile(ctx, identity, authorNativeId, credential)`. It returns either an ok result carrying the existing `AuthorProfile` shape or a permanent `unavailable` result. A thrown error is a retryable failure.
- `AuthorProfile`'s text and avatar candidate shapes stay unchanged; `avatarsEnabled` gates every avatar network request.
- First implementations: Mastodon fetches the account by numeric id through its injected fetch and existing error classification; Telegram fetches a user by numeric id through the Bot API using its injected fetch. Both remain inside the extension's existing guarded-fetch, proxy and classification rules.
- Extensions that supply neither `authorNativeId` nor `fetchAuthorProfile` remain valid with per-interaction profiles.

### Refresh outcomes and retry policy

- An ok result updates the latest profile and fans out changed fields. Missing text clears; a missing avatar candidate keeps the last uploaded URL.
- A permanent unavailable result marks the author unavailable, keeps every stored snapshot and stops automatic refresh. Manual refresh may still try and clears the mark on success. A later successful ordinary observation also clears the mark and resumes the schedule.
- A temporary failure increments the author's backoff: one minute, doubling, capped at 24 hours, no attempt cap. Success resets it.
- A new author's first automatic refresh is due about 24 hours after first observation. After each successful author refresh the next due time is now plus 24 hours with ±10% jitter. The due time is persisted on the author record.

### Eligibility, account choice and single-flight

- Only authors with at least one live source page and at least one usable silo account of their extension are eligible. An account is usable while enabled and its credential decrypts.
- All silo accounts of the extension are candidates for the shared author. Prefer the earliest usable account and skip unusable ones; pause the author only when the extension has no usable account.
- At most one scheduled refresh request is in flight per extension account. Due authors are processed in bounded work. The extension's `retryAfterMs` hint is honoured.
- At most one refresh per author is in flight. A manual request meeting an in-flight scheduled refresh waits for and reports the same result. A later manual request after completion starts a new refresh.
- Manual refresh bypasses the due time and unavailable mark. It still obeys eligibility (live page), per-author single-flight and account usability.
- The synchronous part of a refresh writes the profile text and enqueues or updates author avatar work, then returns. Avatar download or upload completion is background work and updates the author avatar URL and live snapshots without redelivery.
- Automatic refresh uses the reusable scheduled loop specified separately for wake timing. The loop has no repository and reads no due state; the author refresh service owns the due times, eligibility, backoff, fan-out and writes.

### Admin API and CLI

- Add authenticated endpoints under the existing local admin API root:
  - `GET /api/authors` lists author records, optionally filtered by extension. Each entry exposes native id, stable author identity, current profile summary, refresh state and next due time. There is no alias history.
  - `POST /api/authors/refresh` accepts an extension id and an author reference (author native id, canonical author identity, or the handle stored on the current author record) and runs one refresh through the service.
- Unknown author references fail clearly. An ambiguous handle returns the matching candidates. The response summarises updated pages, avatar job outcome and any failure reason. Existing admin authentication applies; no new web admin view is added.
- Add CLI commands `luigi authors list [--extension <id>] [--config <path>]` and `luigi authors refresh <extension> <author> [--config <path>]`. They use the existing admin API client, print the result, exit non-zero on failure and remain clients of the running serve process. No CLI command writes the database directly.

## Testing Decisions

Good tests assert externally visible behaviour at existing high seams: stored source-page HTML/ETag, author and interaction state through the repository contract, outbound delivery transport requests, extension calls against local fake silo APIs, HTTP admin responses and CLI output/exit status. They do not reach into private helpers or assert SQL text. Fresh-schema tests may use real SQLite files because the database is the externally observable store.

Approved seams:

1. **Extension contract and local fake silo APIs.** Extend the existing Mastodon and Telegram extension tests (which drive the real extension against local fake APIs and the real pipeline) to cover:
   - normalized items carry the stable native id and canonical identity; a username change does not change Mastodon identity, reaction item ids, own-action recognition or blocklist matching, and does not create a second interaction or stage a redelivery;
   - `fetchAuthorProfile` uses the numeric id for Mastodon accounts and Telegram users, honours injected fetch/error classification, treats a temporary error as retryable and a permanent absence as unavailable;
   - `avatarsEnabled` false performs no avatar network lookup; missing optional operations remain valid.
2. **Core pipeline and repository seam.** Use the existing walkthrough/fake-extension harness with both repositories, including SQLite close/reopen durability and the shipped SQLite repository:
   - author record creation and keying: interactions share one author; all silo accounts of one extension share it; own posts and refused observations create none; missing native id leaves per-interaction behaviour;
   - profile fan-out: poll, source-page refetch and author refresh update all live snapshots of that author, leave other authors and tombstones alone, serialize writes, write nothing on an unchanged profile, clear missing text, keep the last avatar URL when a candidate is missing, and produce new page bytes/ETag without staging targets;
   - avatar work: one job per author; one download/upload per refresh; URL/version copied to live snapshots; superseded completions discarded; pending work cancelled or replaced by newer observations; no live page means no avatar work;
   - refresh outcomes: ok, permanent unavailable, manual retry after unavailable, clearing on success, transient backoff boundaries/limits, 24h ±10% jitter with persisted due times, eligibility, account choice, per-account and per-author single-flight, `retryAfterMs`, manual joining an in-flight refresh and the synchronous return boundary;
   - fresh schema: empty and current databases open; an older or unrecognised database is refused with the data-directory instruction; deleting and reopening creates fresh state; no old data is adopted.
3. **Service, admin API and CLI seam.** Use the existing service startup wiring with a temporary data directory, injected registry/fake extension, loopback listener and controllable clock/wait, plus the CLI against the running service:
   - authenticated `GET /api/authors` lists/filters authors and exposes only current profile values; unauthenticated requests are rejected as with other admin endpoints;
   - `POST /api/authors/refresh` resolves native id, canonical identity and stored handle; unknown or ambiguous references behave as specified; the summary reports updated pages, avatar outcome and failure;
   - `luigi authors list` and `luigi authors refresh` round-trip, print deterministic readable output, exit non-zero on failures and report an unreachable service as existing commands do;
   - manual refresh writes text and enqueues avatar work before the CLI returns; a later background completion updates the live pages without redelivery;
   - a scheduled refresh due after a restart runs on the fake clock, and an unavailable/disabled-account author is skipped as specified;
   - existing admin HTML pages and routes keep their current behaviour; no new web view exists.

Prior art: existing author-profile and avatar tests (pipeline, avatar pipeline, avatar service and durability), Mastodon/Telegram extension tests with local fake APIs, pipeline tests for profile-only changes, per-channel blocklist API/CLI tests, account service tests with startService and SQLite restart, and the CLI client tests.

## Out of Scope

- Migrating, adopting or rewriting any pre-release data; legacy aliases; historical handle lookup; pinned legacy channel keys; Telegram historical backfill.
- Refreshable authors from Telegram channels or groups, or from extensions that do not implement `fetchAuthorProfile`.
- Any new web admin page or editing authors/aliases from the browser.
- Removing an author record, cleaning up tombstoned authors, retention or user-facing author deletion.
- Clearing an already uploaded avatar when a later profile lacks an avatar candidate (absence keeps the last URL).
- Changing avatar validation limits, formats, content-addressed storage or proxy routing.
- Re-sending or otherwise notifying receivers when a profile changes.
- Changing target computation, Webmention delivery policy, visibility rules, blocklist policy or syndication discovery.
- BullMQ, external queues, or scheduler-owned persistence.
- A production schema migration mechanism. This pre-release build deliberately creates a fresh schema and refuses other databases; versioned forward migrations are required again before stable or production use.

## Further Notes

- The design keeps per-interaction profile snapshots as the rendering source while adding an author record as the home of the latest shared profile, stable identity and refresh state. That lets one observation improve every live page of an author without redelivery.
- The fresh-start rule is deliberate: this is pre-release software and the operator can discard the data directory. Accepting data loss now removes identity migration, alias and backfill complexity from the design.
- The fresh-start rule is a pre-release choice. Before stable or production use, schema migrations must return from that release's baseline schema; pre-release databases do not become part of the migration history.
- The optional lookup is an extension capability, not a version gate. Capability fallbacks such as missing profile text, disabled avatar storage and omitted optional operations stay because silos and deployments differ.
- Automatic author refresh uses the reusable scheduled loop from the separate scheduled-loop specification for wake timing. The loop owns no author data; the author refresh service persists and reads all due times and outcomes itself.
