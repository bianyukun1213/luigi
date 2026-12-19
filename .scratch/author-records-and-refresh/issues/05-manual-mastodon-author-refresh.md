# 05: Manual Mastodon author refresh through admin API and CLI

**What to build:** Add the optional `fetchAuthorProfile` operation to the extension contract, returning either an ok `AuthorProfile` or a permanent unavailable result; thrown errors are retryable. Implement it for Mastodon accounts by numeric id through the injected fetch and existing error classification. In the core, add author refresh: a successful lookup writes latest profile text, fans changed fields to all live snapshots and updates or enqueues author-level avatar work, returning after the synchronous part; avatar download/upload completes in the background and updates the URL and snapshots without redelivery. A permanent unavailable result marks the author unavailable while keeping all snapshots; manual refresh may retry and clear the mark on success. A temporary failure records backoff from one minute doubling to a 24-hour cap with no attempt limit and resets on success. Manual refresh bypasses due time and unavailable status but still requires a live source page, a usable extension account and per-author single-flight; concurrent manual calls share one refill. Add authenticated `POST /api/authors/refresh` taking an extension id and an author reference (author native id, canonical author identity or the current stored handle), with clear unknown and ambiguous-reference errors and a summary of updated pages, avatar outcome and failure. Extend the authors list with refresh state and next due time. Add `luigi authors refresh <extension> <author>` as a client of the running service, printing the result and exiting non-zero on failure. No automatic scheduler yet.

**Blocked by:** 03 — Share latest name, handle and profile URL across live pages; 04 — Author-level avatar jobs, uploads and fan-out

**Status:** done

- [x] `fetchAuthorProfile` is optional on the extension contract; Mastodon resolves an account by numeric id with the injected fetch, separates ok, permanent unavailable and thrown retryable failures, and obeys `avatarsEnabled`.
- [x] A successful manual refresh updates the author and all live snapshots' text, handles text absence, and enqueues or updates author-level avatar work before returning; later avatar completion updates live pages without redelivery.
- [x] Permanent unavailable keeps snapshots and marks the author; manual retry after success clears it. Transient failure records the specified backoff with no attempt cap; success resets it.
- [x] Manual refresh rejects an author with no live page and respects account usability and per-author single-flight; concurrent manual requests share the in-flight result, and a later request after completion runs again.
- [x] `POST /api/authors/refresh` resolves native id, canonical identity and current stored handle, reports updated pages/avatar outcome/failure, returns clear errors for unknown or ambiguous references and uses existing admin authentication.
- [x] `GET /api/authors` exposes refresh state and next due time; `luigi authors refresh` round-trips through the running service, prints results and exits non-zero on failure; tests cover service, API and CLI; typecheck and the full suite pass.

## Comments

Implemented on ticket commit `0020d408c4b6fb696e62e2122489ea605d24c60c` and merged
into `feat/author-records-and-refresh` in merge commit
`dce78e56392b657eaf5447c1aea23dd260b98ec8` (no conflicts).

Added optional `fetchAuthorProfile` to the extension contract and the Mastodon
implementation by numeric id through the injected fetch and existing error
classification. Added `AuthorRefreshService`: success writes profile text
through `applyAuthorProfile`, enqueues or updates author-level avatar work and
returns synchronously while background completion updates live pages without
redelivery; permanent unavailable marks the author while keeping snapshots;
temporary failures back off from one minute doubling to a 24-hour cap and reset on
success; manual refresh bypasses due time and unavailable state while enforcing
live-page, usable-account and per-author single-flight rules. Persisted refresh
bookkeeping on the author record. Added authenticated `POST /api/authors/refresh`
with native id, canonical identity and current stored handle resolution, clear
unknown/ambiguous errors and a refresh summary; extended `GET /api/authors` with
refresh state and next due time; added `luigi authors refresh <extension>
<author>` client command with non-zero failure exits.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
682/682 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 707/707 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
