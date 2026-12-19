# 01: Store and render author profile snapshots

**What to build:** Give every interaction an optional author profile snapshot alongside its internal author identity. Extend normalization with display name, handle and profile URL; persist them as nullable fields through an append-only migration and both repositories; render them in the source page's `p-author h-card` as `p-name`, `p-nickname` and linked `u-url`, with display name falling back through handle to identity and the title/tombstone wording following the same name. Profile fields are excluded from the re-send hash: profile-only changes update the snapshot/page but never stage targets, and old records fall back to identity with no backfill. Mastodon status and reaction actors supply their text profile from the fake-API extension seam. Avatar/photo work remains in later tickets.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] The extension contract accepts optional display name, handle and profile URL, and existing extensions omitting them remain valid.
- [x] Interaction persistence carries nullable profile fields in SQLite and memory with automatic migration and round-trip equality; old rows read as absent.
- [x] Source page h-card and title/tombstone render the documented fallback order, escape all values, omit missing/empty fields, expose valid microformats and still verify exact target links.
- [x] A profile-only change updates the stored snapshot and page bytes/ETag without changing `contentHash` or staging any Webmention redelivery; per-interaction snapshots stay independent.
- [x] Mastodon replies, favourites and boosts map the interacting account's display name, handle and profile URL with the documented fallback; CSS/HTML text remains plain escaped text.
- [x] Pipeline, source-page, repository, durability and Mastodon tests cover persistence across restart, old-record fallback and unchanged existing behavior.

## Comments

Implemented in `950cdb9` and merged into `feat/source-page-author-profiles` as
`7da987b`. The extension seam gains optional `AuthorProfile` text fields;
migration 7 adds the nullable interaction columns; both repositories round-trip
them; the pipeline excludes profile fields from the re-send hash and updates
profile-only changes without staging targets; the renderer exposes `p-name`,
`p-nickname` and linked `u-url`, uses the same visible name in the title and
tombstone, and keeps the no-profile output intact. Mastodon replies, favourites
and boosts map account profiles. `npm run typecheck` and `npm test` pass
(415 tests).
