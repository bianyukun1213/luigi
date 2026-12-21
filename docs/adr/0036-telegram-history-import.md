# ADR-0036: Telegram history import from Desktop JSON exports

## Status

Superseded by ADR-0038.

## Context

The Telegram Bot API has no history request for bots, and luigi's Telegram
extension only sees updates delivered while the bot is polling. An operator
who wants older direct comments on tracked channel posts imported needs a
separate path. Reading history through an MTProto user account would require a
phone number and session credentials and exposes that account to additional
risk. A local Bot API server adds no history methods. Telegram Desktop can
export a single chat as JSON, including channel posts and comments.

## Decision

History import is an explicit, operator-initiated offline operation; Telegram
keeps its live polling. The input is a single-chat Telegram Desktop JSON export
of the linked discussion group. A Telegram import module turns the export into
the same `Fetched<TelegramItem>` shape live polling produces. Classification
matches live polling: channel posts are silo-post context, only direct comments
on the channel post become `in-reply-to` interactions, nested replies and other
messages are ignored, media-only direct comments produce empty-body
interactions, and reactions are excluded.

The core seam is generic. `Pipeline` extracts the per-item observation and
recording path shared by `recordPoll` and source page refresh, then exposes
`importObservedItems` for a batch of already-observed extension items. Import
never changes the account cursor, last polled time or loss windows. Repository
and schema changes are not part of this import; imported interactions use the
ordinary model. Import is create-only: missing interactions are recorded,
existing interactions are skipped, repeated imports are idempotent, and
exported text never overwrites a live snapshot. Blocklist admission, target
computation, source page minting, author records and delivery reuse their
normal rules. After confirmation, delivery runs normally; there is no
record-only mode. No provenance field or UI marker distinguishes imported
interactions; the import response and logs carry the summary.

Import binds to an existing connected Telegram silo account. With multiple
Telegram accounts the operator selects one explicitly; the CLI takes
`--account`, and a single Telegram account is the default. Exported channel and
discussion identifiers that cannot be mapped to that account fail the preview.
The Admin Interactions page has an import area at the top with account and file
selection, preview and confirmation. The CLI command is
`luigi telegram import <file> [--account <id>]`. Both call the admin JSON API.
Preview reports total messages, recognised channel posts, candidate direct
comments, already recorded items to skip, ignored items, blocklisted items and
targets to create, counting new work only. Preview is an estimate; confirming
revalidates against current state before writing. The pending preview lives in
memory and expires.

The browser and CLI submit the raw Telegram JSON export; the server parses it
in the Telegram import module. The import route has its own 64 MiB body limit
and answers 413 above it. Multipart upload and streaming parsing are deferred.
The Admin JSON API exposes an import as a `/api/telegram-imports` resource:
creating one holds the preview in memory, and creating a `commits` subresource
performs the write.

## Verified from a real export

A Telegram Desktop single-chat export of the linked discussion group
(`type: "public_supergroup"`, top-level numeric `id`, `messages`) confirms the
later parts of the mapping and exposes details the importer must handle:

- The channel post appears in the discussion-group export as a message whose
  `from_id` is `channel<channel id>` and whose `forwarded_from_id` names the
  same channel. A channel-authored comment also has a `channel<id>` sender, so
  a channel sender alone does not identify a channel post. Direct comments use
  `reply_to_message_id` equal to the group message `id` of that channel post;
  a reply to another comment is nested.
- User authors use `from_id: "user<id>"`; messages carry `date_unixtime` and
  optional `edited`/`edited_unixtime`. `text` may be a string or an array of
  strings and typed objects such as `link`; `text_entities` carries the same
  plain and link pieces. A direct comment with only a photo, sticker, video,
  voice message or file has an empty `text` and remains a candidate.
- Service messages (`type: "service"`, such as `create_channel`) are ignored.
  The sample contains no channel `username` and no separate original
  channel-post message id: the channel-post row carries the discussion-group
  message id. Authors' handles, profile URLs and avatars are also absent from
  the message rows.

The exporter's numeric group and channel ids still need to be mapped to the
Bot API chat ids used by the connected account's live `siloItemId` and links:
the sample's positive ids are internal ids, while Bot API supergroup/channel
ids carry the negative `-100` prefix. The channel-post URL and the original
channel-post id likewise cannot be assumed from the sample; they must be
resolved from known account/channel data or verified against a live account
before the import relies on them for deduplication or syndication-mapping
targets. Imported author snapshots start with the export's display name and
native id; handle, profile URL and avatar may remain absent until a later
author refresh observes them.

## Consequences

Telegram export knowledge, identifier mapping and preview statistics stay in
the Telegram module, leaving the core with one small generic import seam.
History import works offline without Bot API credentials. It sees only the
exported snapshot: deleted messages are absent, edited messages carry the text
present at export time, and an existing live-observed interaction is never
rewritten by a later import. The sample export verified the field shapes above;
the mapping from its internal chat/channel ids and group message ids to the
connected account's live Bot API ids and links remains an implementation
verification step.
