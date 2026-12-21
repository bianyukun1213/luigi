# Admin JSON API design contract

This is the accepted resource contract for the next Admin implementation. The
running code still exposes the old administration routes until that
implementation lands; ADR-0035 records the architectural decision.

All paths are under the configured admin root, use the existing admin cookie
or bearer authentication, and carry the existing error envelope
`{"statusCode", "error", "message"}` (schema failures may add `code` and
`validation`). Single resources are returned as resource objects; collections
are `{"items": [...]}` plus the metadata listed below. Standard statuses are
used, with `Location` on creations. Filtering uses query parameters; the first
version has no pagination.

## Resources

### Service and extensions

- `GET /api/health` -> `{"status":"ok"}`.
- `GET /api/extensions` -> `{"items": [Extension, ...]}`.
- `GET /api/extensions/{extensionId}` -> `Extension`.

### Silo accounts and authorization flows

- `GET /api/silo-accounts` -> `{"items": [SiloAccount, ...]}`.
- `GET /api/silo-accounts/{accountId}` -> `SiloAccount`.
- `POST /api/silo-accounts` with `{"extensionId", "credential"}` -> `201` with
  `Location` for a new account, `200` for reconnecting an existing account;
  body is the account resource.
- `DELETE /api/silo-accounts/{accountId}/credential` -> `204`. The account
  record remains and is reported as disconnected.
- `POST /api/authorization-flows` with `{"extensionId"}` -> `201` with
  `Location`, returning the flow resource (`id`, `extensionId`, `status`,
  `authorizationUrl`, `redirectUri`, ...).
- `GET /api/authorization-flows/{flowId}` -> the flow resource; `status` is
  `pending`, `completed` or `failed`.

### Authors

- `GET /api/authors?extensionId={id}` -> `{"items": [Author, ...]}`. The old
  `extension` alias is removed.
- `GET /api/authors/{authorId}` -> `Author`.
- `POST /api/authors/{authorId}/refreshes` with an empty body -> `200` with the
  refresh result (`ok`, `outcome`, `updatedPages`, `profileChanged`, `avatar`,
  `reason`) and the updated `author`. Authors are addressed by resource id, not
  by native id, identity or handle reference.

### Interactions, source pages and targets

- `GET /api/interactions?scope=default|all` ->
  `{"items": [InteractionSummary, ...], "scope": "..."}`.
- `GET /api/interactions/{interactionId}` -> interaction detail embedding its
  read-only `sourcePage` and `targets` resources (`sourcePage` absent or null
  when none exists).
- `GET /api/examined-interactions` -> `{"items": [ExaminedInteraction, ...]}`.
- `DELETE /api/source-pages/{pageId}` -> `200` with the updated source page
  resource: `state` is `tombstone`, `tombstoneCause` is `operator`, and all its
  targets have been queued for redelivery. Repeated DELETE of a tombstone is
  idempotent `200` and queues nothing further. Targetless and gone interactions
  have no source-page resource, so their detail view offers no tombstone
  action and a direct request answers `404`.
- `POST /api/targets/{targetId}/resends` with an empty body -> `200` with the
  target resource after the immediate delivery attempt; `404` for an unknown
  target and `409` for a non-resendable delivery state.

### Blocklist entries

- `GET /api/blocklist-entries?scope={scope}` ->
  `{"items": [BlocklistEntry, ...]}`; each entry has `scope`, `extensionId`,
  `channelKey`, `authorIdentity`, `createdAt`.
- `POST /api/blocklist-entries` with `{"scope", "authorIdentity"}` -> `201` with
  `Location` for a new entry, `200` with the existing entry when it already
  exists.
- Entry address:
  `/api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}`, with
  each path segment URL-encoded.
- `DELETE` that address -> `204` when removed, `404` when absent. The CLI maps
  the `404` to its existing "no blocklist entry" output with exit code 0.

### Syndication mappings and own sites

- `GET /api/syndication-mappings` ->
  `{"items": [SyndicationMapping, ...], "activeCount": N, "lastDiscoveryAt": ISO|null}`.
  Each mapping includes the derived `active` boolean and its claim fields.
- `POST /api/syndication-mappings/imports` with the mapping import document
  (`{"mappings": [...]}` or a bare array) -> `200` with
  `{"imported": N, "items": [...]}`. The operation is an idempotent batch
  upsert and creates no persistent import resource.
- `GET /api/own-sites` -> `{"items": [{"domain": "example.com"}, ...]}`
  (read-only).

### Tasks

- `GET /api/tasks` -> `{"items": [Task, ...]}`.
- `GET /api/tasks/{taskId}` -> `Task`.
- `POST /api/tasks/{taskId}/runs` with optional `{"force": true|false}` ->
  `202` with `{"task": Task}`. Unknown task is `404`, a disabled task `409`, and
  a force request for a task that does not support it `400`.

### Telegram history imports

- `POST /api/telegram-imports?accountId={siloAccountId}` with the raw Telegram
  Desktop JSON as `application/json` -> `201` with
  `Location: /api/telegram-imports/{importId}` and the preview resource
  (`id`, `accountId`, `status: "previewed"`, `expiresAt`, `summary`). The route
  has a 64 MiB body limit and answers `413` above it.
- `GET /api/telegram-imports/{importId}` -> the in-memory preview or committed
  resource.
- `POST /api/telegram-imports/{importId}/commits` with an empty body -> `200`
  with the committed resource (`id`, `accountId`, `status: "committed"`,
  `summary`). A repeated commit answers `409`; an unknown or expired import
  answers `404`.

Preview `summary` reports messages, recognised channel posts, candidate direct
comments, skipped existing interactions, ignored entries, blocklisted entries,
and source pages/targets to create. Commit revalidates against current state
and reports created interactions, skipped existing, blocked, ignored and the
number of targets queued.
