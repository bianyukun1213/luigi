<!-- Generated from the Admin JSON API route schemas by `npm run openapi`. Do not edit by hand. -->

# Luigi Admin JSON API reference

The JSON management API for Luigi. Every path is written relative to the configured admin root (`/api/...`); the admin root and the public base path are deployment configuration. Every protected operation accepts either the `luigi_admin` administration cookie or an `Authorization: Bearer` token. Generated from the Admin JSON API route schemas by `npm run openapi`; do not edit by hand.

## Authentication

Every operation accepts one of these credentials:

- `adminCookie`: API key in cookie `luigi_admin`. The administration cookie set by the management link at the admin root.
- `bearerAuth`: HTTP `bearer`. The management token sent as `Authorization: Bearer <token>`.

## Schemas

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

### `ErrorEnvelope`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `statusCode` | `integer` | yes |  |
| `error` | `string` | yes |  |
| `message` | `string` | yes |  |
| `code` | `string` | no |  |
| `validation` | `Array<{ instancePath: string; schemaPath: string; keyword: string; params: unknown; message?: string }>` | no |  |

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
