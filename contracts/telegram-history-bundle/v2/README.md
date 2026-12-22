# Telegram history bundle v2 contract

This directory is the shared, language-neutral contract corpus for
`telegram-history-bundle/v2` (ticket #65, spec #64, ADR-0039, which amends the
bundle format of ADR-0038). Version 2 replaces the v1 contract; v1 bundles are
not accepted and have no parallel reader.
It defines the ZIP bundle that the independent Go Telegram history exporter
writes and the TypeScript Telegram importer reads. Both future producer and
consumer tests consume these same files; neither side owns a private dialect.

The corpus is synthetic and secret-free. All ids, usernames and message
contents are invented, and no session, access hash, phone number or real author
detail appears anywhere.

## Layout

| Path | Purpose |
| --- | --- |
| `manifest.schema.json` | Draft 2020-12 JSON Schema for the root `manifest.json` shape |
| `corpus.json` | Index of valid fixtures and invalid cases, with language-neutral expectation codes |
| `valid/<name>/manifest.json` | The readable manifest; byte-identical to the ZIP's root `manifest.json` |
| `valid/<name>/bundle.zip` | The complete valid ZIP artifact, including referenced avatar files |
| `valid/<name>/expected.json` | Expected classification, identities and presentation outcomes |
| `invalid/<name>.zip` | One deliberately malformed or inconsistent bundle per invalid case |

`corpus.json` paths are relative to this directory. A consumer should iterate
`valid[]` and `invalid[]` instead of hard-coding file names.

## Valid fixtures

| Name | What it pins down |
| --- | --- |
| `complete-public-channel` | Two public original channel posts (`401`, `402`) whose discussion automatic-forward roots are different ids (`70`, `80`); direct comments, nested replies, `user:`, `channel:broadcast:`, `channel:megagroup:` and `chat:` (basic group) effective senders, a bot sender, rich `entities` and `captionEntities` including a `text_link` after an astral emoji, a media-only comment with empty body, an edited comment, a `caption` whose caption-derived link must appear in the normalized comment, and all three avatar states. Two authors share identical PNG bytes under one `avatars/<sha256>.png` entry; the other available avatars cover JPEG, WebP and GIF. The requested range is unbounded. |
| `bounded-private-channel` | A bounded requested range (`since`, `until`, `minPostId`, `maxPostId`) and inclusive coverage; a private channel and private discussion without usernames, so every permalink uses `https://t.me/c/<raw-id>/<message-id>`; profile fields with display name only; `none` and `unavailable` avatars; no avatar files in the ZIP. |
| `empty-complete-snapshot` | A valid complete snapshot with no linked discussion (`discussion: null`), no posts, no threads, no authors and an empty archive besides `manifest.json`. It pins the explicit empty-range representation. |

