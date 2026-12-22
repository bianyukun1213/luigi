# Admin JSON API design contract

This is the accepted resource contract for the administration surface, as
implemented. The Admin pages authenticate with the administration cookie and
run native browser ES modules that call these resources; the CLI sends the
same requests with `Authorization: Bearer`. ADR-0035 records the architectural
decision.

All paths are under the configured admin root, use the existing admin cookie
or bearer authentication, and carry the existing error envelope
`{"statusCode", "error", "message"}` (schema failures may add `code` and
`validation`). Single resources are returned as resource objects; collections
are `{"items": [...]}` plus the metadata listed below. Standard statuses are
used, with `Location` on creations. Filtering uses query parameters; the first
version has no pagination. Legacy RPC paths, HTML form actions and
compatibility aliases are removed.

## Resources

### Service and extensions

- `GET /api/health` -> `{"status":"ok"}`.
- `GET /api/extensions` -> `{"items": [Extension, ...]}`. Each extension has
  `id`, `displayName` and its declared `credentialFlow`.
- `GET /api/extensions/{extensionId}` -> `Extension`; an unknown id answers
  `404`.

### Silo accounts and authorization flows

- `GET /api/silo-accounts` -> `{"items": [SiloAccount, ...]}`.
- `GET /api/silo-accounts/{accountId}` -> `SiloAccount`; an unknown id answers
  `404`. The account resource includes `id`, `extensionId`, `identity`,
  `connected`, `createdAt`, optional poll and delivery facts, `disabledAt`,
  `disabledReason`, `credentialError` and `lossWindows`.
- `POST /api/silo-accounts` with `{"extensionId", "credential"}` -> `201` with
  `Location` for a new account, `200` for reconnecting an existing account;
  the body is the account resource. Blank fields answer `400`; an unregistered
  extension answers `404`.
- `DELETE /api/silo-accounts/{accountId}/credential` -> `204`. The account
  record remains and is reported as disconnected. An unknown account answers
  `404`.
- `POST /api/authorization-flows` with `{"extensionId"}` -> `201` with
  `Location` and the flow resource (`id`, `extensionId`, `status`, `state`,
  `redirectUri`, `authorizationUrl`, and optional `account` and `error`). An
  extension without a redirect credential flow answers `400`; an unregistered
  extension answers `404`.
- `GET /api/authorization-flows/{flowId}` -> the flow resource; `status` is
  `pending`, `completed` or `failed`. An unknown flow answers `404`.

### Authors

Authors are addressed by their server-issued resource id. The old reference
lookup by native id, identity or handle and the old `extension` query alias
are removed.

- `GET /api/authors?extensionId={id}` -> `{"items": [Author, ...]}` in
  deterministic `(extensionId, authorNativeId)` order. The optional
  `extensionId` filter is trimmed; a blank filter answers `400` with
  `extensionId must be a non-empty string`.
- `GET /api/authors/{authorId}` -> `Author`; an unknown id answers `404`.
- `POST /api/authors/{authorId}/refreshes` with an empty body -> `200` with
  the refresh result (`ok`, `outcome`, `trigger`, `extensionId`, `authorId`,
  `authorNativeId`, `authorIdentity`, `updatedPages`, `profileChanged`,
  `avatar`, `reason`) and the updated `author`. Every recorded author answers
  `200`, including an unavailable or source-page-less author whose result has
  `ok: false` and a `reason`; an unknown author id answers `404`.

Each author resource has `id`, `extensionId`, `authorNativeId`,
`authorIdentity`, `displayName`, `handle`, `profileUrl`, `avatarUrl`,
`avatarVersion`, `refresh` (`state`, `lastAttemptAt`, `lastSuccessAt`,
`nextDueAt`, `consecutiveFailures`, `lastError`, `unavailableAt`), `createdAt`
and `updatedAt`. Optional values are `null` when absent.

Telegram author native ids use the four typed forms `private:<user id>`,
`group:<dialog id>`, `supergroup:<dialog id>` and `channel:<dialog id>`; the
matching author identity is `telegram:` plus that native id. Older bare numeric
Telegram native ids are not aliases.

