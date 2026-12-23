# ADR-0038: Telegram history import through an external MTProto exporter

## Status

Accepted. Supersedes ADR-0036. Amended by ADR-0039: version 2 changes the typed
peer ids and gives all effective Telegram sender kinds shared author keys;
the exporter architecture and import responsibilities remain.

## Context

The Telegram Bot API has no history request for bots, and luigi's Telegram extension sees only updates delivered while its bot is polling. ADR-0036 chose an operator-initiated import of a Telegram Desktop JSON export to recover missing direct comments. Runtime verification later showed that the Desktop view omits the original channel-post id and public usernames, and that Bot API channel-authored comments carry a placeholder `from` user. Reconstructing luigi's stable keys from that export therefore requires account-specific resolution, while the live author rule has a separate attribution defect tracked in issue #52.

A logged-in Telegram user account using MTProto can read the original channel posts, their linked discussion group, automatic-forward roots, direct and nested replies, effective senders, profile data and avatars. The `gotd/td` library supplies the protocol, authorization and the raw message model needed for that export. Keeping the login and MTProto dependency in an operator-run exporter makes the data source explicit and leaves the luigi service on its ordinary bot polling path.

## Decision

### One import source and three responsibilities

Telegram history import consumes one format: the versioned `telegram-history-bundle/v2` ZIP produced by a separate Telegram history exporter (ADR-0039). The Telegram Desktop JSON import contract is removed. The supported path has three responsibilities:

1. **Telegram history exporter.** An operator-run Go CLI authenticates a Telegram exporter account, reads one selected channel and its linked discussion group, and writes a complete bundle. It emits Telegram facts and never luigi ids, targets or delivery state.
2. **Telegram extension.** The extension validates and converts a bundle into the same `Fetched<TelegramItem>` values used by live polling. The existing classification and normalization rules decide what is a silo post, a direct comment or an ignored message.
3. **Core import seam.** The generic offline import creates or updates observations through the ordinary observation path. It applies blocklist admission, author records, source pages, targets and delivery, and leaves the polling cursor, last-polled time and loss windows unchanged.

The exporter is a separate Go module and binary, `telegram-history-exporter`, under this repository, built directly on `gotd/td`. It is released and run independently from the Node runtime and the luigi Docker image. Its manifest schema and fixtures live under `contracts/telegram-history-bundle/v2`; its operator documentation is `tools/telegram-history-exporter/README.md`.

### Exporter account, credentials and session

A **Telegram exporter account** is an external user account used only by the exporter. It is distinct from the luigi user and from every silo account; the connected Telegram bot remains the silo account that receives live updates. The bundle contains the exporter account's identity for audit and stays independent of any bot. At import the operator explicitly selects the existing connected Telegram silo account.

The exporter takes its own application credentials from the environment; the repository and binary embed none. Login supports QR and phone-code flows, including two-factor authentication. It keeps its own session and never reads `gotd/cli` configuration or session state. A run without `--session` logs in inside the process and keeps the session in memory. An explicitly named session file is written outside luigi's data directory and outside the repository, protected by a passphrase-derived key; the passphrase reaches the exporter through a no-echo prompt or environment variable, never a command argument. `logout` revokes the remote login and removes the local session file. Sessions, auth keys, access hashes, phone numbers and credentials never enter a bundle or its logs.

### Channel selection and export scope

An export run covers one broadcast channel. Public channels can be named with `@username` or a public `t.me/<username>` link. When no channel is supplied, the operator chooses from the exporter account's joined broadcast channels; this list includes public and private channels. The first version accepts no raw channel-id or invite-link selector and never joins a channel. Once a channel is selected, the exporter obtains its linked discussion group from Telegram's channel metadata.

The default range covers the selected channel's currently visible history. Optional inclusive bounds select original channel posts by send time or original channel-post message id, with time and id bounds combining as an intersection. A selected post contributes its complete current comment thread regardless of individual comment timestamps. Only channel posts with at least one message in that thread are exported. Messages in the linked group outside those threads, reactions, service events, media bytes and already-deleted messages stay outside the bundle.

### Bundle contract

The bundle is one ZIP archive. Its root contains `manifest.json`; avatar images live under `avatars/<sha256>.<ext>`. Manifest timestamps are Unix seconds. A peer is its typed raw MTProto id (`user:<raw id>`, `chat:<raw basic group id>`, `channel:megagroup:<raw id>` or `channel:broadcast:<raw id>`), together with its current title, optional username and other presentation facts. The extension owns conversion to Bot API dialog ids and to luigi author identities and silo item ids.

