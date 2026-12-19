# Spec: source-page author profiles

Status: ready-for-agent

Amended by [priority-library-adoption](../priority-library-adoption/spec.md): avatar uploads use the official S3 SDK with a guarded transport adapter, and new runtime dependencies are expected. The custom SigV4 and zero-runtime-dependency decisions below are superseded.

Amended by ticket 05: `avatarStorage.credentials` in the JSON configuration is accepted for a private upload bucket and takes precedence over the environment variable fallback.

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0003](../../docs/adr/0003-listen-only-and-hosted-source-pages.md), [ADR-0008](../../docs/adr/0008-extension-contract.md), [ADR-0009](../../docs/adr/0009-single-user-service.md), [ADR-0018](../../docs/adr/0018-outbound-proxy-for-silo-traffic.md). The design decisions below also call for one new ADR and glossary entries during implementation.

## Problem Statement

The source page for an interaction currently renders the extension's internal author identity as the visible author name and shows no picture. A Telegram comment therefore appears as "Interaction from telegram:520334623" with a bare initial-less card, and a Mastodon interaction shows a handle where the person's display name belongs. Readers of the page cannot tell who interacted without decoding the identifier, and Webmention consumers cannot read an author photo from the `h-card`.

The identity is the right value for deciding whether an action belongs to the user, but it is an implementation key. The source page needs presentable author information supplied by each silo: display name, handle, profile link and avatar.

## Solution

Each interaction carries an author profile snapshot in addition to its author identity. The source page renders that profile as a microformats2 `h-card`, with `u-photo`, `p-name`, `p-nickname` and `u-url` where each value is available. When a silo cannot supply a profile, the page falls back to the existing identity text.

Mastodon supplies the interacting account's display name, handle, profile URL and avatar. Telegram supplies the commenter's name, username and profile URL, and retrieves the profile photo through the Bot API. Avatar bytes are validated by the core, uploaded to an operator-configured S3-compatible bucket through the official S3 SDK client routed over the guarded transport, and referenced through a public base URL that can be an EdgeOne cache in front of Cloudflare R2. The core owns storage and retry; extensions only fetch data through their injected HTTP client.

Profile data is a per-interaction snapshot. Changes to a name or avatar refresh the source page bytes and ETag but do not count as an edit for Webmention re-delivery. Avatar download and upload are decoupled from polling and delivery through a durable, retrying background queue.

## User Stories

### Reading a source page

1. As a reader of a Webmention source page, I want to see the interacting person's display name, so that I know who wrote, liked, boosted or replied without decoding an internal identifier.
2. As a reader, I want to see the person's handle, so that I can tell which account on which application they are.
3. As a reader, I want to see the person's avatar, so that the interaction looks like a person rather than a bare string.
4. As a reader, I want the person's name and avatar to link to their profile when the silo exposes a profile URL, so that I can visit the original account.
5. As a Webmention consumer, I want the author card to expose standard microformats2 properties (`u-photo`, `p-name`, `p-nickname`, `u-url`), so that my existing h-card parsing displays the author correctly.
6. As a reader, I want the page to omit the image when there is no usable avatar, so that the page never shows a broken image.
7. As a reader, I want a profile with no display name to fall back to its handle, so that a name is still visible.
8. As a reader, I want an interaction with no stored profile to fall back to its author identity, so that existing and incomplete interactions still identify their author.
9. As a reader, I want the page title and the deleted-interaction wording to use the display name, so that browser tabs and tombstone pages match the author card.
10. As a reader, I want the handle omitted when it equals the display name, so that the card does not repeat the same text.
11. As a site owner, I want silo-supplied names, handles, profile URLs and avatar descriptions to be text-escaped before rendering, so that no silo response can inject markup into a page `luigi` serves.

### Mastodon interactions

12. As a site owner, I want a Mastodon reply to show the replying account's display name, handle, profile URL and avatar, so that readers see the real person.
13. As a site owner, I want a Mastodon favourite or boost to show the actor account's profile, so that reactions identify the person who reacted.
14. As a site owner, I want an empty Mastodon display name to fall back to the account's handle, so that the card stays meaningful.
15. As a site owner, I want an unavailable or oversized Mastodon `avatar` to fall back to `avatar_static`, so that a static version of the picture still appears when one exists.
16. As a site owner, I want a Mastodon source page refetch to update that interaction's stored profile snapshot, so that a changed display name or avatar appears on the page.
17. As a site owner, I want Mastodon profile changes to refresh the page without re-sending the Webmention, so that a new avatar does not spam every receiver.

