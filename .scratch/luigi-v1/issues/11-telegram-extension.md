# 11: telegram-extension

**What to build:** A user connects a Telegram bot to their channel and receives Webmentions on their own site for the comments on their channel's posts.

The credential flow is a bot token, declared as such so the core renders the right sign-in experience without knowing the application's name. The extension long-polls, because a bot token and an outbound webhook are mutually exclusive, and it persists its offset so a restart resumes rather than replays.

The application exposes no history method and no reactor-list method, so the extension declares that it cannot enumerate reactions and that it cannot back-fill. Only direct replies to a channel post and replies within the thread become interactions, as replies. Channel-post reactions are not enumerable by any credential and are therefore not offered.

An outage longer than the application's update retention is unrecoverable. The extension detects the discontinuity in update identifiers and records the gap so the account's status page shows a period of lost comments rather than an appearance that nobody commented.

Three behaviours could not be settled from documentation. Each is verified against a real channel and the finding recorded at its use site: whether the API populates the thread identifier for a comment in a linked discussion group; whether the reactor-list refusal applies to a channel peer specifically or to channel-originated messages reached through any peer; and whether a TDLib bot account may call the history methods the protocol documentation marks user-only.

A comment must not reach the user's site twice when it is reachable by two routes at once.

**Blocked by:** 03, 06, 07, 09

**Status:** ready-for-agent

- [ ] Connecting with a bot token stores the bot's identity, and the connection instructions name the required group membership and administrator status
- [ ] A direct reply to one of the channel's posts reaches the user's own site as a reply
- [ ] A reply nested under another comment in the thread reaches the user's own site as a reply
- [ ] A comment authored by the bot itself is dropped
- [ ] Reaction enumeration is never attempted, because the extension declares it unsupported
- [ ] A restart mid-poll resumes from the persisted offset and does not replay updates already processed
- [ ] A simulated outage longer than the update retention produces a recorded gap visible on the account's status page, naming the period
- [ ] The three documentation-uncertain behaviours are each verified against a real channel, and the finding is written at its use site rather than assumed
- [ ] A single discussion does not produce two Webmentions for the same comment when it is reachable both as a direct reply and as a thread reply — verified against a real channel
- [ ] No history or back-fill call is attempted anywhere in the extension