Telegram author refresh looks up every typed kind with `getChat`: `private:`
uses the positive user id and the user photo fallback, while `group:`,
`supergroup:` and `channel:` use the negative dialog id, require the returned
chat id and type to match the key, map title and optional username, and use
only the returned chat photo. A mismatch or malformed answer is a retryable
failure that writes no profile fields; a definitive missing chat, deactivated
account or bot removal marks the author unavailable, and a later successful
observation or manual refresh clears the mark and resumes the schedule.

### Interactions, source pages and targets

- `GET /api/interactions?scope=default|all` ->
  `{"items": [InteractionSummary, ...], "scope": "..."}`. Absent `scope`
  means `default` (interactions with at least one target); `all` also lists
  targetless and gone interactions. Any other value, a repeated `scope`, an
  unexpected query key or a non-string shape answers `400`.
- `GET /api/interactions/{interactionId}` -> interaction detail embedding its
  read-only `sourcePage` and `targets` resources (`sourcePage` is `null` when
  none exists); an unknown id answers `404`.
- `GET /api/examined-interactions` -> `{"items": [ExaminedInteraction, ...]}`.
- `DELETE /api/source-pages/{pageId}` -> `200` with the updated source page
  resource: `id`, `interactionId`, `opaqueId`, `state` (`tombstone`),
  `tombstoneCause` (`operator`), `localPath`, `publicUrl`, `createdAt` and
  `updatedAt`. Every historical target is queued for redelivery with endpoint
  rediscovery. Repeated DELETE of an existing tombstone is idempotent `200`
  and queues nothing further. Targetless and gone interactions have no
  source-page resource, so their detail view offers no tombstone action and a
  direct request answers `404`.
- `POST /api/targets/{targetId}/resends` with an empty body -> `200` with the
  target resource after the immediate delivery attempt; `404` for an unknown
  target and `409` for a non-resendable delivery state. Resends are accepted
  for `failed`, `error` and `sent` targets and withheld for `skipped` and
  `unsent` targets. The target resource includes its delivery `state`,
  `attempts`, timestamps, `endpoint`, `statusCode`, `statusUrl`, `lastReason`,
  `lastError`, `reasonText`, `resendable` and `resendLabel`.

### Blocklist entries

- `GET /api/blocklist-entries?scope={scope}` ->
  `{"items": [BlocklistEntry, ...]}`; each entry has `scope`, `extensionId`,
  `channelKey`, `authorIdentity`, `createdAt`.
- `POST /api/blocklist-entries` with `{"scope", "authorIdentity"}` -> `201` with
  `Location` for a new entry, `200` with the existing entry when it already
  exists. Validation errors and an unregistered extension answer `400` and
  write nothing.
- Entry address:
  `/api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}`, with
  each path segment URL-encoded.
- `DELETE` that address -> `204` when removed, `404` when absent. The CLI maps
  the `404` to its existing "no blocklist entry" output with exit code 0.

### Syndication mappings and own sites

- `GET /api/syndication-mappings` ->
  `{"items": [SyndicationMapping, ...], "activeCount": N, "lastDiscoveryAt": ISO|null}`.
  Each mapping has `id`, `siloCopyUrl`, `ownSiteUrl`, `manual`, `discovered`,
  the derived `active` boolean, `createdAt` and `updatedAt`.
- `POST /api/syndication-mappings/imports` with the mapping import document
  (`{"mappings": [...]}` or a bare array) -> `200` with
  `{"imported": N, "items": [...]}`. The operation is an idempotent batch
  upsert and creates no persistent import resource. A malformed document or
  entry answers `400`; the JSON body uses the shared 1,048,576-byte limit and
  an oversized body answers `413`.
- `GET /api/own-sites` -> `{"items": [{"domain": "example.com"}, ...]}`
  (read-only).

### Tasks

