# 06: Telegram user author profile lookup by numeric id

**What to build:** Implement the optional `fetchAuthorProfile` operation for Telegram user authors by numeric id through the Bot API and the extension's injected fetch. It returns the existing `AuthorProfile` text fields plus an avatar candidate when avatar storage is enabled, returns the permanent unavailable result for an account the silo reports gone, and throws only for retryable failures. Permanent absence and temporary failure must stay distinct. `avatarsEnabled` false must perform no photo or other avatar network work. Telegram channel and group sender identities stay outside this operation. The existing manual refresh admin API and `luigi authors refresh` command must work for Telegram user authors without core changes, with tests against the local fake Bot API and the real pipeline.

**Blocked by:** 05 — Manual Mastodon author refresh through admin API and CLI

**Status:** done

- [x] Telegram user authors refresh by numeric id through the injected Bot API, mapping display name, handle, profile URL and (when enabled) avatar candidates into the existing `AuthorProfile` shape.
- [x] A permanent missing/blocked user yields unavailable while snapshots remain; temporary Bot API errors remain retryable and sanitized with no credentials in errors or descriptors.
- [x] With avatar storage disabled there are no avatar lookups; channel and group sender identities remain unsupported.
- [x] Existing manual refresh through admin API and CLI updates a Telegram user author's live pages and avatar according to ticket 05's outcomes.
- [x] Extension tests use the local fake Bot API and integrated service/API/CLI tests pass; typecheck and full suite pass.

## Comments

Implemented on ticket commit `b046e1d49d34f17bf4b31e6540a354036db8fc6e` and merged
into `feat/author-records-and-refresh` in merge commit
`da8d8d38535e4747affffec7418270a25194ee5c` (no conflicts).

Telegram now implements the optional `fetchAuthorProfile` for Telegram user
authors by numeric id through the injected Bot API fetch, mapping private chat
display name, handle and profile URL (and avatar candidates only when
`avatarsEnabled`) into the existing `AuthorProfile` shape. Permanent
missing/blocked/deactivated users return unavailable; temporary Bot API failures
stay retryable and sanitized with no credentials in errors or descriptors.
Invalid, channel and group identities are unsupported without network requests.
Integrated service/API/CLI tests against the local fake Bot API and real pipeline
cover text refresh, avatar refresh, unavailable retention and later recovery, and
the background upload boundary.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
687/687 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 707/707 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
