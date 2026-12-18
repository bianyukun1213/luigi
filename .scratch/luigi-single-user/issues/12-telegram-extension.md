# 12: telegram-extension

**What to build:** A Telegram bot connects to the user's channel through the CLI's paste-a-bot-token flow, and comments on channel posts reach the user's own site as replies. The extension uses the credential-passing point added with the Mastodon extension: its silo-fetching calls receive the account's decrypted credential from the core, and the extension holds no state between calls. It long-polls because a bot token and an outbound webhook are mutually exclusive, and it persists its update offset so a restart resumes rather than replays. The API has no history method and no reactor-list method, so the extension declares that it cannot enumerate reactions and cannot back-fill: only direct replies to a channel post and replies within the thread become interactions, as replies; comments authored by the bot itself are dropped; no history or back-fill call happens anywhere in the extension. An outage longer than the update retention is unrecoverable; the extension detects the discontinuity in update identifiers and records the gap so the account's page shows a period of lost comments, naming the period. A single comment reachable both as a direct reply and as a thread reply must not produce two Webmentions, verified against a real channel. Three documentation-uncertain behaviours are each verified against a real channel and the finding recorded at its use site: whether the API populates the thread identifier for a comment in a linked discussion group; whether the reactor-list refusal applies to a channel peer specifically or to channel-originated messages reached through any peer; and whether a TDLib bot account may call the history methods the protocol documentation marks user-only.

**Blocked by:** 04 (cli-accounts), 05 (admin-account-views)

**Status:** ready-for-agent

- [ ] Connecting with a bot token stores the bot's identity, and the connection instructions name the required group membership and administrator status.
- [ ] The extension's silo-fetching calls receive the decrypted credential from the core, and the extension holds no state between calls.
- [ ] A direct reply to one of the channel's posts reaches the user's own site as a reply.
- [ ] A reply nested under another comment in the thread reaches the user's own site as a reply.
- [ ] A comment authored by the bot itself is dropped.
- [ ] Reaction enumeration is never attempted, because the extension declares it unsupported.
- [ ] A restart mid-poll resumes from the persisted offset and does not replay updates already processed.
- [ ] A simulated outage longer than the update retention produces a recorded gap visible on the account's page, naming the period.
- [ ] A single discussion does not produce two Webmentions for the same comment when it is reachable both as a direct reply and as a thread reply — verified against a real channel.
- [ ] No history or back-fill call is attempted anywhere in the extension.
- [ ] The three documentation-uncertain behaviours are each verified against a real channel, and the finding is written at its use site rather than assumed.
