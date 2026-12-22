<!-- Generated from the Admin JSON API route schemas by `npm run openapi`. Do not edit by hand. -->

# Luigi Admin JSON API reference

The JSON management API for Luigi. Every path is written relative to the configured admin root (`/api/...`); the admin root and the public base path are deployment configuration. Every protected operation accepts either the `luigi_admin` administration cookie or an `Authorization: Bearer` token. Generated from the Admin JSON API route schemas by `npm run openapi`; do not edit by hand.

## Authentication

Every operation accepts one of these credentials:

- `adminCookie`: API key in cookie `luigi_admin`. The administration cookie set by the management link at the admin root.
- `bearerAuth`: HTTP `bearer`. The management token sent as `Authorization: Bearer <token>`.

## Schemas

### `Author`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | yes |  |
| `extensionId` | `string` | yes |  |
| `authorNativeId` | `string` | yes |  |
| `authorIdentity` | `string` | yes |  |
| `displayName` | `string \| null` | yes |  |
| `handle` | `string \| null` | yes |  |
| `profileUrl` | `string \| null` | yes |  |
| `avatarUrl` | `string \| null` | yes |  |
| `avatarVersion` | `integer` | yes |  |
| `refresh` | `{ state: "never" \| "scheduled" \| "retrying" \| "unavailable"; lastAttemptAt: string \| null; lastSuccessAt: string \| null; nextDueAt: string \| null; consecutiveFailures: integer; lastError: string \| null; unavailableAt: string \| null }` | yes |  |
| `createdAt` | `string` | yes |  |
| `updatedAt` | `string` | yes |  |

### `AuthorizationFlow`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | yes |  |
| `extensionId` | `string` | yes |  |
| `status` | `"pending" \| "completed" \| "failed"` | yes |  |
| `state` | `string` | yes |  |
| `redirectUri` | `string` | yes |  |
| `authorizationUrl` | `string` | yes |  |
| `account` | `SiloAccount` | no |  |
| `error` | `string` | no |  |

### `AuthorRefreshResult`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `ok` | `boolean` | yes |  |
| `outcome` | `"updated" \| "unchanged" \| "unavailable" \| "failed" \| "rejected"` | yes |  |
| `trigger` | `"manual" \| "scheduled"` | yes |  |
| `extensionId` | `string` | yes |  |
| `authorId` | `string` | yes |  |
| `authorNativeId` | `string` | yes |  |
| `authorIdentity` | `string` | yes |  |
| `updatedPages` | `integer` | yes |  |
| `profileChanged` | `boolean` | yes |  |
| `avatar` | `{ outcome: "enqueued" \| "kept" \| "cancelled" \| "discarded" \| "none" \| "skipped"; mode?: "download" \| "upload"; jobId?: string; version?: integer; reason?: string }` | yes |  |
| `reason` | `string \| null` | yes |  |
| `author` | `Author` | yes |  |

### `BlocklistEntry`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `scope` | `string` | yes |  |
| `extensionId` | `string` | yes |  |
| `channelKey` | `string` | yes |  |
| `authorIdentity` | `string` | yes |  |
| `createdAt` | `string` | yes |  |

### `ErrorEnvelope`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `statusCode` | `integer` | yes |  |
| `error` | `string` | yes |  |
| `message` | `string` | yes |  |
| `code` | `string` | no |  |
| `validation` | `Array<{ instancePath: string; schemaPath: string; keyword: string; params: unknown; message?: string }>` | no |  |

### `Extension`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | yes |  |
| `displayName` | `string` | yes |  |
| `credentialFlow` | `{ kind: "redirect"; startUrl: string; scopes: Array<string> } \| { kind: "pasteToken"; label: string; hint?: string } \| { kind: "pasteBotToken"; label: string; hint?: string; registrationUrl: string }` | yes |  |

### `OwnSite`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `domain` | `string` | yes |  |

### `SiloAccount`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | yes |  |
| `extensionId` | `string` | yes |  |
| `identity` | `{ accountId: string; displayName: string; avatarUrl?: string \| null; profileUrl?: string \| null }` | yes |  |
| `lastPolledAt` | `string \| null` | no |  |
| `lastDeliveryAt` | `string \| null` | no |  |
| `lastDeliveryState` | `"unsent" \| "sent" \| "skipped" \| "failed" \| "error" \| null` | no |  |
| `nextPollAt` | `string \| null` | no |  |
| `pollIntervalMs` | `number \| null` | no |  |
| `disabledAt` | `string \| null` | no |  |
| `disabledReason` | `string \| null` | no |  |
| `credentialError` | `string \| null` | no |  |
| `lossWindows` | `Array<{ from: string; to: string; reason: string }> \| null` | no |  |
| `createdAt` | `string` | yes |  |
| `connected` | `boolean` | yes |  |

