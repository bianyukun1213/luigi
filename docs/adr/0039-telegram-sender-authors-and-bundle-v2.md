# ADR-0039: Telegram chat senders as shared authors and history bundle v2

## Status

Accepted. Amends ADR-0021's Telegram native-id rule and ADR-0038's bundle
format. The contract and implementation changes are separate follow-up work.

Amended by ADR-0040: the connected bot's silo-account identity is its canonical
author identity, `telegram:private:<bot user id>`.

## Context

The v1 history bundle calls a peer `user`, `chat:supergroup` or `channel`, with
a `chat:basic` variant for the two kinds of group. Those labels mix MTProto peer
classes with Bot API chat-type names: supergroups are `PeerChannel`, and
`megagroup` and `broadcast` distinguish the two `PeerChannel` forms.

After issue #52, a Telegram comment's effective sender is its `sender_chat`
when present and its `from` user otherwise. Channel and group sender identities
therefore show their real title and handle, but Telegram assigns an author
native id only to users. A channel-authored or anonymously sent comment gets a
source page from its own profile snapshot and gets no shared author, avatar
work or author refresh. The exporter already supplies the facts needed for
those authors; the missing piece is a stable key and the matching extension
support.

The two layers have different consumers. The history bundle transports raw
Telegram facts, while luigi needs a stable key for a shared author and its
refresh operation.

## Decision

### Keep MTProto peer types in the bundle

Version 2 of `telegram-history-bundle` uses raw positive MTProto ids and these
typed peer ids:

| Telegram peer | Typed peer id |
| --- | --- |
| `PeerUser` | `user:<raw user id>` |
| `PeerChat` | `chat:<raw basic group id>` |
| `PeerChannel` with `megagroup` | `channel:megagroup:<raw channel id>` |
| `PeerChannel` with `broadcast` | `channel:broadcast:<raw channel id>` |

A bare `channel:<id>` is invalid. The exporter must classify every
`PeerChannel` from Telegram's `megagroup` or `broadcast` metadata; an absent
or ambiguous classification fails the export.

The bundle `format` remains `telegram-history-bundle` and its integer `version`
is `2`. A v2 reader accepts only version 2 and rejects version 1 as
unsupported. Version 2 replaces the v1 contract in this repository; there is
no parallel v1 reader.

The top-level peer facts use one `peer` string and keep their presentation
fields:

- `exporterAccount`: `{ "peer": "user:<raw id>", "title", "username"? }`
- `channel`: `{ "peer": "channel:broadcast:<raw id>", "title", "username"? }`
- `discussion`: `{ "peer": "channel:megagroup:<raw id>", "title", "username"? }`
  or `null`

`authors` is keyed by the same typed peer ids, and every `senderRef` uses them.
The automatic-forward root refers to the selected broadcast channel. Author
entries keep the v1 presentation fields: required `title`, optional `username`
and `avatar`, plus `isBot` on `user:` entries only.

### Give every effective sender a luigi author key

The Telegram extension converts a typed peer id to a Bot API dialog id and then
to these stable author keys:

| Typed peer id | Dialog id | `authorNativeId` | `authorIdentity` |
| --- | ---: | --- | --- |
| `user:<r>` | `r` | `private:<r>` | `telegram:private:<r>` |
| `chat:<r>` | `-r` | `group:-<r>` | `telegram:group:-<r>` |
| `channel:megagroup:<r>` | `-(1000000000000 + r)` | `supergroup:-(1000000000000 + r)` | `telegram:supergroup:-(1000000000000 + r)` |
| `channel:broadcast:<r>` | `-(1000000000000 + r)` | `channel:-(1000000000000 + r)` | `telegram:channel:-(1000000000000 + r)` |

`authorIdentity` is `telegram:` followed by `authorNativeId` for all four kinds.
Live observation, history import and author refresh produce the same values.
The connected bot's silo-account identity stays `telegram:<bot user id>`.
A channel post's own identity stays `telegram:channel:<dialog id>`. An item
without a valid effective sender keeps the `telegram:unknown` fallback and gets
no shared author.

### Shared authors, avatars and refresh

Every effective sender of an admitted direct comment is a shared author,
including users and bots, basic groups, supergroups (including anonymous
administrators) and broadcast channels. Author records still arise only when
an interaction is recorded. A channel post, automatic-forward root, nested
reply or unrecorded message creates no author by itself.

Available avatar bytes in a history bundle and live avatar candidates fetched
through `getChat` follow the ordinary author avatar job, upload and live-page
fan-out. All four kinds participate in automatic and manual author refresh:

- A `private:` key uses its positive user id with `getChat`, requires the
  returned `type` to be `private`, takes user names and username, and keeps the
  existing `photo` then `getUserProfilePhotos` avatar fallback.
- `group:`, `supergroup:` and `channel:` use their negative dialog id with
  `getChat`, require the returned id and `type` to agree with the key, and take
  `title`, `username` and `ChatFullInfo.photo`. A missing photo preserves the
  last uploaded avatar.
- A mismatched returned id or type is a retryable 502 error. A definitive
  missing chat, deactivated account or removal of the bot marks the author
  `unavailable`, preserves its last snapshots and stops automatic refresh and
  avatar retries. A later successful observation clears that mark and manual
  refresh remains available. Rate limits and server failures keep the ordinary
  backoff retry.

Telegram's self-service blocklist commands also use the sender's
`telegram:private:<user id>` identity so their entries match comments by that
user.

### Fresh data

The database migration path does not preserve earlier Telegram author native
ids, backfill channel or group authors, repair old interactions, or alias old
author identities. Existing deployments start with fresh data and import v2
bundles. Old v1 bundles are rejected.

## Consequences

The core author model needs no Telegram-specific change: an extension supplies
a non-empty native id and the ordinary author, refresh and avatar paths apply.
The Telegram extension gains one effective-sender key rule for live, history
and refresh paths, and the exporter and both contract implementations adopt the
four-valued typed peer grammar. Titles, usernames, avatars and blocklist
behaviour keep their existing sources and presentation.

Using native MTProto peer types in the exporter keeps Telegram's raw facts
distinct from luigi's author keys. Using Bot API chat types in luigi gives the
four shared-author kinds one uniform, self-describing identity form.
