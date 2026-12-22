<!-- Generated from the Admin JSON API route schemas by `npm run openapi`. Do not edit by hand. -->

# Luigi Admin JSON API reference

The JSON management API for Luigi. Every path is written relative to the configured admin root (`/api/...`); the admin root and the public base path are deployment configuration. Every protected operation accepts either the `luigi_admin` administration cookie or an `Authorization: Bearer` token. Generated from the Admin JSON API route schemas by `npm run openapi`; do not edit by hand.

## Authentication

Every operation accepts one of these credentials:

- `adminCookie`: API key in cookie `luigi_admin`. The administration cookie set by the management link at the admin root.
- `bearerAuth`: HTTP `bearer`. The management token sent as `Authorization: Bearer <token>`.

## Schemas

### `ErrorEnvelope`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `statusCode` | `integer` | yes |  |
| `error` | `string` | yes |  |
| `message` | `string` | yes |  |
| `code` | `string` | no |  |
| `validation` | `Array<{ instancePath: string; schemaPath: string; keyword: string; params: unknown; message?: string }>` | no |  |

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
