# ADR-0031: Telegram authors can query their Webmention blocklist status

## Status

Accepted. Amends ADR-0027 by adding the read-only `/webmention_status`
private-chat command and its required configured text, and extends the menu to
four commands. Amends ADR-0008 with a read-only account-status stream event and
an optional extension write-back.

Amended by ADR-0047: a hidden `/start` command replies with the configured
`helpText`, ignores trailing text, and is never part of the managed menu. The
managed menu stays the four ordered commands described below.

## Context

Telegram authors can turn Webmentions for their future comments off with
`/webmention_off`, restore them with `/webmention_on`, and read operator-written
help text with `/help`. They have no way to ask whether their comments are
currently producing Webmentions. That state can change without a confirmation
they saw: an operator can add or remove an entry through the Blocklist page,
API or CLI, another connected bot can process the same author's command, or a
confirmation send can fail while the committed state stays authoritative.

The disabled state for Telegram is the author's extension-wide `telegram:*`
entry in the account blocklist. Per-channel entries alone never make the
account-wide state disabled. The account blocklist stays the only state and
policy, so a status query must read that state without adding another
preference or cache.

## Decision

### A fixed read-only status command

The fixed private-chat token is `/webmention_status`. It follows the same
eligibility and token grammar as the other commands: a newly sent,
non-forwarded private `message` from a real non-bot Telegram user, exactly one
token after trimming surrounding whitespace and splitting on whitespace,
matching `/webmention_status` ASCII case-insensitively, optionally followed
immediately by this bot's own `@<botusername>` suffix case-insensitively.
Every language uses the same token. Invalid text, wrong suffixes, extra
tokens, punctuation, abbreviations, hyphen spellings, translated verbs,
edited messages, forwarded copies, group messages and channel posts stay
silent as control input and follow their existing paths. A recognized status
command never becomes an ordinary interaction or silo post.