- `GET /api/tasks` -> `{"items": [Task, ...]}`.
- `GET /api/tasks/{taskId}` -> `Task`; an unknown id answers `404`.
- `POST /api/tasks/{taskId}/runs` with optional `{"force": true|false}` ->
  `202` with `{"task": Task}`. An unknown task is `404`, a disabled task `409`,
  and a force request for a task that does not support it `400`. A missing
  body or an empty object is an ordinary run; `force` must be a real JSON
  boolean.

Each task resource has `id`, `label`, `enabled`, `forceSupported`, `kind`,
`intervalMs`, `running`, `pendingWake`, `pendingForce`, `nextCheckAt`,
`nextDueAt`, `lastStartedAt`, `lastFinishedAt`, `lastSummary`, `lastError` and
`disabledReason` (null when there is no explanation).

### Telegram history imports

The one accepted input is a versioned `telegram-history-bundle/v2` ZIP
produced by the separate Telegram history exporter (ADR-0038); Telegram
Desktop JSON is not an import format.

- `POST /api/telegram-imports?accountId={siloAccountId}` with the raw ZIP
  bundle as `application/zip` -> `201` with
  `Location: /api/telegram-imports/{importId}` and the preview resource
  (`id`, `accountId`, `status: "previewed"`, `expiresAt`, `summary`). The
  body is validated before any database write.
- Account binding: `accountId` names an existing connected Telegram silo
  account. When it is absent, exactly one connected Telegram account is
  selected; no connected account or several connected accounts answer `400`
  (the multiple-account message lists the ids). An unknown account id answers
  `404`; an account of another extension, a disconnected account or a blank
  `accountId` answers `400`; a repeated `accountId` query value answers `400`.
- `GET /api/telegram-imports/{importId}` -> the in-memory preview or committed
  resource. A preview lives in process memory for ten minutes and is
  one-shot. An unknown or expired id answers `404`.
- `POST /api/telegram-imports/{importId}/commits` with an empty body -> `200`
  with the committed resource (`id`, `accountId`, `status: "committed"`,
  `summary`). Commit revalidates the bound account (it must still exist, be a
  Telegram account and be connected) and the current state, then reclassifies
  and writes. A repeated commit answers `409`; an unknown or expired preview
  answers `404`.
- Request checks: the request body must be `application/zip`; another
  media type answers `415`. The route has a 64 MiB compressed request limit.
  Malformed, incomplete, inconsistent or unsafe bundles answer `400`; input or
  declared expansion beyond a limit answers `413`. The limits are 64 MiB
  compressed request, 64 MiB uncompressed manifest, 64 MiB total avatar bytes,
  1 MiB per avatar and at most 10,000 entries. Allowed entries are
  `manifest.json` and `avatars/<sha256>.<ext>`; absolute paths, symbolic
  links, duplicate paths and unexpected entries are rejected.

Preview `summary` reports `messages`, `threads`, `recognizedPosts`,
`directComments`, `automaticForwardRoots`, `nestedReplies`, `ignored`,
`skippedExisting`, `blocked`, `sourcePagesToCreate`, `targetsToCreate`,
`rangeCoverage` (`requested` with `since`, `until`, `minPostId`, `maxPostId`;
`coverage` with `complete`, `oldestPostId`, `newestPostId`, `oldestPostAt`,
`newestPostAt`) and `avatarAvailability` (`available`, `none`, `unavailable`,
`files`). Commit `summary` reports `created`, `skippedExisting`, `blocked`,
`ignored`, `sourcePagesCreated` and `targetsQueued`.

Import is create-only: an existing `(siloAccountId, siloItemId)` interaction
is skipped before any content update or author-profile write, repeated
imports are idempotent, and imported records acquire no provenance marker.
Blocklist admission applies only to new observations; existing interactions,
source pages, targets and delivery are reused, and an operator-tombstoned
interaction is never updated or resurrected. Import leaves the polling
cursor, last-polled time and loss windows unchanged, and absence from a
bundle never means deletion or stages a tombstone. Channel posts become
silo-post context; only direct comments become `in-reply-to` interactions.