### Telegram interactions

18. As a site owner, I want a Telegram comment to show the commenter's first and last name instead of `telegram:<numeric id>`, so that the source page is readable.
19. As a site owner, I want the Telegram username shown as a handle and the `t.me` profile linked when a username exists, so that readers can reach the account.
20. As a site owner, I want the commenter's Telegram profile photo shown on the source page, so that Telegram interactions also carry an avatar.
21. As a site owner, I want Telegram's available photo sizes considered from largest to smallest and the largest valid one under the size ceiling chosen, so that the avatar is sharp within the limit.
22. As a site owner, I want a commenter without a username to show their full name without a profile link, so that the card stays complete.
23. As a site owner, I want a commenter with no name fields to fall back through the normal name rules to the author identity, so that no page has a blank author.
24. As a site owner, I want a Telegram `sender_chat` interaction to use the chat's title and username when supplied, and its downloadable chat photo when the Bot API provides one, so that channel-attributed comments also identify their source.
25. As a site owner, I want the bot token kept out of the rendered page, stored avatar descriptor, object URL, log entry and error message, so that publishing a source page cannot expose the credential.
26. As a site owner, I want Telegram profile photos fetched through the configured Bot API base, including a configurable local Bot API server, so that tests and self-hosted deployments work without contacting the public endpoint.
27. As a site owner, I want a Telegram photo lookup or download failure to leave the interaction recorded and delivered, with the avatar retried later, so that a profile-picture problem never blocks the comment's Webmention.

### Author profile snapshots

28. As a site owner, I want each interaction to store its own profile snapshot at the time it is observed, so that a later change to one interaction does not rewrite unrelated source pages.
29. As a site owner, I want a later observation of the same interaction to refresh its own snapshot, so that the permanent source URL reflects the latest profile data seen for that interaction.
30. As a site owner, I want profile fields excluded from the interaction's re-send hash, so that name, handle, profile URL and avatar changes never trigger Webmention delivery.
31. As a site owner, I want a profile-only change to update the stored interaction even when the re-send hash is unchanged, so that the source page shows the newer profile.
32. As a site owner, I want a profile change to produce a different ETag for the source page, so that conditional HTTP clients receive the updated bytes.
33. As a site owner, I want a later observation of an unchanged interaction to avoid re-uploading unchanged avatar bytes, so that repeated polling does not waste storage or bandwidth.
34. As a site owner, I want an interaction with an unchanged body but new avatar bytes to replace its pending avatar work, so that stale bytes are never published later.
35. As a site owner, I want a completed avatar upload from an older observation ignored after a newer observation superseded it, so that out-of-order work cannot overwrite the latest snapshot.
36. As a site owner, I want tombstones to keep the last stored author card but stop pending avatar work for that interaction, so that deleted interactions neither lose attribution nor upload new media.

### Configuration and startup

