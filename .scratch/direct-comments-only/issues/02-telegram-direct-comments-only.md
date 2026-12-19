# 02: Telegram: only comments whose immediate parent is the channel post propagate

**What to build:** Make Telegram propagate a discussion-group comment only when its immediate native reply target is the tracked channel post, Telegram's automatic-forward copy of that post, or an external reply whose channel origin is that post. Replies to other comments, messages carrying only a thread identifier, and messages with no reliable immediate-parent evidence classify as nothing. They still participate in routing so later replies resolve to the same discussion, but they produce no interaction, source page, target, delivery or avatar work and count as dropped. Direct comments and historical nested-reply pages retain their existing behaviour.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] A comment whose immediate native parent is the channel post, its automatic-forward copy, or a channel-origin external reply to that post classifies as `in-reply-to`, with one fetched item even when both reply and thread information describe the same comment.
- [x] A reply to another discussion message classifies as nothing even when stored links or its thread identifier lead to the channel post. Deeper descendants of that reply follow the same rule. The bot's or the site owner's nested replies are also classified as nothing by the extension.
- [x] A message carrying only a mapped thread identifier, a message whose immediate parent is unknown or non-channel, and a message with a supplied immediate parent that identifies another comment all classify as nothing. Thread membership never upgrades them to direct.
- [x] Routing still registers every resolved discussion message and its descendant links and threads. A reply below an excluded comment still resolves to the channel post and is discarded for the same reason. Cursor shape, offset advancement, deduplication, bounded routing state and loss-window accounting remain unchanged and require no cursor migration.
- [x] The pipeline records and delivers only direct comments from a mixed poll. Each excluded nested or unverified comment increments `dropped`, emits the existing classification-as-nothing log, and creates no interaction/source page/target/delivery, `Examined` refusal or `suppressed` count.
- [x] A direct bot-authored comment still reaches the core own-action policy and is suppressed there. A nested or unverified bot comment is classified as nothing by the extension. Existing direct-comment visibility, sender attribution and target behaviour remain unchanged.
- [x] Channel posts remain `own-post` and create no source page.
- [x] With avatars enabled, direct comments retain their existing profile and avatar behaviour. Nested, thread-only and unknown-parent comments cause no profile-photo or chat-photo lookup, download, upload or avatar job.
- [x] Existing Telegram nested-reply interactions, pages, targets, profiles, avatars and pending work remain intact. The feature performs no migration, tombstone, edit, cancellation or notification solely because of the new rule.
- [x] Telegram tests that used nested replies merely to prove a new poll interaction is created now use direct comments for cursor, restart and outage coverage. Explicit tests cover direct replies, nested replies at multiple depths, thread-only comments, external replies, avatar gating, dropped counts, logs and legacy pages. Telegram documentation explains that only immediate replies to the channel post propagate and that thread-only messages are discarded.
- [x] Type checking and the complete test suite pass.
