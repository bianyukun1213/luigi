# ADR-0027: Telegram authors control their own account blocklist entries

## Status

Accepted. Amends ADR-0008: an extension may report ordered account-control
events and send their confirmations while the core retains sole ownership of
blocklist state and policy. Amends ADR-0023: Telegram gains extension-wide
blocklist entries and authors can add and remove their own entries through
private-chat commands. Blocking remains prospective and the account blocklist
remains the sole author-level admission rule.

Amended for clickable private-chat commands: the two-token `/webmention off`
and `/webmention on` forms are replaced by the single fixed tokens
`/webmention_off` and `/webmention_on`, and the singular `menuDescription`
setting is replaced by a `menuDescriptions` object with one description per
command. The three-command menu and configuration also add a read-only
`/help` command: each language block requires `menuDescriptions.help` and a
top-level `helpText`, and `/help` is carried through the ordered fetch stream
as a generic extension-owned configured reply that never touches blocklist
state. The blocklist transitions, prospective effect, ordering, outcomes,
confirmations, localization, failure handling and menu ownership below remain
accepted.

Amended by ADR-0031: the managed private-chat vocabulary gains the read-only
`/webmention_status` command, every language block also requires
`menuDescriptions.webmentionStatus`, `replies.webmentionStatusDisabled` and
`replies.webmentionStatusEnabled`, and the managed private-chat menu now has
four commands with `webmention_status` before `help`. References below to a
three-command menu, three descriptions or four configured replies are
superseded by ADR-0031.

Amended by ADR-0047: the private-chat vocabulary also recognizes the hidden
read-only `/start` command, which replies with the same configured `helpText`
as `/help` and ignores any trailing text. It is never registered in the
managed menu, adds no configuration, and leaves the four-command menu and the
single-token `/help` grammar below unchanged.

## Context

The **account blocklist** exists for the Telegram case: an author should be
able to say that their comments must produce no Webmention. Operators could
only add entries through the admin Blocklist tab, API or CLI. An author who
wanted to opt out had to ask the operator, and had no self-service way to
restore their own comments later.

Telegram authors can now send the bot a private message to turn Webmentions
for their own comments off or on. This is a second way to operate the same
account blocklist, so there is no separate author preference, admission gate
or provenance. The Webmention feature is enabled by default because the
blocklist is empty; disabling adds entries and enabling removes them.

Telegram's bot command menu sends only a single command token when an author
taps an entry, so a two-token grammar cannot be offered as a clickable menu
item. The Bot API also rejects hyphenated command names (`webmention-off` and
`webmention-on` return `400 BOT_COMMAND_INVALID`), while command names with
underscores are accepted. The clickable control commands are therefore the
complete tokens `/webmention_off` and `/webmention_on`.

Authors also need a discoverable way to ask what the bot can do. A private-chat
`/help` command returns one operator-configured, localized help reply and
changes no state. The operator supplies its menu description and reply body in
every language block beside the two blocklist-command descriptions and the four
confirmation replies; none of that wording lives in code. The help entry joins
the same managed private-chat menu, language registration and durable ledger
as the two blocklist commands.

The bot's `getUpdates` result is one stream shared by private chats, groups
and channels. A batch can contain a comment, then a private command, then
another comment. Its position in that stream determines when the command takes
effect. The Telegram extension also receives operator-configurable, localized
text for its command menu and confirmations; none of those strings lives in
code.

## Decision

### The account blocklist is the only state and policy

`/webmention_off` adds the private-chat sender's canonical author identity,
`telegram:<numeric user id>`, to the account blocklist. `/webmention_on`
removes that identity's Telegram entries. The actor is always the sender's
`from.id`; a command never names or changes another author. Any real Telegram
user may issue a command, including an operator and a person who has not yet
commented. A Telegram BOT author has a distinct identity and no such command
access.

Commands, the Blocklist tab, the admin API and the CLI all operate the same
stored entries through the core's blocklist policy. Operator-added and
command-added entries have equal authority. The blocklist records no origin,
so `/webmention_on` removes an operator's entries for that author as well as
entries the author added. An operator who needs a refusal an author cannot
lift needs a separate mechanism outside this decision.