The manifest carries:

- format and schema version, export time, exporter version and exporter account;
- the selected channel, its linked discussion group and the requested range;
- actual coverage bounds and the completeness result for that range;
- an `authors` table keyed by typed id, containing effective sender facts, username, bot flag and avatar state;
- original channel posts with their current body or caption and entities;
- threads binding each selected original channel post to the automatic-forward root in the discussion group, with their messages, effective sender, immediate reply target, thread root, send and edit times, content and a media-presence/type marker.

Channel-post ids and discussion-group message ids remain in their own namespaces. An automatic-forward root comes from Telegram's native comment-thread relation; a user-forwarded copy never becomes a root. The bundle preserves both direct comments and nested replies and lets the Telegram extension apply the existing classification.

Each distinct effective sender appearing in the selected threads has an avatar state: `available`, `none` or `unavailable`. The exporter requests the current portrait for users and chats, chooses the largest static image accepted by luigi's avatar contract, and stores `available` bytes by content hash. Animated profile photos use an available static image. Per-author absence or failure is recorded and does not prevent a historically complete bundle. Import updates an existing avatar only for `available`; `none` and `unavailable` preserve it. Text profile fields merge into existing author records without clearing fields absent from the bundle.

### Completeness, repeat runs and safety

A bundle is a complete visible snapshot of its declared range. Success is written atomically only after every page of the selected channel and discussion threads has been read; a failure, flood wait, permission gap or interruption leaves no final bundle. Every run creates an independent snapshot. Incremental deltas, resumable partial bundles and export cursors are absent from the bundle contract. A snapshot records only what Telegram made visible; missing items never imply deletion or tombstone behavior.

The archive is untrusted input. Limits are 64 MiB compressed upload, 64 MiB uncompressed manifest, 64 MiB total avatar bytes, 1 MiB per avatar and at most 10,000 entries. Absolute paths, symbolic links, duplicate paths and unexpected entries are rejected. Exceeding an export budget fails the run and asks the operator to narrow the post range.

### Import behaviour

The Admin and CLI entry points remain the `/api/telegram-imports` resource from issue #42 and its `commits` subresource. The Admin area is at the top of the Interactions page; the CLI is `luigi telegram import <bundle.zip> [--account <id>] [--yes]`. The request body is an `application/zip` bundle bound to an existing connected Telegram silo account: one connected account is the default, and several require an Admin selection or `--account`. Creation returns a `201` preview whose parsed snapshot and avatar bytes live in process memory for ten minutes; commit revalidates current state, returns `409` on a repeated commit and unknown or expired previews return `404`. A malformed or incomplete bundle returns `400`, an unsupported media type returns `415`, and oversized input or expansion returns `413`.

Import updates existing `(siloAccountId, siloItemId)` interactions while remaining create-only for identity: it adds no provenance field or UI marker and absence from a bundle never deletes or tombstones a record. An observed existing interaction follows the ordinary poll rules for classification, public visibility, content and link edits and target re-notification; blocklist admission applies only to new observations, and an operator tombstone is never resurrected. Author profile text and available avatars follow the preservation rules above, and a re-import with no difference performs no write.

Preview runs the import's observation path without writes or delivery. Commit re-runs it against current state and then runs one ordinary delivery pass over every target due at that moment, matching polling. Failure leaves already-written interactions and queued targets durable for a retry. The shared summary reports `outcomes` (new, updated, unchanged, ignored, not-public and blocklisted refusals, silo posts, source pages, targets and requeued targets) and `bundle` facts (messages, threads, recognized channel posts, direct comments, automatic forward roots, nested replies, requested and actual range, avatar availability). The bundle facts can overlap outcome counts.

The live Telegram author rule still prefers `message.sender_chat` when present and falls back to `message.from`. A later history import follows the same effective-sender rule when it observes that item again, so a previously misattributed interaction can be updated from the corrected bundle.

## Consequences

The bundle supplies exact original channel-post ids, linked-group identities, usernames, effective senders and avatars without inferring them from a Desktop export. Keeping exporter code and user sessions outside luigi limits the runtime's credential surface while adding a separately built Go tool and a user-login step for operators.

Telegram Desktop JSON import and its bot-side channel-post resolution are no longer supported contracts. ADR-0036 is superseded while its verification of the linked-group message shape remains useful evidence. Issue #42 and the operator documentation describe this bundle contract; the Telegram Desktop input, identifier-deferred clauses and request format it replaced are gone.
