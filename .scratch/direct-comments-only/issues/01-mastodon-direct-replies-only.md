# 01: Mastodon: only direct replies generate interactions

**What to build:** Make Mastodon propagate a reply only when its immediate parent is one of the user's own posts. A direct reply continues to become an `in-reply-to` interaction with its existing source page, links and delivery. Every descendant reached through another reply is classified as nothing: it produces no interaction, source page, target, delivery or avatar work and counts as dropped. Single-item refetches follow the same rule while preserving existing availability and legacy-page behaviour. Favourites, boosts, quoted direct replies and historical nested-reply pages keep their current behaviour.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A Mastodon reply whose immediate parent identifier equals the tracked own post becomes `in-reply-to` through both normal polling and single-item retrieval, and a direct reply that also quotes another status stays one `in-reply-to` interaction with its quote links.
- [ ] Replies whose immediate parent is another comment classify as nothing at every depth, even when the tracked own post is an ancestor. A missing subject or own post never makes a reply direct.
- [ ] The pipeline records and delivers the direct reply while each nested reply increments `dropped`, emits the existing classification-as-nothing log, creates no interaction/source page/target/delivery, and creates no `Examined` refusal or `suppressed` count.
- [ ] Own posts remain `own-post` and create no page. A direct reply authored by the user is still refused as an own action, a non-public direct reply is still refused, and target computation for direct replies is unchanged.
- [ ] With avatars enabled, a direct reply and a reaction keep their existing author profile and avatar behaviour. A nested reply triggers no avatar candidate lookup or download and produces no avatar job.
- [ ] Existing nested-reply interactions, source pages, targets, profiles, avatars and pending work stay intact: the change performs no migration, tombstone, edit, cancellation or notification solely because of the new rule.
- [ ] Single-item retrieval keeps its existing deleted and unavailable results for legacy pages. Re-observing a nested reply classifies it as nothing without rewriting its existing stored record or page.
- [ ] Favourites and boosts continue to classify and deliver as before, and standalone quotes or other interaction types gain no new Mastodon producer.
- [ ] Mastodon tests that relied on nested replies becoming interactions are rewritten to use direct replies where they exercise cursor, rendering or enrichment behaviour, and explicit negative coverage asserts the nested discard, dropped count, log and unchanged legacy page. Mastodon documentation states the direct-comment rule.
- [ ] Type checking and the complete test suite pass.
