# 01: Stable Mastodon author identity

**What to build:** Make Mastodon's stable numeric account id the identity source from the first observation. A connected Mastodon account's own identity and every normalized author identity use `mastodon:<instance host>:<account.id>`, with the Telegram user identity unchanged at `telegram:<id>`. Use that stable identity for own-action detection, deduplication, link attribution, the re-send hash, favourite and boost interaction ids and their refetch matching, blocklist matching and Mastodon channel scopes. The extension also exposes the stable native id `<instance host>:<account.id>` for later author records. A username change must leave all these values unchanged: it creates no second interaction, makes no edit or deletion, stages no Webmention redelivery and keeps blocklist entries matching. This ticket makes no schema change and adds no author record yet; fresh pre-release data is assumed.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Connecting a Mastodon account stores and returns the stable `mastodon:<instance host>:<account.id>` identity; own actions are still refused as the user's own.
- [ ] Mastodon reply, boost and favourite normalization emits the stable author identity and stable reaction ids; `contentHash` and link attribution use the stable value.
- [ ] After a username change in the fake Mastodon API, the same interaction keeps its identity and item id, no edit or new interaction appears, no delivery is staged, and a blocklist entry for the stable identity still blocks the person.
- [ ] Mastodon channel scope and blocklist additions use the stable identity for the connected account; Telegram identity and behaviour are unchanged.
- [ ] Extension and pipeline tests cover rename stability across replies, favourites, boosts, own-action checks and blocklist matching; typecheck and the full suite pass.