An entry is independent of the current bot connection. Entries and the
author's control survive disconnects, reconnects and token replacement. The
setting covers every Telegram broadcast channel tracked by the instance,
across all its Telegram bot connections, including channels tracked later.
A comment's author identity comes from its native sender; a forwarded post's
original author is unaffected by the forwarder's commands.

### Telegram gains an extension-wide blocklist entry

`telegram:*` is the canonical scope of an **extension-wide blocklist entry**.
The reserved native channel key is `*`; ordinary Telegram channel keys remain
`channel:<channelChatId>`. The entry lives in `account_blocklist` alongside
per-channel entries, with the same columns and management surfaces. Existing
per-channel rows remain valid and a per-channel entry can still deny an author
in one Telegram broadcast channel only.

A newly observed interaction is denied when its author identity has either an
entry in the interaction's channel scope or an extension-wide entry for its
extension. Existing gate order and refusal semantics are unchanged. Telegram
is the only built-in extension whose scopes accept `*`; Mastodon and other
extensions retain their existing scopes and account fallback.

The private commands have these exact transitions:

| Command | Existing entries for this author | Change | Confirmation outcome |
| --- | --- | --- | --- |
| `/webmention_off` | `telegram:*` exists | none | already disabled |
| `/webmention_off` | no `telegram:*` | add `telegram:*` | now disabled |
| `/webmention_on` | any Telegram entry exists | remove `telegram:*` and every per-channel entry for this author | now enabled |
| `/webmention_on` | no Telegram entries exist | none | already enabled |

Only the extension-wide entry determines the disabled state. If an author has
only some per-channel entries, `/webmention_off` adds the extension-wide entry
and reports that it changed the state; `/webmention_on` removes all of the
author's Telegram entries and restores enabled state everywhere. Other
extensions and other author identities are never touched.

The existing Blocklist page, API and CLI accept `telegram:*` for listing,
filtering, adding and removing. An operator may therefore create an
extension-wide entry directly. Removing only `telegram:*` leaves any
per-channel entries in place, producing the same partial state an author can
later normalize with either command. Other extensions receive no wildcard
management.

### Effect is prospective and follows update order

The blocklist gates new observations. Adding an entry never alters an
already-recorded interaction, its permanent source page, targets, ETags or
delivery state. An already-recorded interaction keeps its ordinary lifecycle,
including retries, edit-triggered redelivery and manual resend. Closing the
gate therefore stops future comments from being admitted; it does not withdraw
existing notifications or pause their ordinary delivery. Reopening never
backfills entries refused while closed and never replays updates Telegram has
already consumed.

Within one `getUpdates` batch, items and commands take effect in ascending
`update_id` order. A comment preceding `/webmention_off` is evaluated under
the prior state and may be recorded and delivered. A comment following it is
refused. The same ordering applies to `/webmention_on`. The final blocklist
state of the whole batch is never applied retroactively to earlier comments.
An update already consumed as a comment is never reinterpreted as a command,
and a private command never becomes an interaction.

### Only private commands with a fixed grammar are control events

The control surface accepts a newly sent incoming `message` when all of these
hold:

- its chat is a private chat with the bot;
- its sender is a real, non-bot Telegram user, and it is not forwarded;
- after trimming surrounding whitespace and splitting on whitespace, it has
  exactly one token, which is `/webmention_off`, `/webmention_on` or `/help`,
  optionally followed immediately by Telegram's attached `@<botusername>`
  suffix.

The command token matches ASCII case-insensitively, and surrounding whitespace
is tolerated. The optional bot suffix uses Telegram's command form:

```text
/webmention_off
/webmention_ON
/webmention_off@luigi_bot
/help@luigi_bot
```

The suffix must match this bot's own `getMe` username case-insensitively.
Omitting it always selects the current bot. If the bot has no username, only
the bare command is accepted. Extra tokens or arguments, punctuation,
abbreviations, hyphen spellings such as `/webmention-off`, translated verbs, a
wrong bot suffix and a suffix placed anywhere except on the command token are
not commands. The old two-token `/webmention off` and `/webmention on` forms
and bare `/webmention` are no longer control commands. The bot's username is
fetched lazily only for a single command token that carries a non-empty
`@` suffix. A hyphenated command name is never sent to `setMyCommands`.

