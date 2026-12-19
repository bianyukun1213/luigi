# 02: Author records, native ids and the authors list

**What to build:** Introduce the durable author record on the fresh pre-release schema: one record per `(extensionId, author native id)`, shared by every silo account of that extension, with the latest display name, handle and profile URL. Normalized interactions from the Mastodon extension and Telegram user authors carry an opaque extension-supplied `authorNativeId`; Mastodon uses `<instance host>:<account.id>` and Telegram uses the numeric user id. Recording a non-own-post interaction with a native id creates or attaches its author on that same observation; own posts and refused observations create none; extensions without a native id keep their current per-interaction behaviour. The author survives tombstoning of all pages. This ticket updates the observed interaction snapshot and the author's latest text profile as today, and introduces no cross-page fan-out yet (ticket 03). Add an authenticated `GET /api/authors` admin endpoint with optional extension filtering that lists author native id, stable author identity and current profile summary, plus a `luigi authors list [--extension <id>]` CLI client command with deterministic readable output. No historical aliases are stored or shown, and no web admin view is added.

**Blocked by:** 01 — Stable Mastodon author identity

**Status:** done

- [x] The fresh schema replaces the pre-release schema with authors and interaction-to-author links; a previous schema version is refused with the existing delete-the-data-directory message; no migration chain is reintroduced.
- [x] Repository operations for authors work in both SQLite and the in-memory repository, validate uniqueness by extension plus native id and survive reopen.
- [x] Mastodon and Telegram user observations supply the native id; recorded non-own-post interactions create or attach one shared author across interactions and accounts of the extension; own posts, refused observations and extensions without native ids create no author record.
- [x] An author record remains after all its source pages are tombstones; an author with no live page is retained and listed.
- [x] `GET /api/authors` requires the existing admin authentication, filters by extension and returns only current fields; `luigi authors list` is a client of the running service and prints deterministic output; no new web view exists.
- [x] Existing per-interaction snapshot rendering and delivery behaviour remain intact; pipeline, repository, admin API, CLI and extension tests cover this ticket; typecheck and the full suite pass.

## Comments

Implemented on ticket commit `996a2a501c4b1916191286e5ed13375863fef6c8` and merged
into `feat/author-records-and-refresh` in merge commit
`c6e75828defe6bc50300e999195e7b151d3f2475` (no conflicts).

The pre-release schema was replaced with one fresh schema containing `authors`
(unique by extension id plus native id) and interaction-to-author links; older or
unrecognised databases are refused with the delete-the-data-directory message.
Both SQLite and in-memory repositories implement the author operations with
durability and uniqueness checks. Mastodon and Telegram user observations supply
native ids; recorded non-own interactions create or attach one shared author while
own posts, refused observations and authorless extensions create none; authors
survive tombstoning. Added authenticated `GET /api/authors` with extension filter,
current profile values, avatar fields and refresh state, plus the `luigi authors
list [--extension <id>]` client command. No new web view was added.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
640/640 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 707/707 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