### `SyndicationMapping`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | yes |  |
| `siloCopyUrl` | `string` | yes |  |
| `ownSiteUrl` | `string` | yes |  |
| `manual` | `boolean` | yes |  |
| `discovered` | `boolean` | yes |  |
| `active` | `boolean` | yes |  |
| `createdAt` | `string` | yes |  |
| `updatedAt` | `string` | yes |  |

### `Task`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `"poll" \| "delivery" \| "discovery" \| "author-refresh" \| "avatars"` | yes |  |
| `label` | `string` | yes |  |
| `enabled` | `boolean` | yes |  |
| `forceSupported` | `boolean` | yes |  |
| `kind` | `"due-driven" \| "fixed"` | yes |  |
| `intervalMs` | `number` | yes |  |
| `running` | `boolean` | yes |  |
| `pendingWake` | `boolean` | yes |  |
| `pendingForce` | `boolean` | yes |  |
| `nextCheckAt` | `string \| null` | yes |  |
| `nextDueAt` | `string \| null` | yes |  |
| `lastStartedAt` | `string \| null` | yes |  |
| `lastFinishedAt` | `string \| null` | yes |  |
| `lastSummary` | `string \| null` | yes |  |
| `lastError` | `string \| null` | yes |  |
| `disabledReason` | `string \| null` | yes |  |

## Operations

### `POST /api/authorization-flows`

**Start an authorization flow**

Starts an OAuth redirect flow for an extension with a redirect credential flow. Answers 201 with an admin-root-prefixed Location header and the flow resource.

Operation ID: `startAuthorizationFlow` · Tags: `Authorization flows`

#### Request body

Required.

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `extensionId` | `string` | yes |  |

#### Responses

##### `201` Created

Response headers:

| Name | Type | Description |
| --- | --- | --- |
| `location` | `string` | The admin-root-prefixed `Location` URL of the newly created resource. |

`application/json`

Schema: `AuthorizationFlow` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `502` Bad Gateway

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/authorization-flows/{flowId}`

**Read one authorization flow**

Returns one OAuth authorization flow resource by id.

Operation ID: `getAuthorizationFlow` · Tags: `Authorization flows`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `flowId` | path | yes | `string` |  |

#### Responses

##### `200` OK

`application/json`

Schema: `AuthorizationFlow` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/authors`

**List recorded authors**

Returns recorded authors in deterministic (extensionId, authorNativeId) order, optionally filtered by extensionId. The filter is trimmed by the application.

Operation ID: `listAuthors` · Tags: `Authors`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `extensionId` | query | no | `string` |  |

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `items` | `Array<Author>` | yes |  |

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/authors/{authorId}`

**Read one recorded author**

Returns one recorded author by its server-issued resource id.

Operation ID: `getAuthor` · Tags: `Authors`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `authorId` | path | yes | `string` |  |

#### Responses

##### `200` OK

`application/json`

Schema: `Author` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `POST /api/authors/{authorId}/refreshes`

**Refresh one recorded author**

Refreshes one recorded author by its server-issued resource id and returns the refresh result with the updated author. Every recorded author answers 200, including an ok:false result with a reason; an unknown author answers 404.

Operation ID: `refreshAuthor` · Tags: `Authors`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `authorId` | path | yes | `string` |  |

#### Request body

Optional.

`application/json`

Type: `object`.

#### Responses

##### `200` OK

`application/json`

Schema: `AuthorRefreshResult` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/blocklist-entries`

**List blocklist entries**

Returns stored blocklist entries in repository order, optionally filtered by one channel scope. Scope grammar and extension-wide support are validated by the blocklist service.

Operation ID: `listBlocklistEntries` · Tags: `Blocklist entries`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `scope` | query | no | `string` |  |

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `items` | `Array<BlocklistEntry>` | yes |  |

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `POST /api/blocklist-entries`

**Add a blocklist entry**

Stores one author identity in one channel scope. A new entry answers 201 with an admin-root-prefixed Location header; an existing entry answers 200. Scope grammar, registered-extension policy and extension-wide support are validated by the blocklist service.

Operation ID: `addBlocklistEntry` · Tags: `Blocklist entries`

#### Request body

Required.

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `scope` | `string` | yes |  |
| `authorIdentity` | `string` | yes |  |

#### Responses

##### `200` OK

`application/json`

