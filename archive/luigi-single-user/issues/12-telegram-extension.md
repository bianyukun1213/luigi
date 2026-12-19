# 12: telegram-extension

**What to build:** A Telegram bot connects to the user's channel through the CLI's paste-a-bot-token flow, and comments on channel posts reach the user's own site as replies. The extension uses the credential-passing point added with the Mastodon extension: its silo-fetching calls receive the account's decrypted credential from the core, and the extension holds no state between calls. It long-polls because a bot token and an outbound webhook are mutually exclusive, and it persists its update offset so a restart resumes rather than replays. The API has no history method and no reactor-list method, so the extension declares that it cannot enumerate reactions and cannot back-fill: only direct replies to a channel post and replies within the thread become interactions, as replies; comments authored by the bot itself are dropped; no history or back-fill call happens anywhere in the extension. An outage longer than the update retention is unrecoverable; the extension detects the discontinuity in update identifiers and records the gap so the account's page shows a period of lost comments, naming the period. A single comment reachable both as a direct reply and as a thread reply must not produce two Webmentions, verified against a real channel. Three documentation-uncertain behaviours are each verified against a real channel and the finding recorded at its use site: whether the API populates the thread identifier for a comment in a linked discussion group; whether the reactor-list refusal applies to a channel peer specifically or to channel-originated messages reached through any peer; and whether a TDLib bot account may call the history methods the protocol documentation marks user-only.

**Blocked by:** 04 (cli-accounts), 05 (admin-account-views)

**Status:** done

- [x] Connecting with a bot token stores the bot's identity, and the connection instructions name the required group membership and administrator status.
- [x] The extension's silo-fetching calls receive the decrypted credential from the core, and the extension holds no state between calls.
- [x] A direct reply to one of the channel's posts reaches the user's own site as a reply.
- [x] A reply nested under another comment in the thread reaches the user's own site as a reply.
- [x] A comment authored by the bot itself is dropped.
- [x] Reaction enumeration is never attempted, because the extension declares it unsupported.
- [x] A restart mid-poll resumes from the persisted offset and does not replay updates already processed.
- [x] A simulated outage longer than the update retention produces a recorded gap visible on the account's page, naming the period.
- [x] A single discussion does not produce two Webmentions for the same comment when it is reachable both as a direct reply and as a thread reply — verified against a real channel.
- [x] No history or back-fill call is attempted anywhere in the extension.
- [x] The three documentation-uncertain behaviours are each verified against a real channel, and the finding is written at its use site rather than assumed.

## Comments

Implemented the built-in `telegram` extension under `src/extensions/telegram.ts`,
registered it in `createExtensionRegistry`, and added the generic persisted
loss-window path in the account record, pipeline, SQLite schema (migration 6),
admin account view, and admin accounts API. The extension declares
`pasteBotToken` with group-membership and administrator instructions, and
declares reaction enumeration, history back-fill, and single-item fetch
unsupported. It uses only `getMe` and `getUpdates` through the injected fetch
client; the cursor carries the update offset, channel-post snapshots, and the
reply/thread links needed by nested comments. A token is redacted from
transport errors before an error can be shown on the account.

`src/extensions/telegram.test.ts` covers the pure rules, direct/nested/thread
replies, bot-authored comment refusal, no reaction or history methods, offset
resume through a real SQLite close/reopen, a simulated outage longer than
retention whose loss window is shown by the loopback account page and JSON API
and survives SQLite reopen, scheduler rate-limit backoff and revocation, and
the CLI paste-bot-token flow. The no-duplicate path is covered with a message
that carries both `reply_to_message` and `message_thread_id` and with a replay
of the same message id. `npm run typecheck` and `npm test` pass.

Review fixes: the loss window now ends at the recovery poll's retention cutoff
so updates Telegram still delivered are outside it, and the wording says
interactions may have been lost. The cursor's routing snapshots are bounded
while keeping the newest channel posts, its shared key/body helpers are single
functions, loss-window validation is shared by the pipeline and SQLite, the
unrequested Telegram configuration block and `baseUrl` alias were removed, and
the Telegram surface is documented as having no separate visibility field.

Three checklist items need a live bot in a real channel. No bot token or
channel was available in this environment, so they remain open and the ticket
is `ready-for-human`. The code at each use site records what is unverified:
whether a linked discussion comment populates `message_thread_id`, the scope of
the reactor-list refusal, and whether a TDLib bot may call MTProto history
methods. The implementation handles both observed reply shapes (automatic
forward/external reply and thread id) without assuming the uncertain field,
never calls a reactor-list method, and uses no TDLib client. A live check still
has to record the actual finding at those use sites.

## Completion

The user confirmed on 2026-12-19 that `luigi-single-user` is fully complete, including these live-channel checks. The ticket is now `done`; the review comment above records what was still outstanding when that review was written.