A different bot's suffix leaves the message for that bot. Invalid text,
unknown private messages and commands in a group or channel remain silent,
change no state and receive no reply; the update is consumed without a control
request. Group and channel text that looks like a command remains on the
ordinary comment path, and invalid private text keeps the pre-existing ordinary
comment behavior where it applies. Recognized commands never become comments.

`edited_message` never executes a command; ordinary comment edits keep their
existing lifecycle. A forwarded copy of a command is ignored. The fixed
command vocabulary `/webmention_off`, `/webmention_on` and `/help` is shared by
every language. Localization changes menu descriptions, the help text and
confirmations, never the tokens a sender types.

### `/help` is a read-only configured reply

`/help` is not a blocklist command. It never reads, writes, transitions or
computes a blocklist outcome, and it works for an enabled or disabled author,
before the author's first comment, and for every real Telegram user including
the operator. An eligible `/help` sends exactly one plain-text private
`sendMessage` to the sender containing the selected language block's
`helpText` verbatim: no `parse_mode`, no reply quoting, no interpolation, and no
generated prefix or suffix; newlines and surrounding characters are preserved.
Its language comes from the eligible message's `from.language_code` through the
same lowercase primary-subtag selection and `default` fallback as
confirmations, read fresh for every command and never stored on the author.
The fixed token `/help` is identical in every language.

The extension reports `/help` as a third ordered stream entry kind: a generic
extension-owned configured-reply request carrying the sender's canonical
author identity, an extension-owned opaque reference to the reply target and
language, and an extension-owned `replyKind` discriminator (`help`) that the
core may log. The core consumes it at its ascending update position without
counting it as a fetched item or invoking any blocklist operation, and calls
the extension's optional `writeConfiguredReply` method. An extension without
that method is warned and the event is consumed; a thrown write-back is caught
and logged with metadata only, so a reply failure never fails the poll or
blocks later stream elements. A failed help send is logged as a token-redacted
warning naming the author identity and reply kind; the update is consumed,
there is no automatic retry, later valid batch elements continue, and repeating
`/help` makes a fresh attempt. An earlier blocklist transition failure in the
same batch still aborts the poll before its cursor is saved, so the later
`/help` update stays unconsumed and is retried with the batch. Structured logs
never contain raw private-message text, configured help text or the bot token.

### State is authoritative; confirmation is best effort

For a new state-changing command the core first durably commits the blocklist
write. It then asks the Telegram extension to send the configured confirmation
for the outcome. An already-disabled or already-enabled command performs no
write and still confirms the current state.

If confirmation delivery fails through a network error, a rate limit or a Bot
API error, the blocklist change stays committed. The failure is logged with
its diagnostic secret-redacted, the Telegram update is consumed, and the
message is not retried automatically. Repeating the command reports the
current state and provides a fresh confirmation attempt. Ordinary comment
processing and Webmention delivery are unaffected by a confirmation failure.

If committing the blocklist fails, no success confirmation is sent and the
failed update is not treated as consumed; a later poll reads it again. A
process failure after the commit but before Telegram's offset is durably
saved can replay the command. Telegram's send API has no idempotency key for
this case, so confirmations have at-least-once semantics: the user can see a
second confirmation reporting that the state was already in effect. There is
no outgoing-message queue or durable reply outbox.

Raw private-message text is not logged. Structured logs and blocklist
lifecycle records may name the author identity, outcome, affected scope and
created or removed entry, and never contain configured help text or the bot
token.

### The core owns the control transition; the extension owns its syntax and write-back

ADR-0008 keeps extensions away from blocklist state. A Telegram fetch may
report an ordered account-control event alongside interaction items in the
same stream. The extension parses the silo-native message into a request to
disable or enable the sender's own entries; it does not read, test, add or
remove a blocklist entry.

The core consumes that stream in order. It evaluates interaction items against
the blocklist as they occur, and applies each control event through the same
blocklist service used by operator management. It computes one of the four
outcomes and asks the extension to send the configured reply for that
outcome. The extension selects the localized configured text and performs the
Bot API call through its injected client. The core never learns Telegram's
command grammar or Bot API message shapes, and the extension receives no
blocklist-reading capability.