The command reads the sender's canonical author identity (`telegram:<numeric
user id>`) from `from.id` and reads only that author's extension-wide entry
for the polling extension. It is disabled only when the exact reserved `*`
entry exists. A per-channel entry for the same author alone reports enabled,
matching `/webmention_off` and `/webmention_on`'s account-wide transitions;
entries for other authors, other identities and other extensions never affect
the answer. The same author's entry is shared across every Telegram bot
connection and every tracked channel of this instance, so a query through any
connected bot reports that one extension-wide state. The command works before
the author's first comment, when the author is enabled or disabled, and for
every eligible real user including an operator.

`/webmention_status` is read-only. It never adds, removes or rewrites a
blocklist entry, never creates or updates an interaction, source page, target,
author, avatar job or delivery, and never sends a Webmention. It logs no
`account blocklist control applied` or `account control event applied` event.

### Status is read at its ordered stream position

The Telegram fetch stream carries each eligible status request as a new
`{ kind: 'account-status', request }` entry at its ascending `update_id`
position. The request carries only the sender's canonical `authorIdentity` and
an extension-owned opaque `replyRef`, such as the reply chat and language; the
core never interprets the reference. The entry is not an ordinary item and
never increments the poll's fetched, created or suppressed counts.

The core consumes the stream in order. A status query observes the state left
by earlier commands in the same batch and never the effect of later commands.
It does not change the state seen by later comments or commands, so existing
ordering of items, transitions and replies is unchanged. The core reads the
exact extension-wide entry through the blocklist service, computes `enabled` or
`disabled`, logs metadata-only `account status event read` with the account,
extension, author identity, status and `<extensionId>:*` scope, and asks the
extension to write the reply. If the repository read fails, the error
propagates before the cursor is saved: no reply is written, the update stays
unconsumed, and the whole batch retries on a later poll.

Although the request that motivated this decision named Telegram, the ordered
event kind and optional write-back are generic extension-contract additions.
ADR-0008 keeps blocklist state and policy in the core, so the core must compute
the status; the extension receives only the computed `enabled` or `disabled`
value and keeps all command syntax, wording and Bot API shapes.

### The extension owns the configured status reply

The core calls the extension's optional
`writeAccountStatusReply(ctx, identity, request, status, credential)` with the
original request and the computed status. The Telegram extension selects the
reply text from the same language block used by the other commands:
`replies.webmentionStatusDisabled` for `disabled` and
`replies.webmentionStatusEnabled` for `enabled`. Language comes from the
eligible message's `from.language_code`, lowercased and reduced to its primary
subtag before `-` or `_`, with `default` for a missing, unconfigured or
unrecognized value. It is read fresh for every command and never stored on the
author.

The extension sends exactly one plain-text private `sendMessage` to the
sender: only `chat_id` and `text`, with no `parse_mode`, reply quoting,
`reply_markup`, interpolation or generated prefix or suffix. Configured text is
preserved verbatim, including newlines and surrounding characters. No default
wording exists in code.

A reply send failure through a network error, rate limit or Bot API error is
caught and logged as the token-redacted warning `Telegram status reply failed`
with the author identity and `status`; the update is consumed, later batch
elements continue, and there is no automatic retry. Repeating the command makes
a fresh attempt. An extension without `writeAccountStatusReply` is warned and
the event is consumed; a thrown write-back is caught with metadata only so the
poll and later elements continue. Structured logs never contain raw private
text, configured status reply text, the opaque reply reference or the bot
token. No durable outgoing-message queue is introduced.

### Configuration and menu gain the fourth command

Every configured language block in `extensions.telegram.commandMessages`
requires `menuDescriptions.webmentionStatus` (3–256 characters) and two more
replies under `replies`: `webmentionStatusDisabled` and
`webmentionStatusEnabled`. Both replies must contain at least one
non-whitespace character and fit Telegram's 4096-character limit, stored and
sent verbatim like the existing replies. A missing, blank, wrong-typed,
unknown or overlong value fails startup naming the complete setting path,
including the language code and field. Each configured block remains
all-or-nothing; there is no built-in or cross-language fallback. Existing
configurations must add all three fields per block before starting this
version; otherwise the first missing field fails startup and names its complete
path, for example
`extensions.telegram.commandMessages.zh.replies.webmentionStatusDisabled`.

The managed private-chat menu for every configured language now has four
ordered commands: `webmention_off`, `webmention_on`, `webmention_status`, then
`help`, with each block's corresponding descriptions. Registration, overwrite
and retired-language cleanup keep the existing per-language `setMyCommands`
and `deleteMyCommands` ownership; one call still carries the complete list, so
no new ledger row or per-command registration is introduced. Updating an
existing deployment reasserts the four-entry list on restart or reconnect.

## Consequences

Authors can discover and check their current account-wide state before or
after changing it, even when the state came from an operator or another bot
connection. The answer follows the same extension-wide rule as the two
state-changing commands and never withdraws, replays or backfills anything.

Adding the command is a breaking configuration change: every language block
must add one menu description and two status replies or startup fails naming
the exact field. The managed private menu changes from three entries to four,
and operator help text in existing configurations should mention
`/webmention_status`; shipped examples do. The extension contract gains one
read-only ordered stream event kind and optional write-back; extensions that
never emit it remain valid.

## Alternatives considered

**Reuse the four existing confirmation replies for status.** Rejected: those
strings describe a transition (`now disabled`, `already disabled`), so the
operator could not word a stable status answer. A dedicated pair keeps
transition confirmations and current-state replies explicit and localizable.

**Let the Telegram extension read the blocklist directly.** Rejected: ADR-0008
keeps blocklist state and policy in the core. The extension emits a status
request and receives the computed status back for wording and delivery, just
as it does for transitions.

**Treat any Telegram blocklist entry, including per-channel rows, as disabled.**
Rejected: ADR-0027 defines only the extension-wide `telegram:*` entry as the
account-wide disabled state. Reporting a channel-only row as disabled would
contradict `/webmention_off` and `/webmention_on`, and the private chat has no
channel to narrow the answer to.

**Carry status through the configured-reply (help) event.** Rejected: a help
event never touches blocklist state and the core performs no read for it. A
status event needs an authoritative ordered read so it reflects earlier
commands in the same batch and operator changes committed before the poll.

**Cache the state on the author or retain it from confirmations.** Rejected:
the blocklist can change through the admin page, API, CLI or another bot
connection without this extension observing a reply. Reading the single
authoritative entry at the query's stream position avoids stale answers and
any second state.

**Retry failed status sends automatically or queue them durably.** Rejected:
status replies are courtesy reads with the same best-effort semantics as
confirmations and help. The update is consumed once and repeating the command
provides a fresh attempt without an outgoing-message outbox.
