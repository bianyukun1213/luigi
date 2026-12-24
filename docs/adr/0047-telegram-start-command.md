# ADR-0047: Telegram `/start` replies with the configured help text

## Status

Accepted. Amends ADR-0027 and ADR-0031 by adding the hidden read-only
`/start` private-chat command. `/start` replies with the same configured
`helpText` as `/help`, ignores any trailing text, and is never registered in
the managed Telegram command menu. It adds no configuration and no extension
contract event. Amends ADR-0008 only to record that `/start` reuses the
existing configured-reply stream entry with `replyKind` `help`; the contract
shape is unchanged.

## Context

Telegram clients send `/start` as the first message when a user opens a bot
through its Start button or a `t.me` deep link. A user who has never seen the
bot's replies has no reason to know `/help` exists, so the first message gets
no reply or becomes an unrecognized private message. Operators already
configure one localized `helpText` per language block for `/help`, and the
first message deserves that same answer.

`/start` is special in two ways. Telegram shows it as a client affordance
independent of the bot's `setMyCommands` list, and deep links send it with a
trailing payload (`/start <payload>`) whose content Telegram defines and luigi
has no use for. The existing managed menu, its four ordered commands and the
required per-command descriptions are an accepted operator contract. Adding
`/start` to the menu would require a fifth description in every language block
and would change a menu that operators and tests already rely on. A hidden
command keeps that contract while covering the first message.

## Decision

### `/start` is a hidden private-chat command that behaves as `/help`

`/start` follows the same eligibility rules as the other commands: a newly
sent, non-forwarded private `message` from a real, non-bot Telegram user whose
text has at least one token. Its first whitespace-separated token matches
`/start` ASCII case-insensitively, optionally followed immediately by this
bot's own `@<botusername>` suffix matched case-insensitively; the suffix lookup
remains lazy and memoized exactly as for the menu commands. Every token after
the first is ignored, whatever its content: `/start`, `/start abc`,
`/start a b`, `/start` followed by newlines and arbitrary text, and
`/start@my_bot payload` all are the same command. The trim-and-split token
boundary is unchanged, so `/startfoo`, `/start_extra`, `/start-foo`, `/start!`,
`foo /start`, an empty suffix, a wrong bot suffix and a translated or
abbreviated spelling stay ordinary invalid private text. `/help` and every
other command keep the single-token grammar they had. Edited messages,
forwarded copies, bot senders, group messages, channel posts and non-message
updates stay ineligible exactly as before.

A recognized `/start` produces the same `configured-reply` stream entry as
`/help`: the sender's canonical author identity, the opaque reply reference
carrying the chat and language, and `replyKind` `help`. The core consumes it at
its ascending update position without counting it as an item, reading or
writing blocklist state, or recording an interaction. The extension's
`writeConfiguredReply` selects the same language block from
`from.language_code` and sends the selected `helpText` verbatim as one plain
`sendMessage` with only `chat_id` and `text`. Send failures, retries and log
redaction keep the `/help` semantics: the update is consumed, a failure is
logged as the token-redacted help reply warning, later batch elements continue,
and repeating `/start` makes a fresh attempt. No new event kind, write-back
method or core behavior is introduced.

### The menu and configuration are unchanged

`setMyCommands` still sends exactly the four ordered menu commands
`webmention_off`, `webmention_on`, `webmention_status`, then `help`, with the
same descriptions as before. `/start` never appears in menu registration or in
the durable menu ledger, and a bot without a username still registers the same
menu. `extensions.telegram.commandMessages` gains no field:
`menuDescriptions.help` remains the `/help` menu description, and `helpText`
is the reply body for both `/help` and `/start`. Existing configurations load
unchanged. Shipped example `helpText` values in `luigi.config.example.json`
(and the matching demo default in `src/extensions/example-settings.ts`) name
`/start` beside `/help`; operator-supplied text stays untouched and is never
rewritten.

### The recognized vocabulary is the menu vocabulary plus hidden commands

The extension's menu table `TELEGRAM_COMMANDS` stays the four managed menu
commands and remains the sole source for `setMyCommands` and the required
menu-description keys. A `TELEGRAM_HIDDEN_COMMANDS` table declares `/start`
with the `help` verb and the permission to ignore trailing text, and
`TELEGRAM_RECOGNIZED_COMMANDS` concatenates the menu commands with the hidden
ones for recognition and `@username` suffix detection. Only the hidden entries
accept text after the first token, so future hidden commands can state their
own trailing-text rule without widening `/help` or the state-changing commands.

## Consequences

A first-time user's `/start` gets the operator-configured help reply in their
Telegram language, including when they arrive from a deep link with a payload.
Existing deployments need no configuration change, no menu refresh and no
migration; the managed menu remains the same four clickable commands. The
command grammar gains one documented exception: trailing text is ignored for
`/start` only. The extension contract, core pipeline, database schema and
menu ledger gain nothing.

Recognizing `/start` makes the first-message experience depend on the
operator's `helpText` being helpful on its own; the shipped example mentions
`/start`, while existing operator text may not. That is accepted because reply
wording belongs to operator configuration.

## Alternatives considered

**Register `/start` in the managed menu with a fifth description.** Rejected:
the menu is an accepted four-command contract, and every language block would
need a new required description (or a fallback rule) for a command Telegram
already presents as its own Start button.

**Give `/start` a separate welcome text or its own reply kind.** Rejected: the
requirement is the same effect as `/help`, and a second operator string would
only duplicate the help body or let the two diverge.

**Require `/start` to be a single token like `/help`.** Rejected: a `t.me`
deep link sends `/start <payload>`, and a first-time visitor arriving that way
would receive silence. Ignoring trailing text costs one rule and has no
semantic risk because the payload is unused.

**Interpret the deep-link payload.** Rejected: luigi has no deep-link landing
pages, and any meaning would become a new public command grammar and state to
maintain.

**Keep `/start` silent and rely on the user typing `/help`.** Rejected: the
first message a Telegram user sends is `/start`, and a bot that ignores it
teaches the user that it is unresponsive.