The same stream also carries generic extension-owned configured replies. The
extension supplies the author identity, an opaque reply reference and a
`replyKind` discriminator; the core hands the unchanged request to the
extension's optional `writeConfiguredReply(ctx, identity, request, credential)`
and never learns Telegram syntax, wording or Bot API message shapes. A `/help`
event performs no blocklist read, write or outcome computation, so the core's
blocklist service is never involved. Extensions without the write-back remain
valid; the core warns and consumes the event. A thrown write-back is caught
and logged with metadata only, because the extension owns redacting its own
diagnostics.

### Command text is required, localized configuration

Every `luigi serve` configuration, including one with no connected Telegram
account, must provide `extensions.telegram.commandMessages`. This replaces
the earlier single-language `commandReplies` proposal. The structure is:

```json
{
  "extensions": {
    "telegram": {
      "commandMessages": {
        "default": {
          "menuDescriptions": {
            "webmentionOff": "Stop sending Webmentions for your comments.",
            "webmentionOn": "Start sending Webmentions for your comments again.",
            "help": "Show the available commands."
          },
          "helpText": "Use /webmention_off to stop sending Webmentions for your comments.\nUse /webmention_on to start sending them again.\nUse /help to show this message.",
          "replies": {
            "webmentionDisabled": "Webmentions are now off for your comments.",
            "webmentionAlreadyDisabled": "Webmentions are already off for your comments.",
            "webmentionEnabled": "Webmentions are now on for your comments.",
            "webmentionAlreadyEnabled": "Webmentions are already on for your comments."
          }
        },
        "zh": {
          "menuDescriptions": {
            "webmentionOff": "停止为你的评论发送 Webmention。",
            "webmentionOn": "重新为你的评论开启 Webmention。",
            "help": "查看可用的命令。"
          },
          "helpText": "使用 /webmention_off 停止为你的评论发送 Webmention。\n使用 /webmention_on 重新开启。\n使用 /help 显示这条说明。",
          "replies": {
            "webmentionDisabled": "现在开始，你的评论不会发送 Webmention。",
            "webmentionAlreadyDisabled": "你的评论已经停止发送 Webmention。",
            "webmentionEnabled": "现在开始，你的评论会恢复发送 Webmention。",
            "webmentionAlreadyEnabled": "你的评论已经开启 Webmention。"
          }
        }
      }
    }
  }
}
```

`default` is required. Every other key is an optional two-letter lowercase
ISO 639-1 language code such as `zh` or `en`. Each configured language block
must provide a `menuDescriptions` object with exactly the three keys
`webmentionOff` (the description for `/webmention_off`), `webmentionOn`
(the description for `/webmention_on`) and `help` (the description for
`/help`), a top-level `helpText` string, plus the four outcome keys under
`replies`. The old singular `menuDescription` is rejected as an unknown field
naming its complete setting path. A partial translation is invalid, so a
selected language never mixes its description, help text or reply with a
different language's text. Missing, blank, wrong-typed, unknown or overlong
values fail startup and name the exact setting path including the language code
and field, for example
`extensions.telegram.commandMessages.zh.menuDescriptions.webmentionOn` or
`extensions.telegram.commandMessages.zh.helpText`.
Telegram's 3–256 character limit applies to each description, which is stored
and sent verbatim. Every block also requires `helpText`: it must contain at
least one non-whitespace character and fit Telegram's 4096-character message
limit, and it is the entire body of the `/help` reply, stored and sent verbatim
as plain text. A reply must contain at least one non-whitespace character and
fit the same 4096-character message limit.

No built-in text exists in code. Values are sent verbatim as plain text:
newlines are preserved, while Markdown and HTML are not parsed, placeholders
are not interpolated, and no generated prefix or suffix is added. The file is
read at startup; changing text, adding a language or removing one takes effect
after restart.

The four outcome keys mean:

- `webmentionDisabled`: this command added `telegram:*`;
- `webmentionAlreadyDisabled`: `telegram:*` already existed;
- `webmentionEnabled`: this command removed at least one Telegram entry;
- `webmentionAlreadyEnabled`: this author had no Telegram entries to remove.

### Telegram selects the menu language; luigi selects the reply language

