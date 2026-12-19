# 01: Connected-author interactions go through the account blocklist

**What to build:** Remove the core's implicit `the user's own action` refusal so the account blocklist is the only author-level admission rule. Public interactions authored by the connected silo account then follow the same path as any other author: on Mastodon a public direct self-reply, self-favourite and self-boost on the user's own post become normal interactions with author records, source pages, targets and delivery when the author identity is absent from the account-scoped blocklist; on Telegram a direct comment with non-empty text or caption written by the bot becomes an interaction and source page unless the bot's author identity is listed in that channel's scope. Adding the identity to the relevant scope suppresses new observations through the existing blocklist reason and channel scope; removing it applies to later new observations. Own-post classification, Mastodon public-visibility refusal, Telegram direct-comment and content rules, existing stored interactions, and the existing blocklist storage, matching, API and CLI stay unchanged.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] The core's propagation refusal keeps only the silo visibility rule. The own-action identity comparison, its reason and its stale core comments are gone. An otherwise eligible interaction authored by the connected identity reaches the ordinary blocklist check, and a blocklisted own observation uses the existing blocklist reason and carries its channel scope.
- [x] Without a blocklist entry, a public Mastodon direct self-reply becomes an `in-reply-to` interaction, a public self-favourite becomes `like-of`, and a public self-boost becomes `repost-of`. Each gets a durable interaction, an author record with the stable native id, a minted permanent source page, the ordinary targets and delivery. A quiet repeat poll creates no duplicates and sends nothing further.
- [x] With the connected author's stable identity listed in the Mastodon account-scoped channel scope, those new self-observations create no interaction, source page, target, author record, avatar job or delivery. They count as suppressed, and their examined entry and refusal log use the ordinary blocklist reason with the channel scope. The entry still matches after the account renames. Non-public self-interactions keep the `not public on the silo` reason and precedence; nested self-replies stay classified as nothing with no examined entry.
- [x] A top-level Mastodon post authored by the connected account stays an `own-post`, creates no source page, and continues to be polled for interactions whether or not the connected author is blocklisted.
- [x] Without a matching entry, a Telegram direct comment with usable text or caption written by the bot becomes an `in-reply-to` interaction with an author record, source page, targets and delivery. Nested, deeper, thread-only and contentless bot comments stay classified as nothing and create no record or examined entry. Channel posts stay `own-post` with no source page in every configuration.
- [x] Adding the bot's numeric author identity under one Telegram channel scope suppresses new bot-authored direct comments in that channel and leaves another channel unaffected. The user's personal numeric identity stays independent: personal comments remain admitted until that identity is listed, and listing it suppresses only that author. A stored entry continues to apply after reopening the service.
- [x] Generic core behaviour holds for any author identity: without an entry a public interaction authored by the connected identity is recorded; with an entry in its resolved channel scope it is refused through the blocklist path. A recorded interaction stays live and keeps updating or delivering after its author is later blocklisted, and removing the entry lets a later new observation propagate. Non-public refusal keeps precedence and its original reason.
- [x] No user-authored or bot-authored refusal uses the removed `the user's own action` reason in the examined window or logs. No schema, repository, admin API, CLI, route, scheduler or task change is made, and no blocklist entry is seeded on upgrade.
- [x] Core, Mastodon, Telegram, author and blocklist-precedence tests are updated for the new default, and new tests cover admitting and blocklisting the connected author in both silos. Type checking and the full suite pass. Admin copy and operator documentation are left to ticket 03.

## Comments

Implemented on ticket commit `9ab92f291a3e37345a7bb393b1a260b60e10c41a`
and merged into `feat/blocklist-sole-author-policy` in merge commit
`e2e00d62e00662097ec127553022b9c57fcc3749`.

The core now refuses only non-public Mastodon interactions; every otherwise
eligible interaction, including one authored by the connected silo account,
passes the ordinary account-blocklist gate. Mastodon self-replies,
self-favourites and self-boosts and Telegram bot-authored direct comments
become ordinary interactions and source pages unless that author identity is
listed in the relevant channel scope. Tests cover admission, blocklist refusal
with reason and scope, rename stability, visibility precedence, direct-comment
rules and SQLite persistence.

Standards review fixes for this feature were merged separately in
`257f0bda77d0d3f53e57f0222d645096de3efe3e`.