Schema: `BlocklistEntry` (see [Schemas](#schemas)).

##### `201` Created

Response headers:

| Name | Type | Description |
| --- | --- | --- |
| `location` | `string` | The admin-root-prefixed `Location` URL of the newly created resource. |

`application/json`

Schema: `BlocklistEntry` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `DELETE /api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}`

**Remove a blocklist entry**

Removes one entry addressed by separately URL-encoded extension id, channel key and author identity path segments. A removed entry answers 204 with no body; an absent entry answers 404. Scope grammar and extension-wide support are validated by the blocklist service.

Operation ID: `removeBlocklistEntry` · Tags: `Blocklist entries`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `extensionId` | path | yes | `string` |  |
| `channelKey` | path | yes | `string` |  |
| `authorIdentity` | path | yes | `string` |  |

#### Responses

##### `204` No Content

No body.
##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/extensions`

**List registered extensions**

Returns every registered extension in registry order.

Operation ID: `listExtensions` · Tags: `Extensions`

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `items` | `Array<Extension>` | yes |  |

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/extensions/{extensionId}`

**Read one registered extension**

Returns one registered extension by id.

Operation ID: `getExtension` · Tags: `Extensions`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `extensionId` | path | yes | `string` |  |

#### Responses

##### `200` OK

`application/json`

Schema: `Extension` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/own-sites`

**List configured own sites**

Returns every canonical own-site domain from configuration in configuration order.

Operation ID: `listOwnSites` · Tags: `Own sites`

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `items` | `Array<OwnSite>` | yes |  |

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/silo-accounts`

**List silo accounts**

Returns every silo account in repository order.

Operation ID: `listSiloAccounts` · Tags: `Accounts`

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `items` | `Array<SiloAccount>` | yes |  |

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `POST /api/silo-accounts`

**Connect a silo account**

Connects a silo account from an extension credential. A new account answers 201 with an admin-root-prefixed Location header; reconnecting an existing account answers 200.

Operation ID: `connectSiloAccount` · Tags: `Accounts`

#### Request body

Required.

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `extensionId` | `string` | yes |  |
| `credential` | `string` | yes |  |

#### Responses

##### `200` OK

`application/json`

Schema: `SiloAccount` (see [Schemas](#schemas)).

##### `201` Created

Response headers:

| Name | Type | Description |
| --- | --- | --- |
| `location` | `string` | The admin-root-prefixed `Location` URL of the newly created resource. |

`application/json`

Schema: `SiloAccount` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `502` Bad Gateway

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/silo-accounts/{accountId}`

**Read one silo account**

Returns one silo account resource by id.

Operation ID: `getSiloAccount` · Tags: `Accounts`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `accountId` | path | yes | `string` |  |

#### Responses

##### `200` OK

`application/json`

Schema: `SiloAccount` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `DELETE /api/silo-accounts/{accountId}/credential`

**Disconnect a silo account credential**

Removes the stored credential and answers 204 with no body. The account record remains.

Operation ID: `disconnectSiloAccount` · Tags: `Accounts`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `accountId` | path | yes | `string` |  |

#### Responses

##### `204` No Content

No body.
##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/syndication-mappings`

**List syndication mappings**

Returns stored syndication mappings in repository order with the count of active mappings and the nullable time of the last discovery run.

Operation ID: `listSyndicationMappings` · Tags: `Syndication mappings`

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `items` | `Array<SyndicationMapping>` | yes |  |
| `activeCount` | `integer` | yes |  |
| `lastDiscoveryAt` | `string \| null` | yes |  |

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `POST /api/syndication-mappings/imports`

**Import syndication mappings**

Imports a mapping document with an object carrying a mappings array or a bare array of closed URL-pair entries. The domain parser owns absolute http(s) URL validation, trimming and entry-indexed errors; duplicate pairs collapse idempotently.

Operation ID: `importSyndicationMappings` · Tags: `Syndication mappings`

#### Request body

Required.

`application/json`

Type: `{ mappings: Array<{ siloCopyUrl: string; ownSiteUrl: string }> } | Array<{ siloCopyUrl: string; ownSiteUrl: string }>`.

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `imported` | `integer` | yes |  |
| `items` | `Array<SyndicationMapping>` | yes |  |

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/tasks`

**List scheduled tasks**

Returns every registered scheduled task in canonical task order.

Operation ID: `listTasks` · Tags: `Tasks`

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `items` | `Array<Task>` | yes |  |

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/tasks/{taskId}`

**Read one scheduled task**

Returns one scheduled task by id.

Operation ID: `getTask` · Tags: `Tasks`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `taskId` | path | yes | `string` |  |

#### Responses

##### `200` OK

`application/json`

Schema: `Task` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `POST /api/tasks/{taskId}/runs`

**Trigger one scheduled task run**

Wakes the scheduled task loop for an immediate pass and answers before the pass finishes. An absent body or an empty object is an ordinary run.

Operation ID: `runTask` · Tags: `Tasks`

#### Parameters

| Name | In | Required | Type | Description |
| --- | --- | --- | --- | --- |
| `taskId` | path | yes | `string` |  |

#### Request body

Optional.

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `force` | `boolean` | no |  |

#### Responses

##### `202` Accepted

`application/json`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `task` | `Task` | yes |  |

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `409` Conflict

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).