Telegram's `setMyCommands` takes an optional `language_code`, so luigi
registers the `default` block without a dedicated code and each configured
language with its two-letter code. The Telegram client displays the dedicated
descriptions for the user's language and uses `default` where no dedicated
descriptions exist. Telegram command names allow lowercase letters, digits and
underscores, so the three clickable menu entries are the complete commands
`webmention_off`, `webmention_on` and `help`. Each is sent with its own
configured description.

For a confirmation or help reply, luigi reads `from.language_code` on that incoming private
message. This is Telegram's optional IETF language tag for the sender's
Telegram language setting; it is not inferred from the message's words.
luigi lowercases it and takes its primary subtag, so `zh-hans` maps to `zh`
and `en-GB` maps to `en`. A configured primary code selects its complete
block; a missing, unconfigured or unrecognized value selects `default`.
`default` is the fallback block and need not be English. Language is read
again for every command and is not persisted per author. The selected block
supplies its `helpText` for `/help`, its menu descriptions for that language
and its confirmation reply together.

Because Bot API command menus accept two-letter ISO 639-1 codes, configured
languages distinguish `zh` from `en` and cannot give Simplified and
Traditional Chinese separate menus. Commands keep the same fixed vocabulary
in every language.

### luigi owns the managed private-chat menus and cleans up removed languages

For each managed language, luigi sends one `setMyCommands` call with scope
`all_private_chats`: once without `language_code` for `default`, and once per
configured dedicated language with its two-letter code. Each call carries
exactly the ordered three-command list: first `webmention_off` with that block's
`menuDescriptions.webmentionOff`, then `webmention_on` with its
`menuDescriptions.webmentionOn`, then `help` with its
`menuDescriptions.help`. This replaces any operator-configured
private-chat command list, including an old `/webmention` menu, in those
scopes without reading or merging existing commands. The operator delegates
these menus to luigi. Group scopes, other scopes and dedicated operator lists
for languages luigi has never managed remain untouched; a group may therefore
still show an operator menu even though luigi ignores commands there.

luigi synchronizes menus for every connected Telegram bot account at service
startup and after a successful connect, reconnect or token replacement. A new
configured language is set idempotently. A retained language is overwritten
with the current three descriptions. An account/language registration that fails
transiently is retried on later polls; it does not disable the account,
block comments or interfere with Webmention delivery.

The service persists which language codes it has registered for each bot,
separately from the account's Telegram update cursor. When a previously
registered language is removed from `commandMessages`, luigi calls
`deleteMyCommands` for that account, private-chat scope and language until it
succeeds, then removes the ledger record. Telegram consequently falls back
to luigi's current default menu for that language. The ledger remains keyed by
language code for one `setMyCommands` call per language, independent of the
number of commands in that call; all three commands are set and removed
together and no per-command ledger row is introduced. A
retained language is reset on every restart, so changed descriptions reach
existing accounts without reconnecting them. A process failure between a
Telegram menu call and the ledger write is safe to retry because setting and
deleting are idempotent. The durable ledger uses the repository's migration
policy; it is not encoded in the opaque Telegram polling cursor.

## Consequences

An author can now stop and restore Webmentions for their own future Telegram
comments without asking the operator. They can also remove entries the
operator added, because both are entries in one blocklist. Operators retain
direct control over per-channel and extension-wide entries but cannot reserve
an operator-added entry for a Telegram author to keep.

Closing the gate only prevents new records. Existing source pages stay live
and recorded interactions still retry, deliver and re-notify on edits and
manual resend. An author who expects every outstanding notification to stop
has a different expectation from the blocklist's established prospective
semantics; the operator documentation must state the boundary plainly.

An extension-wide entry covers channels that do not exist yet and outlives
connection changes without copying rows. Removing only that one entry can
leave partial per-channel refusals, so the blocklist view must show both kinds
of entry and the two commands must normalize the whole author's Telegram
state.

The feature adds mandatory Telegram configuration to every deployment and
makes luigi the owner of the managed private-chat menus. Existing
single-language configurations must add the new block before the service will
start. Menu setting is eventually consistent across accounts and languages;
Telegram offers no atomic update of all of them, and a transient failure can
temporarily leave one language showing the previous descriptions. Existing
language blocks must replace the singular `menuDescription` with
`menuDescriptions` containing `webmentionOff`, `webmentionOn` and `help`, and
add a top-level `helpText`; the old field fails startup. On startup or connect,
each managed private-chat menu replaces any old `/webmention` menu with the
three clickable commands.

