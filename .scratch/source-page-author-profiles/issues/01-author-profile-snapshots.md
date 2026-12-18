# 01: Store and render author profile snapshots

**What to build:** Give every interaction an optional author profile snapshot alongside its internal author identity. Extend normalization with display name, handle and profile URL; persist them as nullable fields through an append-only migration and both repositories; render them in the source page's `p-author h-card` as `p-name`, `p-nickname` and linked `u-url`, with display name falling back through handle to identity and the title/tombstone wording following the same name. Profile fields are excluded from the re-send hash: profile-only changes update the snapshot/page but never stage targets, and old records fall back to identity with no backfill. Mastodon status and reaction actors supply their text profile from the fake-API extension seam. Avatar/photo work remains in later tickets.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] The extension contract accepts optional display name, handle and profile URL, and existing extensions omitting them remain valid.
- [ ] Interaction persistence carries nullable profile fields in SQLite and memory with automatic migration and round-trip equality; old rows read as absent.
- [ ] Source page h-card and title/tombstone render the documented fallback order, escape all values, omit missing/empty fields, expose valid microformats and still verify exact target links.
- [ ] A profile-only change updates the stored snapshot and page bytes/ETag without changing `contentHash` or staging any Webmention redelivery; per-interaction snapshots stay independent.
- [ ] Mastodon replies, favourites and boosts map the interacting account's display name, handle and profile URL with the documented fallback; CSS/HTML text remains plain escaped text.
- [ ] Pipeline, source-page, repository, durability and Mastodon tests cover persistence across restart, old-record fallback and unchanged existing behavior.

