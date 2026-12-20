# ADR-0019: Author profiles are snapshots and avatars live in immutable object storage

## Status

Accepted. Amends ADR-0008 (optional author profile and deferred-avatar
contract) and ADR-0018 (`outboundProxy` also carries operator-configured S3
uploads).

Amended by ADR-0021: the latest profile belongs to an author record, avatar
work is author-level, and pre-release data is fresh rather than migrated from
per-interaction snapshots.

Amended by ADR-0023: author identity is used for author records, blocklist
matching, deduplication and other identity comparisons rather than own-action
detection, and the connected author's avatar follows the ordinary resolution
path.

Amended by ADR-0028: the rule that avatar-storage credentials come only from
the environment is one instance of the general deployment-secret rule.

## Context

A source page used to show only the extension's internal author identity, so a
reader saw `telegram:<id>` or a bare handle and no picture. The identity is
still the right value for own-action detection, deduplication and matching, and
must keep that role. Presentable author data — display name, handle, profile
link, avatar — comes from each silo and changes over time.

Images add three problems the text-only pipeline did not have. They are larger
than a silo API response, so fetching them during a poll or a delivery attempt
would let an optional picture block recording and notifying an interaction.
They need somewhere public to live, reachable by receivers in another network
than the upload endpoint. And a changed picture must not look like an edit to
Webmention consumers, who would otherwise be re-notified on every avatar
change.

## Decision

### Profiles are per-interaction snapshots

Each interaction stores its own author profile fields: display name, handle,
profile URL and final public avatar URL, with an avatar snapshot version and an
optional pending avatar job. A later observation of that interaction replaces
its profile fields even when the semantic re-send hash is unchanged; another
interaction's snapshot is untouched. The re-send hash covers only kind, author
identity, body, silo URL, publication time and links. A profile-only or avatar
change updates the stored record and therefore the rendered source-page bytes
and ETag, and never stages a target for Webmention redelivery.

Old rows have no profile fields and render the author identity as before. There
is no backfill of Telegram history; a silo that refetches its source items
improves its live pages on the next refetch.

The source page keeps `p-author h-card` inside the `h-entry` and renders
standard microformats2 properties: `u-photo` when an avatar URL exists,
`p-name`, a `p-nickname` for the handle when it differs from the visible name,
and a `u-url` link around both the avatar and the name when the profile URL is
an absolute HTTP(S) URL. Without a valid profile URL the avatar and name stay
unlinked. The visible name falls back from display name to handle to author identity, and
the page title and tombstone wording use the same fallback. Silo strings are
escaped as text or attribute values.

### Avatars are validated by the core and stored content-addressed

Extensions may return candidate image bytes downloaded during their fetch
phase, or a small credential-free retry descriptor. Extensions perform no
avatar network work unless the injected context's `avatarsEnabled` flag is true,
which the core sets only when avatar storage is configured; the text profile is
supplied either way. The core, never the extension, accepts only JPEG, PNG, WebP
or GIF verified by magic bytes and at most 1 MiB in size, rejects larger or
unsupported images, computes SHA-256 over the exact bytes, and owns hashing,
storage, public URL formation and snapshot writes.

Uploads use the official `@aws-sdk/client-s3` client's single-object
`PutObject` command through a guarded transport adapter. That keeps signing,
session tokens and virtual-host or path-style addressing in a maintained SDK
while the existing URL scheme, address-guard or proxy tunnel, redirect refusal
and response-ceiling rules still apply. SDK retries are disabled so the durable
avatar job queue is the single retry owner. Objects are keyed
`<keyPrefix><sha256>.<extension>` in the configured bucket and set the validated
`Content-Type` plus `Cache-Control: public, max-age=31536000, immutable`. A 2xx
response is success. Old objects are never deleted or rewritten.

### The upload endpoint and the public URL are independent

Configuration has two URLs. `avatarStorage.endpoint` is the S3-compatible
upload endpoint and `avatarStorage.publicBaseUrl` is the origin and optional
path rendered in source pages. The motivating deployment uploads directly to
Cloudflare R2's S3 endpoint and publishes through an EdgeOne cache in front of
the bucket. Content-addressed immutable URLs mean a changed image gets a new URL
and no cache purge is ever needed; the old URL keeps serving the old bytes.
Credentials come only from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and an
optional `AWS_SESSION_TOKEN`, never from the JSON configuration file. Startup
validates the settings and never probes storage connectivity. Omitting
`avatarStorage` disables avatars, including every avatar download or photo
lookup in an extension, while profile text still renders.

### Avatar work is a durable asynchronous job

One interaction has at most one pending avatar job, in one of two states.
A **download** job persists a credential-free descriptor; a background worker
later asks the extension's optional `fetchAvatar` operation for bytes using the
account's current decrypted credential. A **upload** job persists already
validated bytes and media type. A successful download transitions the same job
in place to upload. Failed attempts increase the attempt count and schedule
exponential backoff from five seconds to a maximum of thirty minutes, with no
attempt cap; transient failures, permanent invalid-image discards and recoveries
are structured log events without credentials or image bytes.

The worker wakes for new work, scans persisted due jobs at startup, and stops
with the service. Jobs pause while their silo account is disabled or its
credential cannot be decrypted. A newer observation or a tombstone replaces or
deletes pending work and advances the interaction's avatar snapshot version, so
a completion from an older snapshot is discarded. An upload completion writes
the public URL into the still-current interaction, deletes the job, and changes
the next render's bytes and ETag without redelivery. Recording an interaction
and delivering its Webmention never wait for avatar download or upload.

## Consequences

The core stays silo-agnostic: it knows an optional profile shape, candidate
bytes and a retry descriptor, and never an application name or API. Extensions
that supply no profile or no deferred-avatar operation remain valid and render
their identity fallback.

Storage is an optional operator-configured dependency. A storage outage or a
broken silo photo path leaves pages readable with their text profile and the
job pending for later; it cannot block polling or delivery. Operators must
provide public-read access for the bucket or its cache origin, since `luigi`
only issues single-object PUTs and never bucket or lifecycle APIs.

The cost is an extra schema version for profile fields and avatar jobs, a
second credential source in the environment, and two URLs to configure. These
are bounded, optional, and testable without naming a vendor in the core.

## Alternatives considered

**Store avatar bytes in SQLite and serve them from the listener.** That puts
large binaries in the database and couples public image traffic to the
operator's listener and network policy; receivers on the public internet may
not reach it, and the source-page host would carry image bandwidth.

**Generate presigned or expiring URLs.** Permanent source pages must keep
working, and Webmention receivers may refetch them long after publication.
Content-addressed immutable objects are stable and cacheable without signing.

**Fetch avatars synchronously during delivery or render.** A slow or failing
image host would then delay the Webmention or the page response, and the job
state would exist only in memory. Both paths stay independent of the durable
queue.

**Retry with a custom SigV4 signer and no SDK.** Signing and S3 compatibility
are subtle; the official SDK with disabled internal retries and an injected
guarded request handler gives the same network policy without reimplementing
signing.