`expected.json` is described under [Expected outcomes](#expected-outcomes).

## Manifest contract

The root entry is `manifest.json`, UTF-8 JSON without a BOM. `manifest.schema.json`
enforces the closed object shapes and primitive types. The rules below are
normative and are checked against every valid fixture by
`src/extensions/telegram-history-bundle/contract.test.ts`.

### Format, identity and timestamps

- `format` is exactly `"telegram-history-bundle"` and `version` is exactly the
  integer `2`. A v2 reader accepts only version 2 and rejects version 1 and
  every other version as `unsupported-version`.
- Every timestamp is Unix **seconds** (integer). `exportedAt` is when the
  snapshot completed; `date`, `editedAt`, `range` bounds and coverage use the
  same unit.
- All ids are positive JSON-safe integers (`1..9007199254740991`) in Telegram's
  raw MTProto namespace. They are never Bot API dialog ids and never luigi ids.
- A raw channel id in `channel:megagroup:<raw channel id>` or
  `channel:broadcast:<raw channel id>` is at most `9006199254740991`
  (`9007199254740991 - 1000000000000`), so its Bot API dialog id
  `-(1000000000000 + raw id)` stays a JSON-safe integer. `user:` and `chat:`
  keep the full `1..9007199254740991` raw range: a `chat:` dialog id `-raw id`
  is safe for every positive safe raw id.
- A typed peer id is a string with exactly one of four forms:
  `user:<raw user id>`, `chat:<raw basic group id>`,
  `channel:megagroup:<raw channel id>` and
  `channel:broadcast:<raw channel id>`. Examples: `user:510000001`,
  `chat:2000000003`, `channel:megagroup:2000000002`,
  `channel:broadcast:2000000001`. A bare `channel:<id>` is invalid, as are
  other misplaced subtype tokens.
- `exporterAccount` is `{ "peer": "user:<raw id>", "title"?, "username"? }`
  and `channel` is `{ "peer": "channel:broadcast:<raw id>", "title"?,
  "username"? }`. `discussion` is `{ "peer": "channel:megagroup:<raw id>",
  "title"?, "username"? }` or `null` when the channel has no linked group; a
  channel's linked discussion group is always a megagroup `PeerChannel`.
  Titles are non-empty trimmed text; `username` is the public Telegram username
  without a leading `@`. An absent field means Telegram supplied no value.

### `authors`: raw effective senders

`authors` is an object keyed by typed peer id. Its key set is exactly the set of
distinct `senderRef` values used by messages in `threads`, including the
automatic-forward root. An author entry carries:

- `title`: required non-empty trimmed user display name or channel/chat title;
- `username`: optional public username without `@`;
- `isBot`: optional boolean, allowed only on `user:<id>` author entries; the
  JSON Schema and reference validator both reject it on `channel:megagroup:`,
  `channel:broadcast:` and `chat:` entries;
- `avatar`: one of the three states below.

The JSON Schema applies a different closed author shape per typed-id kind:
user authors allow `isBot`; channel and basic-group chat authors do not. Missing or
blank author `title` is rejected by both the schema and the reference
validator.

`available` avatars carry `mediaType`, lowercase hex `sha256`, byte `size` and
archive `path`. The only accepted media types are `image/jpeg`, `image/png`,
`image/webp` and `image/gif`; their path extensions are `jpg`, `png`, `webp` and
`gif`. `path` must be exactly `avatars/<sha256>.<ext>`, and `1 <= size <= 1048576`.
The file's actual SHA-256, byte length and magic-byte media type must equal the
declared values. Identical bytes across authors share one hash, one path and one
archive entry. `none` and `unavailable` are presence-only states with no other
fields; they preserve any existing avatar and never erase one.

### `range`: requested bounds and actual coverage

`range.requested` always has `since`, `until`, `minPostId` and `maxPostId`.
`null` means unbounded; the other values are inclusive bounds on original
channel posts. `range.coverage` always has `complete`, `oldestPostId`,
`newestPostId`, `oldestPostAt` and `newestPostAt`.

- A v2 bundle is acceptable only when `complete` is `true`; the JSON Schema
  fixes it to `true` and the reference validator reports
  `incomplete-coverage` for any other value.
- Every exported post lies inside every non-null requested bound.
- With no posts, all four coverage bounds are `null`.
- With posts, the bounds are the exact extremes of `posts`: smallest and largest
  original post id, earliest and latest post `date`.

### `posts`: original channel posts

`posts` is sorted by ascending original post id. Each post has `id`, `date` and
optional `editedAt`, `text`, `caption`, `entities`, `captionEntities`, `media`.

### `threads`: automatic-forward root, comments and replies

Each exported post has exactly one thread, and each thread names one exported
post: `threads` is sorted by ascending `postId`; `postId` and `rootMessageId`
are unique; no discussion message appears in two threads.

`threads[].messages` includes the **automatic-forward root as its first
(lowest-id) message**, followed by every comment in ascending discussion-group
id order. Ids in `posts[].id` belong to the channel namespace; ids in
`threads[].messages[].id`, `rootMessageId` and reply fields belong to the
linked discussion-group namespace. The two namespaces never substitute for one
another: `postId` and `rootMessageId` may differ and a fixture deliberately
makes them differ.

Every message has:

- `id`: discussion-group message id;
- `senderRef`: typed peer id of the **effective** sender. `user`, `chat`,
  `channel:megagroup` and `channel:broadcast` senders are first-class; no Bot
  API placeholder user exists here;
- `replyToMessageId`: the immediate native parent in the same thread, or `null`
  for the automatic-forward root;
- `threadRootMessageId`: equal to the enclosing thread's `rootMessageId` for
  every message, including the root;
- `date` and optional `editedAt` (`editedAt >= date`);
- optional content facts: `text`, or `caption`, optional `entities` (for
  `text`) or `captionEntities` (for `caption`), and optional `media: { type }`.

`text` and `caption` are mutually exclusive and omitted when empty. Entity
`offset` and `length` are UTF-16 code-unit offsets into the associated string,
matching Telegram and JavaScript string slicing; the emoji-bearing fixture pins
this down for UTF-8 Go producers. `offset + length` must fit the string.
`text_link` requires a non-empty `url`; every other entity type omits `url`.
`media.type` is a lowercase marker such as `photo`, `video` or `document`; a
comment with a media marker and no text or caption is a valid media-only
comment with an empty body. Rich text is described by the facts, not by
pre-rendered HTML.

Classification is derived from reply structure, never from content:

- a thread message whose `id === rootMessageId` is the automatic-forward root;
  it produces no observation item;
- a non-root message with `replyToMessageId === rootMessageId` is a **direct
  comment** (`in-reply-to`);
- a non-root message whose immediate parent is another discussion message is a
  **nested reply** and classifies as nothing;
- the root must be sent by `channel:broadcast:<channel raw id>`, has a `null`
  reply target, and every other message must reply to an existing earlier
  message in the same thread.

Only channel posts with at least one comment are exported, so a thread has the
root plus at least one comment. Unrelated discussion messages, service events,
reactions and deleted messages are absent by contract.

### Content and media facts

Posts and messages use the same optional content fields. `media` records only
presence and a type marker; media bytes are never archived. `editedAt` records
the current edit time. For a caption, only `captionEntities` applies; for text
only `entities` applies.

## Archive contract

A bundle is a standard ZIP archive containing exactly:

1. one `manifest.json` at the archive root, and
2. one `avatars/<sha256>.<ext>` file for every distinct `available` avatar path
   referenced by `authors`.

There are no directory entries, unreferenced avatar files or other entries.
Entry names are UTF-8, use `/`, and have no absolute prefix, drive prefix,
backslash, empty segment, NUL or `..` segment. Duplicate names, symbolic links,
other non-regular entries, encrypted entries and unreadable archives are
rejected. Stored and deflated entries are both ordinary ZIP; the checked-in
artifacts use stored entries, sorted names and a fixed 1980-01-01 timestamp so
their bytes are reproducible on every platform. Deflate (method 8) is
supported, including streaming archives with general-purpose bit 3 set: the
local header may carry zero CRC and sizes, the trailing data descriptor and
central directory carry the true values. The contract test accepts a deflated
data-descriptor archive in Go `archive/zip` layout. The CRC-32 declared by the
central directory is recomputed over the uncompressed bytes and must match; a
mismatch is the `archive-crc-mismatch` violation.

Budgets, checked by the importer before any write: compressed upload at most
64 MiB, uncompressed manifest at most 64 MiB, total avatar bytes at most
64 MiB, each avatar at most 1 MiB and at most 10,000 entries. Over-budget input
is the `413` case; structurally malformed, incomplete, inconsistent or
hash-mismatched input is the `400` case. The checked-in invalid corpus covers
`400` contract violations; budget limits are tested by the adapter with
generated inputs rather than large checked-in archives.

## Expected outcomes

Each `valid/<name>/expected.json` is language-neutral JSON. `publishedAt` is
Unix seconds; convert it to a `Date` by multiplying by 1000. `siloItemId`,
`authorIdentity`, `authorNativeId`, `channelKey`, links and presentation values
use the existing luigi Telegram rules from `src/extensions/telegram.ts`.

```jsonc
{
  "fixture": "complete-public-channel",
  "counts": {
    "channelPosts": 2, "threads": 2, "threadMessages": 14,
    "automaticForwardRoots": 2, "directComments": 10, "nestedReplies": 2,
    "ignoredMessages": 4, "authors": 8,
    "avatarStates": { "available": 5, "none": 2, "unavailable": 1 },
    "avatarFiles": 4
  },
  "observations": [
    // one entry per channel post and per thread message, grouped per thread
  ],
  "authors": [
    // one entry per authors key, sorted by typedId
  ]
}
```

`counts.ignoredMessages` is the number of thread messages that yield no record
(`automaticForwardRoots + nestedReplies`). `counts.avatarFiles` is the number
of distinct available-avatar paths, after duplicate-byte sharing.

An `observations[]` entry has:

- `source: "channel-post"` with `postId`, `classification: "silo-post"`,
  `siloItemId: "channel-post:<channel dialog id>:<post id>"` and `normalized`;
- `source: "thread-message"` with `postId`, `messageId`, `senderRef` and
  `authorIdentity` always; the automatic-forward root adds
  `classification: null, ignoredReason: "automatic-forward-root"`; a nested
  reply adds `classification: null, ignoredReason: "nested-reply"`; a direct
  comment adds `classification: "in-reply-to"`,
  `siloItemId: "comment:<discussion dialog id>:<message id>"` and `normalized`.

`normalized` mirrors the existing normalized item with `publishedAt` in Unix
seconds and `authorProfile.avatar` represented as metadata
`{ state: "available", mediaType, sha256, size, path }` when the author has
available bytes; it is absent for `none`/`unavailable`. Its `links` are in the
existing order and keep the existing roles: `reply-to` for the original
channel-post URL, then in-body links from the subject post, then from the
message's `text`/`entities` or `caption`/`captionEntities`, deduplicated by URL.
For a Bot API message the manifest's `captionEntities` field becomes
`caption_entities`; the main fixture's caption comment therefore includes its
caption-derived in-body link.

An `authors[]` entry has `typedId`, `authorIdentity`, `authorNativeId`,
`profile` (text profile fields only) and `avatar`:

- `available` → `{ state: "available", action: "set-from-bundle", mediaType,
  sha256, size, path }`;
- `none` / `unavailable` → `{ state, action: "preserve-existing" }`.

`profile` shows exactly which text fields the bundle supplies. Import merges
them field by field into an existing author without clearing absent fields;
each field is used as-is for a new author.

### Identity conversion used by expected outcomes

Given raw id `r`, every typed peer converts to one Bot API dialog id and the
same typed author native id used by live observation. `authorIdentity` is
`telegram:` plus that native id; there are no legacy numeric native-id aliases.

- `user:<r>`: Bot API dialog id `r`; author native id `private:<r>`; author
  identity `telegram:private:<r>`. For example `user:510000001` becomes
  dialog id `510000001`, native id `private:510000001` and identity
  `telegram:private:510000001`.
- `chat:<r>` (basic group): Bot API dialog id `-r`; author native id
  `group:<dialog id>`; author identity `telegram:group:<dialog id>`. For
  example `chat:2000000003` becomes dialog id `-2000000003`, native id
  `group:-2000000003` and identity `telegram:group:-2000000003`.
- `channel:megagroup:<r>`: Bot API dialog id `-(1000000000000 + r)`; author
  native id `supergroup:<dialog id>`; author identity
  `telegram:supergroup:<dialog id>`. For example
  `channel:megagroup:2000000002` becomes dialog id `-1002000000002`, native
  id `supergroup:-1002000000002` and identity
  `telegram:supergroup:-1002000000002`.
- `channel:broadcast:<r>`: Bot API dialog id `-(1000000000000 + r)`; author
  native id `channel:<dialog id>`; author identity
  `telegram:channel:<dialog id>`. For example
  `channel:broadcast:2000000001` becomes dialog id `-1002000000001`, native
  id `channel:-1002000000001` and identity
  `telegram:channel:-1002000000001`.

Every effective sender of a recorded direct comment receives a shared author.
Channel posts and automatic-forward roots keep their attribution identities
without creating a shared author of their own. A missing effective sender
keeps `telegram:unknown` with no author native id.

Every comment's `channelKey` is `channel:<channel dialog id>`, never the
discussion group's id. Permalinks use `https://t.me/<username>/<message id>`
when the peer has a username and `https://t.me/c/<raw id>/<message id>`
otherwise.

## Invalid cases and violation codes

`corpus.json` `invalid[]` entries carry `name`, `bundle`, `base`, `category`,
`violation`, `expectedStatus` and an English `description`. `category` is one
of `version`, `completeness`, `references`, `hashes` or `archive`.
`violation` is a stable lower-kebab contract code; a rejecting validator should
report that code among its reasons:

| Category | Cases and violation codes |
| --- | --- |
| `version` | `unsupported-version` (version 1 or a future version), `unsupported-format`, `manifest-schema-invalid` (version is a string) |
| `completeness` | `incomplete-coverage`, `coverage-bounds-mismatch`, `post-outside-requested-range`, `post-without-thread` |
| `references` | `dangling-author-reference`, `unreferenced-author`, `manifest-schema-invalid` (author missing title; `isBot` on a channel author; bare `channel:<id>`; malformed id; misplaced subtype token; invalid top-level peer kind; raw channel id above the `9006199254740991` dialog-id bound), `dangling-reply-reference`, `reply-target-not-earlier`, `thread-root-mismatch`, `dangling-post-reference`, `missing-automatic-forward-root`, `root-sender-not-channel` |
| `hashes` | `avatar-content-hash-mismatch`, `avatar-path-mismatch`, `avatar-size-mismatch`, `avatar-media-type-mismatch`, `avatar-unsupported-bytes` |
| `archive` | `archive-missing-manifest`, `archive-missing-root-manifest`, `archive-unexpected-entry`, `archive-unreferenced-avatar`, `archive-missing-avatar`, `archive-duplicate-entry`, `archive-unsafe-path`, `archive-symlink-entry`, `archive-crc-mismatch`, `manifest-malformed-json`, `manifest-schema-invalid`, `archive-malformed` |

All checked-in invalid cases expect the importer's malformed/incomplete `400`
outcome. A case may violate more than one rule as a consequence of its primary
defect; the named `violation` is the contract rule it is designed to pin down.

## Regenerating and checking

`manifest.json` and `expected.json` files are maintained as readable JSON
sources. The ZIPs are rendered deterministically from them and the synthetic
avatar byte recipes in
`src/extensions/telegram-history-bundle/render-corpus.ts`:

```text
node src/extensions/telegram-history-bundle/build-fixtures.ts
node src/extensions/telegram-history-bundle/build-fixtures.ts --check
node --test src/extensions/telegram-history-bundle/contract.test.ts
```

The contract test checks the index, byte-for-byte artifact determinism, archive
and manifest validity, content-addressing, the expected outcomes against the
existing pure Telegram classification/normalization/author-presentation
rules, corpus coverage facts, every invalid case's violation code and the
schema's closed-object shape. It also compiles the JSON Schema with Ajv and
checks, for every valid and manifest-bearing invalid fixture, that schema-only
acceptance agrees with the reference validator's structural verdict. It
imports no production import code.