Confirmation delivery is not guaranteed. A successful blocklist write can
survive a failed or replayed reply, which is the deliberate cost of keeping
blocklist state authoritative without an outbox.

Authors gain a discoverable, localized, read-only `/help` reply from the same
menu without any change to blocklist semantics. The extension contract gains a
third ordered stream entry kind and an optional configured-reply write-back;
the core handles those events generically, performs no blocklist operation for
them, and remains free of Telegram wording and Bot API shapes. A help send
failure is bounded the same way as a confirmation failure: the update is
consumed and repeating `/help` recovers.

## Alternatives considered

**Store an author preference as separate state or a second gate.** Rejected:
the operator built the account blocklist for this Telegram need. A duplicate
state would need precedence rules, could disagree with the visible entries
and would make the same intent require two management mechanisms.

**Fan `/webmention_off` out into every currently known channel's row.**
Rejected: a private message has no channel, future channels would need a
background copy of an intent, and removing one row from the Blocklist page
would create ambiguity about whether the preference restores it.

**Make every Telegram blocklist entry extension-wide.** Rejected: the
operator keeps the useful ability to refuse one author in one broadcast
channel. A wildcard entry extends that model while preserving per-channel
entries.

**Record who added each entry and protect operator entries from authors.**
Rejected: it creates two classes of entries in a list whose purpose is to be
controlled by the affected author. `/webmention_on` would sometimes fail to
enable delivery and would need more outcomes and explanations. An operator
with a non-overridable requirement needs a separate mechanism.

**Stop all pending delivery or withdraw existing Webmentions on
`/webmention_off`.**
Rejected: that would give the command different timing from the account
blocklist it operates. It would also pause retries or edits of already
published pages and could require new deletion notifications. The accepted
model is prospective admission only.

**Let the Telegram extension directly write the blocklist while fetching.**
Rejected: it gives silo code policy state contrary to ADR-0008 and makes the
batch's command ordering dependent on when the extension happens to perform
side effects. The core consumes ordered events instead.

**Use a durable outgoing confirmation queue.** Rejected: reliable courtesy
confirmations would add persistent send state, retry and cleanup rules.
State-first with an idempotent command to ask again covers recovery without
that machinery; only rare replay duplicates remain.

**Allow fields to fall back independently within a language.** Rejected: a
translated menu with an unrelated-language reply is harder to understand and
harder to diagnose than requiring each configured language to be complete.

**Keep one fallback-only menu description.** Rejected: Telegram natively
supports dedicated per-language menus, and authors should see and receive
explanations in their Telegram language.

**Register hyphenated commands `/webmention-off` and `/webmention-on`.**
Rejected: Telegram Bot API command names allow lowercase letters, digits and
underscores only. A real `setMyCommands` request with hyphenated command names
returns `400 BOT_COMMAND_INVALID`, so the menu could neither display nor send
them; underscore tokens are the clickable form.

**Keep `/webmention off`, `/webmention on` or bare `/webmention` as
aliases.** Rejected: Telegram's command menu can send only a single token, so
bare `/webmention` could never carry the argument, and keeping two grammars
would leave two vocabularies for the same state change. The old forms stay
silent and are consumed without changing state.

**Merge operator commands into luigi's menu writes.** Rejected: preserving
other commands would require reading every language scope, resolving
conflicts and tracking ownership of individual menu entries. Private-chat
menus for luigi's languages are owned by luigi, which keeps registration and
removal idempotent.

**Recognize `/help` in the core or keep a built-in help reply.** Rejected:
the core must stay application-neutral, and all menu, help and confirmation
wording belongs to operator configuration. The extension owns recognition and
the reply; the core handles only a generic extension-owned configured reply.

**Send `/help` through an account-control event or a separate durable help
workflow.** Rejected: `/help` never reads, computes or changes blocklist state,
and a durable outgoing reply would add queue state and retries beyond the
bounded best-effort behavior confirmations already use.

**Give each menu command its own ledger row or registration.** Rejected: one
`setMyCommands` call per language already replaces the complete list, so one
language-level ledger row registers and removes all three commands together
without a schema change.
