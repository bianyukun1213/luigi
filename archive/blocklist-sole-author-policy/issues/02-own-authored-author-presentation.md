# 02: Own-authored interactions get ordinary author presentation

**What to build:** Once own-authored interactions are admitted, remove the remaining extension-side shortcuts that treat the connected identity as unable to propagate. A connected Mastodon author receives avatar resolution during polling and single-item source-page refresh like any other author, and a bot-authored Telegram comment resolves the bot's avatar like any other commenter. Admitted self-interactions use the ordinary author record, avatar durability and author-refresh paths. Avatar lookups still happen only when avatar storage is configured; delivery never waits on them; extensions still do not read the blocklist.

**Blocked by:** 01 — Connected-author interactions go through the account blocklist.

**Status:** done

- [x] With avatar storage configured, polling resolves the connected Mastodon author's avatar for an admitted public self-reply, self-favourite and self-boost through the ordinary candidate path, and the rendered source page shows the stored avatar.
- [x] Single-item Mastodon source-page refresh resolves the connected author's avatar through the ordinary path for both status-authored and reaction items, so an admitted self-interaction is not left without an avatar by an identity shortcut.
- [x] With avatar storage configured, a bot-authored Telegram direct comment resolves the bot's avatar through the ordinary read-only avatar lookup and its source page renders the stored avatar. The connected-author skip is removed from the Telegram avatar resolver.
- [x] With avatar storage unconfigured, no avatar lookup or download is made for self-authored items, matching every other author.
- [x] A transient avatar lookup or download failure leaves the self-authored interaction recorded and delivered, and retry proceeds through the existing durable avatar job and backoff. A missing or permanently unusable avatar leaves only the avatar absent.
- [x] An admitted self-interaction's author is an ordinary author for refresh eligibility: an own author with a live source page and a lookup-capable extension is refreshed without a connected-identity exclusion. The authors and author-refresh behaviour for other authors is unchanged.
- [x] Blocklisted authors still resolve avatars in the fetch phase under the same extension rules as any other potentially propagatable author, because the extension does not read the blocklist. Blocklist refusal in the core still prevents any interaction, source page, target, author record, avatar job or delivery.
- [x] The Mastodon and Telegram own-identity avatar shortcuts and their stale comments are gone, while Mastodon's `own-post` classification stays. Tests cover admitted self-author avatar resolution, unconfigured storage, single-item refresh, transient failure and Telegram bot avatars. Type checking and the full suite pass.

## Comments

Implemented on ticket commit `3960e20f46b78194ef98f40fb6a73af1284aec88`
and merged into `feat/blocklist-sole-author-policy` in merge commit
`58cb491acafcb37459c96515d64dc4f250ed5fac`.

Connected-author avatar shortcuts were removed from Mastodon polling, both
single-item refresh paths and the Telegram avatar resolver. Admitted
self-authored interactions now resolve avatars, use durable failure retry and
keep author-refresh eligibility like any other author. Mastodon own posts stay
outside avatar work through the avatar-candidate predicate, which review later
renamed from `mastodonCanPropagate` to `isAvatarCandidate`.

Standards review fixes for this feature were merged separately in
`257f0bda77d0d3f53e57f0222d645096de3efe3e`.