37. As a self-hoster, I want an optional top-level `avatarStorage` configuration with an S3-compatible endpoint, bucket, region, public base URL, key prefix and path-style switch, so that I can point `luigi` at Cloudflare R2 and publish through EdgeOne.
38. As a self-hoster, I want `endpoint`, `bucket` and `publicBaseUrl` required when `avatarStorage` is present, with defaults for `region` (`auto`), `keyPrefix` (`avatars/`) and `forcePathStyle` (`false`), so that the R2 setup is short and other S3-compatible services remain configurable.
39. As a self-hoster, I want `publicBaseUrl` to accept an EdgeOne origin with an optional path and reject credentials, query strings and fragments, so that generated avatar URLs stay stable and safe.
40. As a self-hoster, I want S3 credentials supplied either in `avatarStorage.credentials` or through `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and optional `AWS_SESSION_TOKEN`, so that a private upload bucket works with a config-file deployment or an environment-only deployment.
41. As a self-hoster, I want a missing or malformed `avatarStorage` setting or missing required credential environment variable to fail startup with a message naming the setting or variable, so that I can fix configuration before anything runs.
42. As a self-hoster, I want startup to accept a valid configuration without probing S3 connectivity, so that a temporary storage outage does not prevent the service from serving existing pages and polling.
43. As a self-hoster, I want the service to keep working when `avatarStorage` is omitted, with names, handles and profile links still shown and avatars omitted, so that upgrading requires no storage account.
44. As a self-hoster, I want no avatar download or upload attempted when avatar storage is not configured, so that an unused S3 setup causes no extra Bot API or Mastodon traffic.

### S3 upload and public objects

45. As a self-hoster, I want avatar uploads sent directly to R2's S3 endpoint while the rendered URL uses the configured EdgeOne `publicBaseUrl`, so that uploading and public caching are independent network paths.
46. As a self-hoster, I want the upload client to use the official S3 SDK for a single-object PUT, supporting AWS S3, R2, MinIO-style endpoints, optional session tokens and optional path-style addressing, so that signing and S3 compatibility come from a maintained implementation.
47. As a self-hoster, I want object keys derived from the validated image bytes' SHA-256 and extension under `keyPrefix`, so that identical avatars share one object and content changes produce new immutable URLs.
48. As a self-hoster, I want each uploaded object to carry its validated `Content-Type` and a long immutable `Cache-Control`, so that EdgeOne can cache it indefinitely without purges.
49. As a self-hoster, I want old avatar objects retained when a newer one is uploaded, so that permanent source pages never point at deleted media.
50. As a self-hoster, I want upload success to be any 2xx response, with S3 error details surfaced in logs without credentials, so that failures are diagnosable.

### Avatar acquisition and limits

51. As a site owner, I want the core to accept only JPEG, PNG, WebP and GIF verified from the image bytes, so that HTML, SVG or mislabeled content cannot enter the public bucket.
52. As a site owner, I want a single avatar limited to 1 MiB, so that one picture cannot consume unbounded bandwidth or storage.
53. As a site owner, I want an invalid or oversized image treated as permanently unavailable for that observation, with a warning log and no retry, so that retry capacity is reserved for transient failures.
54. As a self-hoster, I want the extension to download avatar bytes through its injected HTTP client during fetch, so that existing limits, redirects, timeouts, proxy routing and address guards apply without a second HTTP implementation inside extensions.
55. As a self-hoster, I want the normalized interaction to carry either downloaded avatar bytes or a small extension-owned retry descriptor containing no credentials, so that the pure normalization phase stays network-free.
56. As a self-hoster, I want the core to expose an optional extension operation for fetching an avatar later from a stored descriptor using the account's current credential, so that download failures can be retried after the poll has finished.
57. As a self-hoster, I want an extension that supplies no profile, no avatar or no deferred-avatar operation to remain valid, so that existing and third-party extensions keep working.

### Durable avatar retry

58. As a site owner, I want an interaction recorded and delivered immediately even while its avatar is still pending, so that media availability never delays Webmention delivery.
59. As a site owner, I want pending avatar bytes or a pending download descriptor persisted with the interaction, so that a restart does not lose an avatar that could still appear.
60. As a site owner, I want a background avatar loop to start with the service, wake for new work and retry due jobs with exponential backoff from five seconds up to thirty minutes, so that transient storage or silo failures recover without operator action.
61. As a site owner, I want retries to continue without an attempt cap, so that a long outage still heals when the dependency returns.
62. As a site owner, I want a deferred download to transition into an upload job after bytes arrive, reusing the same validation and S3 path, so that both failure points have one recovery mechanism.
63. As a site owner, I want a successful retry to write the avatar URL into the current interaction snapshot and refresh the source page ETag without re-sending the Webmention, so that delivery history stays stable.
64. As a site owner, I want retry failures, permanent discards and recoveries written to structured lifecycle logs, with no credentials or image bytes, so that I can diagnose avatars without changing the admin UI.
65. As a site owner, I want the admin interface to remain unchanged in this version, so that the existing views keep their current behavior and scope.

### Network routing

66. As a self-hoster, I want configured `outboundProxy` to carry S3 uploads as well as extension avatar downloads, so that a network that needs the proxy for Cloudflare can still store avatars.
67. As a self-hoster, I want Webmention delivery and own-site discovery to remain on the direct guarded client, so that proxy traffic stays limited to silo and operator-configured storage endpoints.
68. As a self-hoster, I want direct avatar storage requests, when no proxy is configured, to use the guarded network rules and cap response bytes, so that configured endpoints cannot be abused to reach arbitrary internal services beyond the existing policy.

### Upgrade and compatibility

69. As an existing `luigi` operator, I want the schema migration to run automatically and add nullable profile fields plus durable avatar jobs, so that upgrading needs no manual database work.
70. As an existing operator, I want old interactions with no stored profile to keep rendering their author identity, so that no source page breaks after the upgrade.
71. As an existing operator, I want old Telegram interactions left without backfill and new Telegram interactions to store names and avatars from then on, so that the historical data is not fabricated or guessed.
72. As an existing operator, I want Mastodon's existing interactions to gain profiles the next time their source page refetches them, so that live pages improve automatically.
73. As an operator, I want configuration examples, deployment documentation, the extension author guide, an ADR and glossary terms updated with the new settings and domain concepts, so that the implementation can be understood and operated without reading this conversation.

## Implementation Decisions

### Vocabulary

- **author identity** remains the extension's stable comparable key used for own-action detection, deduplication and matching. It is never the preferred visible author name.
- **author profile** is presentation data: optional display name, handle, profile URL and avatar. A profile is stored per interaction as a snapshot.
- A profile value missing from the extension falls back in the source page in this order: display name, handle, author identity. Profile fields remain absent in storage so a later observation can fill them.
- An **avatar descriptor** is a small extension-owned value that identifies work still to be done to obtain an image. It may hold a public URL or a silo-native user/file identifier; it must never hold a bearer credential, bot token or token-bearing download URL.
- An **avatar job** is a durable unit of pending avatar work for one interaction, in either the download state (descriptor present) or upload state (validated bytes present).

### Source page contract

- The author card remains `p-author h-card` inside the `h-entry`.
- With a usable avatar, it renders an image carrying `u-photo`, with an empty or omitted source producing no image element. A profile URL makes the display name a link carrying `u-url`; the handle is separate text carrying `p-nickname`. Without a profile URL the display name remains `p-name` text.
- Display name is trimmed and omitted when empty. Handle is omitted when equal to the visible name. A profile URL is used only when it is an absolute HTTP(S) URL from the silo.
- The page title and tombstone sentence use the same visible-name fallback. The source page still carries the exact target links and the existing h-entry properties.
- All profile strings are escaped as text or attribute values. No silo value becomes markup.
- The ETag remains a digest of the exact HTML bytes, so profile updates change it and conditional requests behave correctly.

### Extension contract

- Normalized interactions gain an optional author profile containing display name, handle, profile URL and avatar. The avatar is represented as either validated-candidate image data (bytes plus declared media type) already fetched during `fetchItems` or `fetchItem`, a retryable descriptor, or absent.
- `normalize` remains pure and synchronous: network work to obtain profile data or image bytes happens in fetch methods and is carried on the item into normalization.
- An optional deferred-avatar method on the extension takes the account identity/credential, the interaction's author identity and the stored descriptor, and returns image data or a permanent-unavailable outcome through the injected HTTP client. Thrown transport/rate-limit errors are retryable; permanent invalid or oversized images are discarded.
- Existing extensions without profile or deferred-avatar support remain valid and render their identity fallback.
- The core, not an extension, validates media type and size, hashes bytes, uploads objects, constructs public avatar URLs and stores snapshots.

### Shipped extensions

- Mastodon maps account display name, account handle, profile URL and `avatar`/`avatar_static` candidates for statuses and reaction actors. The handle is the familiar `@username@instance` form. It downloads the selected avatar through its injected fetch; on temporary download failure it supplies the public avatar URL as the descriptor so the core can ask the extension to retry later.
- Telegram maps a sender user's first/last name, username and `t.me` profile URL. It retrieves profile photos through the Bot API: list photos, choose candidate sizes from largest to smallest that fit the size policy, request the file path, then download the bytes from the configured API base. The descriptor is a user/chat identifier or file identifier and contains no token.
- Telegram `sender_chat` attribution uses the chat's title and username and its chat photo where the Bot API exposes a downloadable one; missing values follow the common fallback.
- Both extensions treat temporary photo/download failures as retryable descriptors. A missing photo, missing username or permanently invalid candidate leaves that field absent.
- Token-bearing Telegram URLs are never exposed to the core, storage, page, job table or logs.

### Persisted interaction snapshot

- An interaction record gains nullable author profile fields: display name, handle, profile URL and the final public avatar URL. Missing values mean fallback.
- Schema changes are append-only migrations. Both repository implementations support the new fields and avatar-job operations identically: store or replace the job for an interaction, list due jobs, record an attempt/backoff/error, and delete a completed or superseded job.
- The avatar job belongs to one interaction and one job per interaction is enough. It carries the mode, descriptor or validated bytes and media type, attempt count, last error, next attempt time and timestamps; deleting the interaction cascades to it.
- A new observation updates changed profile fields even when all re-send-hashed fields are unchanged. The re-send hash remains over the existing semantic fields and excludes every profile field, avatar URL and avatar job state. Profile-only updates never stage targets for redelivery.
- A changed avatar replaces any pending job for that interaction. Completion checks that the job still belongs to the current snapshot version; a stale completion is discarded and never writes an older avatar over a newer one.
- Tombstoning stops pending avatar work for that interaction. The last profile snapshot stays on the page.
- Older rows have absent profile fields and keep the identity fallback. There is no backfill of Telegram history; Mastodon refetch naturally fills its snapshot when next rendered.

### Avatar storage configuration and client

- The optional top-level `avatarStorage` has: required `endpoint`, `bucket`, `publicBaseUrl`; optional `region` defaulting to `auto`, `keyPrefix` defaulting to `avatars/`, and `forcePathStyle` defaulting to `false`.
- Endpoints and public base URLs are absolute HTTP(S) URLs; `publicBaseUrl` may include a path and rejects user info, query and fragment. Bucket and prefix are validated non-empty/path-safe settings. A present storage block requires credentials: `avatarStorage.credentials` with non-empty `accessKeyId`, `secretAccessKey` and optional `sessionToken` takes precedence when present; when that object is omitted or `null`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are required and `AWS_SESSION_TOKEN` is optional. Configuration errors name the setting or environment variable and never echo a credential value. No connectivity check happens at startup.
- With no storage block, the service performs no avatar work and omits avatars; profile text still renders. With a block, construction of the avatar store/client is a service responsibility; extensions never see storage settings.
- The S3 transport uses the official `@aws-sdk/client-s3` PutObject command with a custom request handler bridging to the guarded transport. The client is configured with the existing endpoint/region/credentials, optional session token, virtual-host or path-style addressing, content type, immutable `Cache-Control`, checksum behavior compatible with R2, and SDK retries disabled so the durable avatar job queue remains the single retry owner. 2xx counts as success; non-2xx SDK errors surface status/code/message without leaking credentials. The request handler keeps uploads on the same direct guarded or `outboundProxy` path as other operator-configured external traffic.
- Uploads use the configured R2/S3-compatible endpoint. Rendered avatar URLs use `publicBaseUrl` joined with `keyPrefix` and the content key. Object keys use the SHA-256 hex digest of validated bytes plus the extension matching the media type; identical bytes reuse the same key everywhere. Objects are immutable and never deleted by this feature.
- With `outboundProxy` configured, avatar download (through extension fetch) and S3 upload both use its CONNECT tunnel. Webmention delivery and own-site discovery remain on the direct guarded client. The S3 upload path also has bounded timeouts/response handling and does not follow a PUT into a GET.

### Avatar validation and retry

- Accepted media types are JPEG, PNG, WebP and GIF, determined by magic-byte inspection of the received bytes. The single-image ceiling is 1 MiB. The media type extension in the key corresponds to the validated type.
- Mastodon tries `avatar` then `avatar_static`; Telegram considers available sizes descending. A candidate that fails download transiently becomes a retry descriptor; a candidate that is missing, invalid or oversized is skipped. If no candidate is usable, the snapshot keeps its text profile and has no avatar, with a warning log.
- Recording an interaction never waits for an avatar network transfer. Validated bytes that are not yet uploaded become a pending upload job; a download failure becomes a pending download job. Polling, delivery, source-page rendering and HTTP responses continue with the best snapshot available.
- A dedicated background loop is started and stopped with the service. It wakes immediately for new work and scans persisted due jobs, so work resumes after restart. Failed attempts increase attempts and schedule exponential backoff from five seconds, doubling to a maximum of thirty minutes, with no attempt cap. A transient download success turns the job into an upload job; an upload success writes the avatar URL into the current interaction, deletes the job, and changes the next source-page render's bytes and ETag without redelivery.
- Permanent image-validation failures delete the job and warn. Jobs are skipped while their silo account is disabled or its credential cannot be decrypted; they remain persisted for later. A missing/deleted account or interaction removes the job through repository integrity.
- Job lifecycle events are structured log entries: enqueued, attempted, transient failure with next time, permanent discard, recovered. They exclude secrets, token-bearing URLs and raw bytes. Admin views and admin API shapes are unchanged.

### Documentation and decisions

- Add glossary entries for author identity, author profile and avatar job; clarify that the existing author identity is an internal matching key.
- Record one new ADR covering per-interaction profile snapshots, public S3-compatible avatar storage with content-addressed immutable objects, asynchronous durable avatar work and the no-resend rule for profile changes. It amends ADR-0008 (optional profile/deferred-avatar contract) and ADR-0018 (`outboundProxy` also carries operator-configured S3 uploads).
- Update configuration/deployment docs and the example configuration for R2 + EdgeOne: S3 endpoint, region `auto`, public base URL, credential environment variables, cache headers, public-read bucket/EdgeOne origin requirements and the fact that content-addressed URLs need no cache purge. Update the extension author guide for profile/avatar data and the optional deferred fetch operation.

## Testing Decisions

Good tests drive the public seams and assert observable behavior: rendered microformats HTML, stored records through the repository/pipeline, extension requests against local fake silo APIs, delivered Webmention requests, S3 wire requests and structured logs. They use independent expectations such as parsed microformats, literal profile strings, real SQLite reopen and a local HTTP server recording requests. They do not mock private helpers or assert internal implementation structure.

Approved seams:

1. **Source-page renderer.** Existing pure renderer seam, using the microformats parser. Verify avatar/name/handle/profile-link properties, fallback order, omitted empty values, no broken image, title/tombstone wording, escaping, and ETag changing when profile bytes change.
2. **Pipeline plus repository implementations.** Existing walkthrough/pipeline seam with both in-memory and SQLite repositories, including a real close/reopen durability test. Verify profile snapshots persist, profile-only changes update the page without staging target resends, re-send hash ignores profile fields, one interaction's change leaves another interaction's snapshot intact, old records fall back to identity, avatar jobs survive restart, and stale completions are discarded.
3. **Shipped extension seam.** Existing extension tests with local fake Mastodon and Telegram API servers and the real pipeline. Verify Mastodon statuses and reaction actors map display name/handle/profile URL and choose avatar then static fallback; Telegram selects legal photo sizes, handles missing user data, retryable download descriptors, and never exposes the bot token in output or errors; successful and failed retries use the account's current credential and injected fetch.
4. **Service wiring seam.** Existing `startService` tests with local servers and injected clock/sleep. Verify configuration parsing and startup errors, optional storage behavior, the real SDK-signed PUT reaching a fake S3 endpoint (including method/headers/body/path-style/session token and one HTTP attempt per durable job attempt), public URL formation against a fake EdgeOne-style base, durable retry loop and startup resumption, success updating the rendered page without redelivery, and proxy CONNECT routing for downloads/uploads while Webmention delivery stays direct. Trust the SDK's signing implementation; the fake server verifies the wire request and does not reimplement signature verification.

Prior art in the codebase: microformats assertions on rendered source pages, pipeline walkthroughs with scripted transports and fake extensions, repository parity/durability tests that reopen real SQLite files, extension tests that run a local fake Bot/Mastodon API, and service wiring tests with local HTTP servers and injected time.

## Out of Scope

- Showing author names, avatars or pending-avatar status in the admin UI or changing admin API shapes.
- Backfilling old Telegram interactions or recovering names from numeric Telegram ids.
- Deleting, garbage-collecting or rewriting old S3 objects; resizing, cropping, transcoding or optimizing images; animated-image handling beyond accepting a valid raster format.
- Provisioning R2 buckets, EdgeOne domains, IAM policies, public-read access or cache rules in code.
- Presigned or expiring avatar URLs, S3 multipart uploads, object listing, bucket APIs beyond single-object PUT, or a general-purpose S3 SDK.
- Profile data for owned posts (own posts have no source page), non-built-in silos beyond conforming to the updated optional extension contract, or changing author identity semantics.
- Triggering Webmention redelivery when only a profile field changes.

## Further Notes

- The cloud products stay deployment choices: the spec requires a SigV4-compatible S3 endpoint and a separately configurable public base URL, with R2 and EdgeOne as the motivating deployment rather than names known to the core.
- Runtime dependencies follow the [priority library adoption spec](../priority-library-adoption/spec.md): the official S3 SDK and the approved parsing/logging libraries are declared under `dependencies`.
- Avatar handling must never turn an optional visual improvement into a blocker for recording interactions or delivering Webmentions. This is the governing principle for every timeout, invalid image, missing bucket or unavailable silo path.
