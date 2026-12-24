<!-- Generated from the Admin JSON API route schemas by `npm run openapi`. Do not edit by hand. -->

# Luigi Admin JSON API reference

The JSON management API for Luigi. Every path is written relative to the configured admin root (`/api/...`); the admin root and the public base path are deployment configuration. Every protected operation accepts either the `luigi_admin` administration cookie or an `Authorization: Bearer` token. Generated from the Admin JSON API route schemas by `npm run openapi`; do not edit by hand.

## Authentication

Every operation accepts one of these credentials:

- `adminCookie`: API key in cookie `luigi_admin`. The administration cookie set by the management link at the admin root.
- `bearerAuth`: HTTP `bearer`. The management token sent as `Authorization: Bearer <token>`.

## Schemas

### `Author`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `extensionId` | `string` | yes |  |  |
| `authorNativeId` | `string` | yes |  |  |
| `authorIdentity` | `string` | yes |  |  |
| `displayName` | `string \| null` | yes |  |  |
| `handle` | `string \| null` | yes |  |  |
| `profileUrl` | `string \| null` | yes |  |  |
| `avatarUrl` | `string \| null` | yes |  |  |
| `avatarVersion` | `integer` | yes |  |  |
| `refresh` | `{ state: "never" \| "scheduled" \| "retrying" \| "unavailable"; lastAttemptAt: string \| null; lastSuccessAt: string \| null; nextDueAt: string \| null; consecutiveFailures: integer; lastError: string \| null; unavailableAt: string \| null }` | yes |  |  |
| `createdAt` | `string` | yes |  |  |
| `updatedAt` | `string` | yes |  |  |

Example:

```json
{
  "id": "string",
  "extensionId": "string",
  "authorNativeId": "string",
  "authorIdentity": "string",
  "displayName": "string",
  "handle": "string",
  "profileUrl": "string",
  "avatarUrl": "string",
  "avatarVersion": 1,
  "refresh": {
    "state": "never",
    "lastAttemptAt": "string",
    "lastSuccessAt": "string",
    "nextDueAt": "string",
    "consecutiveFailures": 1,
    "lastError": "string",
    "unavailableAt": "string"
  },
  "createdAt": "string",
  "updatedAt": "string"
}
```

### `AuthorizationFlow`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `extensionId` | `string` | yes |  |  |
| `status` | `"pending" \| "completed" \| "failed"` | yes |  |  |
| `state` | `string` | yes |  |  |
| `redirectUri` | `string` | yes |  |  |
| `authorizationUrl` | `string` | yes |  |  |
| `account` | `SiloAccount` | no |  |  |
| `error` | `string` | no |  |  |

Example:

```json
{
  "id": "string",
  "extensionId": "string",
  "status": "pending",
  "state": "string",
  "redirectUri": "string",
  "authorizationUrl": "string",
  "account": {
    "id": "string",
    "extensionId": "string",
    "identity": {
      "accountId": "string",
      "displayName": "string",
      "avatarUrl": "string",
      "profileUrl": "string"
    },
    "lastPolledAt": "string",
    "lastDeliveryAt": "string",
    "lastDeliveryState": "unsent",
    "nextPollAt": "string",
    "pollIntervalMs": 1,
    "disabledAt": "string",
    "disabledReason": "string",
    "credentialError": "string",
    "lossWindows": [
      {
        "from": "string",
        "to": "string",
        "reason": "string"
      }
    ],
    "createdAt": "string",
    "connected": true
  },
  "error": "string"
}
```

### `AuthorRefreshResult`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `ok` | `boolean` | yes |  |  |
| `outcome` | `"updated" \| "unchanged" \| "unavailable" \| "failed" \| "rejected"` | yes |  |  |
| `trigger` | `"manual" \| "scheduled"` | yes |  |  |
| `extensionId` | `string` | yes |  |  |
| `authorId` | `string` | yes |  |  |
| `authorNativeId` | `string` | yes |  |  |
| `authorIdentity` | `string` | yes |  |  |
| `updatedPages` | `integer` | yes |  |  |
| `profileChanged` | `boolean` | yes |  |  |
| `avatar` | `{ outcome: "enqueued" \| "kept" \| "cancelled" \| "discarded" \| "none" \| "skipped"; mode?: "download" \| "upload"; jobId?: string; version?: integer; reason?: string }` | yes |  |  |
| `reason` | `string \| null` | yes |  |  |
| `author` | `Author` | yes |  |  |

Example:

```json
{
  "ok": true,
  "outcome": "updated",
  "trigger": "manual",
  "extensionId": "string",
  "authorId": "string",
  "authorNativeId": "string",
  "authorIdentity": "string",
  "updatedPages": 1,
  "profileChanged": true,
  "avatar": {
    "outcome": "enqueued",
    "mode": "download",
    "jobId": "string",
    "version": 1,
    "reason": "string"
  },
  "reason": "string",
  "author": {
    "id": "string",
    "extensionId": "string",
    "authorNativeId": "string",
    "authorIdentity": "string",
    "displayName": "string",
    "handle": "string",
    "profileUrl": "string",
    "avatarUrl": "string",
    "avatarVersion": 1,
    "refresh": {
      "state": "never",
      "lastAttemptAt": "string",
      "lastSuccessAt": "string",
      "nextDueAt": "string",
      "consecutiveFailures": 1,
      "lastError": "string",
      "unavailableAt": "string"
    },
    "createdAt": "string",
    "updatedAt": "string"
  }
}
```

### `BlocklistEntry`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `scope` | `string` | yes |  |  |
| `extensionId` | `string` | yes |  |  |
| `channelKey` | `string` | yes |  |  |
| `authorIdentity` | `string` | yes |  |  |
| `createdAt` | `string` | yes |  |  |

Example:

```json
{
  "scope": "string",
  "extensionId": "string",
  "channelKey": "string",
  "authorIdentity": "string",
  "createdAt": "string"
}
```

### `ErrorEnvelope`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `statusCode` | `integer` | yes |  |  |
| `error` | `string` | yes |  |  |
| `message` | `string` | yes |  |  |
| `code` | `string` | no |  |  |
| `validation` | `Array<{ instancePath: string; schemaPath: string; keyword: string; params: unknown; message?: string }>` | no |  |  |

Example:

```json
{
  "statusCode": 1,
  "error": "string",
  "message": "string",
  "code": "string",
  "validation": [
    {
      "instancePath": "string",
      "schemaPath": "string",
      "keyword": "string",
      "params": {},
      "message": "string"
    }
  ]
}
```

### `ExaminedInteraction`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `siloAccountId` | `string` | yes |  |  |
| `siloItemId` | `string` | yes |  |  |
| `type` | `"in-reply-to" \| "like-of" \| "repost-of" \| "bookmark-of" \| "mention-of" \| "rsvp"` | yes |  |  |
| `authorIdentity` | `string \| null` | yes |  |  |
| `channelScope` | `string \| null` | yes |  |  |
| `body` | `string \| null` | yes |  |  |
| `excerpt` | `string \| null` | yes |  |  |
| `reason` | `string` | yes |  |  |
| `examinedAt` | `string` | yes |  |  |
| `account` | `InteractionAccount \| null` | yes |  |  |

Example:

```json
{
  "siloAccountId": "string",
  "siloItemId": "string",
  "type": "in-reply-to",
  "authorIdentity": "string",
  "channelScope": "string",
  "body": "string",
  "excerpt": "string",
  "reason": "string",
  "examinedAt": "string",
  "account": {
    "extensionId": "string",
    "extensionName": "string",
    "accountId": "string",
    "displayName": "string"
  }
}
```

### `Extension`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `displayName` | `string` | yes |  |  |
| `credentialFlow` | `{ kind: "redirect"; startUrl: string; scopes: Array<string> } \| { kind: "pasteToken"; label: string; hint?: string } \| { kind: "pasteBotToken"; label: string; hint?: string; registrationUrl: string }` | yes |  |  |

Example:

```json
{
  "id": "string",
  "displayName": "string",
  "credentialFlow": {
    "kind": "redirect",
    "startUrl": "string",
    "scopes": [
      "string"
    ]
  }
}
```

### `HistoryImportCommitted`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `accountId` | `string` | yes |  |  |
| `status` | `"committed"` | yes |  |  |
| `summary` | `HistoryImportSummary` | yes |  |  |

Example:

```json
{
  "id": "string",
  "accountId": "string",
  "status": "committed",
  "summary": {
    "outcomes": {
      "new": 1,
      "updated": 1,
      "unchanged": 1,
      "ignored": 1,
      "refusedNotPublic": 1,
      "refusedBlocklist": 1,
      "siloPosts": 1,
      "sourcePages": 1,
      "targets": 1,
      "requeuedTargets": 1
    },
    "bundle": {
      "messages": 1,
      "threads": 1,
      "recognizedPosts": 1,
      "directComments": 1,
      "automaticForwardRoots": 1,
      "nestedReplies": 1,
      "rangeCoverage": {
        "requested": {
          "since": 1,
          "until": 1,
          "minPostId": 1,
          "maxPostId": 1
        },
        "coverage": {
          "complete": true,
          "oldestPostId": 1,
          "newestPostId": 1,
          "oldestPostAt": 1,
          "newestPostAt": 1
        }
      },
      "avatarAvailability": {
        "available": 1,
        "none": 1,
        "unavailable": 1,
        "files": 1
      }
    }
  }
}
```

### `HistoryImportPreview`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `accountId` | `string` | yes |  |  |
| `status` | `"previewed"` | yes |  |  |
| `expiresAt` | `string` | yes |  |  |
| `summary` | `HistoryImportSummary` | yes |  |  |

Example:

```json
{
  "id": "string",
  "accountId": "string",
  "status": "previewed",
  "expiresAt": "string",
  "summary": {
    "outcomes": {
      "new": 1,
      "updated": 1,
      "unchanged": 1,
      "ignored": 1,
      "refusedNotPublic": 1,
      "refusedBlocklist": 1,
      "siloPosts": 1,
      "sourcePages": 1,
      "targets": 1,
      "requeuedTargets": 1
    },
    "bundle": {
      "messages": 1,
      "threads": 1,
      "recognizedPosts": 1,
      "directComments": 1,
      "automaticForwardRoots": 1,
      "nestedReplies": 1,
      "rangeCoverage": {
        "requested": {
          "since": 1,
          "until": 1,
          "minPostId": 1,
          "maxPostId": 1
        },
        "coverage": {
          "complete": true,
          "oldestPostId": 1,
          "newestPostId": 1,
          "oldestPostAt": 1,
          "newestPostAt": 1
        }
      },
      "avatarAvailability": {
        "available": 1,
        "none": 1,
        "unavailable": 1,
        "files": 1
      }
    }
  }
}
```

### `HistoryImportSummary`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `outcomes` | `{ new: integer; updated: integer; unchanged: integer; ignored: integer; refusedNotPublic: integer; refusedBlocklist: integer; siloPosts: integer; sourcePages: integer; targets: integer; requeuedTargets: integer }` | yes |  |  |
| `bundle` | `{ messages: integer; threads: integer; recognizedPosts: integer; directComments: integer; automaticForwardRoots: integer; nestedReplies: integer; rangeCoverage: { requested: { since: integer \| null; until: integer \| null; minPostId: integer \| null; maxPostId: integer \| null }; coverage: { complete: boolean; oldestPostId: integer \| null; newestPostId: integer \| null; oldestPostAt: integer \| null; newestPostAt: integer \| null } }; avatarAvailability: { available: integer; none: integer; unavailable: integer; files: integer } }` | yes |  |  |

Example:

```json
{
  "outcomes": {
    "new": 1,
    "updated": 1,
    "unchanged": 1,
    "ignored": 1,
    "refusedNotPublic": 1,
    "refusedBlocklist": 1,
    "siloPosts": 1,
    "sourcePages": 1,
    "targets": 1,
    "requeuedTargets": 1
  },
  "bundle": {
    "messages": 1,
    "threads": 1,
    "recognizedPosts": 1,
    "directComments": 1,
    "automaticForwardRoots": 1,
    "nestedReplies": 1,
    "rangeCoverage": {
      "requested": {
        "since": 1,
        "until": 1,
        "minPostId": 1,
        "maxPostId": 1
      },
      "coverage": {
        "complete": true,
        "oldestPostId": 1,
        "newestPostId": 1,
        "oldestPostAt": 1,
        "newestPostAt": 1
      }
    },
    "avatarAvailability": {
      "available": 1,
      "none": 1,
      "unavailable": 1,
      "files": 1
    }
  }
}
```

### `InteractionAccount`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `extensionId` | `string \| null` | yes |  |  |
| `extensionName` | `string \| null` | yes |  |  |
| `accountId` | `string \| null` | yes |  |  |
| `displayName` | `string \| null` | yes |  |  |

Example:

```json
{
  "extensionId": "string",
  "extensionName": "string",
  "accountId": "string",
  "displayName": "string"
}
```

### `InteractionDetail`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `type` | `"in-reply-to" \| "like-of" \| "repost-of" \| "bookmark-of" \| "mention-of" \| "rsvp"` | yes |  |  |
| `authorIdentity` | `string` | yes |  |  |
| `siloItemId` | `string` | yes |  |  |
| `body` | `string` | yes |  |  |
| `excerpt` | `string` | yes |  |  |
| `siloPermalink` | `string \| null` | yes |  |  |
| `publishedAt` | `string` | yes |  |  |
| `gone` | `boolean` | yes |  |  |
| `goneAt` | `string \| null` | yes |  |  |
| `account` | `InteractionAccount \| null` | yes |  |  |
| `links` | `Array<{ url: string; role: string }>` | yes |  |  |
| `sourcePage` | `SourcePage \| null` | yes |  |  |
| `targets` | `Array<Target>` | yes |  |  |
| `createdAt` | `string` | yes |  |  |
| `updatedAt` | `string` | yes |  |  |

Example:

```json
{
  "id": "string",
  "type": "in-reply-to",
  "authorIdentity": "string",
  "siloItemId": "string",
  "body": "string",
  "excerpt": "string",
  "siloPermalink": "string",
  "publishedAt": "string",
  "gone": true,
  "goneAt": "string",
  "account": {
    "extensionId": "string",
    "extensionName": "string",
    "accountId": "string",
    "displayName": "string"
  },
  "links": [
    {
      "url": "string",
      "role": "string"
    }
  ],
  "sourcePage": {
    "id": "string",
    "interactionId": "string",
    "opaqueId": "string",
    "state": "live",
    "tombstoneCause": "silo-deleted",
    "localPath": "string",
    "publicUrl": "string",
    "createdAt": "string",
    "updatedAt": "string"
  },
  "targets": [
    {
      "id": "string",
      "sourcePageId": "string",
      "targetUrl": "string",
      "state": "unsent",
      "attempts": 1,
      "lastAttemptAt": "string",
      "nextAttemptAt": "string",
      "endpoint": "string",
      "statusCode": 1,
      "statusUrl": "string",
      "lastReason": "string",
      "lastError": "string",
      "createdAt": "string",
      "updatedAt": "string",
      "reasonText": "string",
      "resendable": true,
      "resendLabel": "string"
    }
  ],
  "createdAt": "string",
  "updatedAt": "string"
}
```

### `InteractionSummary`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `type` | `"in-reply-to" \| "like-of" \| "repost-of" \| "bookmark-of" \| "mention-of" \| "rsvp"` | yes |  |  |
| `authorIdentity` | `string` | yes |  |  |
| `siloItemId` | `string` | yes |  |  |
| `body` | `string` | yes |  |  |
| `excerpt` | `string` | yes |  |  |
| `siloPermalink` | `string \| null` | yes |  |  |
| `publishedAt` | `string` | yes |  |  |
| `gone` | `boolean` | yes |  |  |
| `goneAt` | `string \| null` | yes |  |  |
| `account` | `InteractionAccount \| null` | yes |  |  |
| `targets` | `Array<TargetSummary>` | yes |  |  |

Example:

```json
{
  "id": "string",
  "type": "in-reply-to",
  "authorIdentity": "string",
  "siloItemId": "string",
  "body": "string",
  "excerpt": "string",
  "siloPermalink": "string",
  "publishedAt": "string",
  "gone": true,
  "goneAt": "string",
  "account": {
    "extensionId": "string",
    "extensionName": "string",
    "accountId": "string",
    "displayName": "string"
  },
  "targets": [
    {
      "id": "string",
      "state": "unsent",
      "lastReason": "string"
    }
  ]
}
```

### `OwnSite`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `domain` | `string` | yes |  |  |

Example:

```json
{
  "domain": "string"
}
```

### `SiloAccount`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `extensionId` | `string` | yes |  |  |
| `identity` | `{ accountId: string; displayName: string; avatarUrl?: string \| null; profileUrl?: string \| null }` | yes |  |  |
| `lastPolledAt` | `string \| null` | no |  |  |
| `lastDeliveryAt` | `string \| null` | no |  |  |
| `lastDeliveryState` | `"unsent" \| "sent" \| "skipped" \| "failed" \| "error" \| null` | no |  |  |
| `nextPollAt` | `string \| null` | no |  |  |
| `pollIntervalMs` | `number \| null` | no |  |  |
| `disabledAt` | `string \| null` | no |  |  |
| `disabledReason` | `string \| null` | no |  |  |
| `credentialError` | `string \| null` | no |  |  |
| `lossWindows` | `Array<{ from: string; to: string; reason: string }> \| null` | no |  |  |
| `createdAt` | `string` | yes |  |  |
| `connected` | `boolean` | yes |  |  |

Example:

```json
{
  "id": "string",
  "extensionId": "string",
  "identity": {
    "accountId": "string",
    "displayName": "string",
    "avatarUrl": "string",
    "profileUrl": "string"
  },
  "lastPolledAt": "string",
  "lastDeliveryAt": "string",
  "lastDeliveryState": "unsent",
  "nextPollAt": "string",
  "pollIntervalMs": 1,
  "disabledAt": "string",
  "disabledReason": "string",
  "credentialError": "string",
  "lossWindows": [
    {
      "from": "string",
      "to": "string",
      "reason": "string"
    }
  ],
  "createdAt": "string",
  "connected": true
}
```

### `SourcePage`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `interactionId` | `string` | yes |  |  |
| `opaqueId` | `string` | yes |  |  |
| `state` | `"live" \| "tombstone"` | yes |  |  |
| `tombstoneCause` | `"silo-deleted" \| "operator" \| null` | yes |  |  |
| `localPath` | `string` | yes |  |  |
| `publicUrl` | `string \| null` | yes |  |  |
| `createdAt` | `string` | yes |  |  |
| `updatedAt` | `string` | yes |  |  |

Example:

```json
{
  "id": "string",
  "interactionId": "string",
  "opaqueId": "string",
  "state": "live",
  "tombstoneCause": "silo-deleted",
  "localPath": "string",
  "publicUrl": "string",
  "createdAt": "string",
  "updatedAt": "string"
}
```

### `SyndicationMapping`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `siloCopyUrl` | `string` | yes |  |  |
| `ownSiteUrl` | `string` | yes |  |  |
| `manual` | `boolean` | yes |  |  |
| `discovered` | `boolean` | yes |  |  |
| `active` | `boolean` | yes |  |  |
| `createdAt` | `string` | yes |  |  |
| `updatedAt` | `string` | yes |  |  |

Example:

```json
{
  "id": "string",
  "siloCopyUrl": "string",
  "ownSiteUrl": "string",
  "manual": true,
  "discovered": true,
  "active": true,
  "createdAt": "string",
  "updatedAt": "string"
}
```

### `Target`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `sourcePageId` | `string` | yes |  |  |
| `targetUrl` | `string` | yes |  |  |
| `state` | `"unsent" \| "sent" \| "skipped" \| "failed" \| "error"` | yes |  |  |
| `attempts` | `integer` | yes |  |  |
| `lastAttemptAt` | `string \| null` | yes |  |  |
| `nextAttemptAt` | `string \| null` | yes |  |  |
| `endpoint` | `string \| null` | yes |  |  |
| `statusCode` | `integer \| null` | yes |  |  |
| `statusUrl` | `string \| null` | yes |  |  |
| `lastReason` | `string \| null` | yes |  |  |
| `lastError` | `string \| null` | yes |  |  |
| `createdAt` | `string` | yes |  |  |
| `updatedAt` | `string` | yes |  |  |
| `reasonText` | `string` | yes |  |  |
| `resendable` | `boolean` | yes |  |  |
| `resendLabel` | `string \| null` | yes |  |  |

Example:

```json
{
  "id": "string",
  "sourcePageId": "string",
  "targetUrl": "string",
  "state": "unsent",
  "attempts": 1,
  "lastAttemptAt": "string",
  "nextAttemptAt": "string",
  "endpoint": "string",
  "statusCode": 1,
  "statusUrl": "string",
  "lastReason": "string",
  "lastError": "string",
  "createdAt": "string",
  "updatedAt": "string",
  "reasonText": "string",
  "resendable": true,
  "resendLabel": "string"
}
```

### `TargetSummary`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | yes |  |  |
| `state` | `"unsent" \| "sent" \| "skipped" \| "failed" \| "error"` | yes |  |  |
| `lastReason` | `string \| null` | yes |  |  |

Example:

```json
{
  "id": "string",
  "state": "unsent",
  "lastReason": "string"
}
```

### `Task`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `id` | `"poll" \| "delivery" \| "discovery" \| "author-refresh" \| "avatars"` | yes |  |  |
| `label` | `string` | yes |  |  |
| `enabled` | `boolean` | yes |  |  |
| `forceSupported` | `boolean` | yes |  |  |
| `kind` | `"due-driven" \| "fixed"` | yes |  |  |
| `intervalMs` | `number` | yes |  |  |
| `running` | `boolean` | yes |  |  |
| `pendingWake` | `boolean` | yes |  |  |
| `pendingForce` | `boolean` | yes |  |  |
| `nextCheckAt` | `string \| null` | yes |  |  |
| `nextDueAt` | `string \| null` | yes |  |  |
| `lastStartedAt` | `string \| null` | yes |  |  |
| `lastFinishedAt` | `string \| null` | yes |  |  |
| `lastSummary` | `string \| null` | yes |  |  |
| `lastError` | `string \| null` | yes |  |  |
| `disabledReason` | `string \| null` | yes |  |  |

Example:

```json
{
  "id": "poll",
  "label": "string",
  "enabled": true,
  "forceSupported": true,
  "kind": "due-driven",
  "intervalMs": 1,
  "running": true,
  "pendingWake": true,
  "pendingForce": true,
  "nextCheckAt": "string",
  "nextDueAt": "string",
  "lastStartedAt": "string",
  "lastFinishedAt": "string",
  "lastSummary": "string",
  "lastError": "string",
  "disabledReason": "string"
}
```

## Operations

### `POST /api/authorization-flows`

**Start an authorization flow**

Starts an OAuth redirect flow for an extension with a redirect credential flow. Answers 201 with an admin-root-prefixed Location header and the flow resource.

Operation ID: `startAuthorizationFlow` · Tags: `Authorization flows`

#### Request body

Required.

`application/json`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `extensionId` | `string` | yes | pattern: `\S` |  |

Example:

```json
{
  "extensionId": "string"
}
```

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

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `415` Unsupported Media Type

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `flowId` | path | yes | `string` | pattern: `\S` |  |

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `extensionId` | query | no | `string` | pattern: `\S` |  |

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `items` | `Array<Author>` | yes |  |  |

Example:

```json
{
  "items": [
    {
      "id": "string",
      "extensionId": "string",
      "authorNativeId": "string",
      "authorIdentity": "string",
      "displayName": "string",
      "handle": "string",
      "profileUrl": "string",
      "avatarUrl": "string",
      "avatarVersion": 1,
      "refresh": {
        "state": "never",
        "lastAttemptAt": "string",
        "lastSuccessAt": "string",
        "nextDueAt": "string",
        "consecutiveFailures": 1,
        "lastError": "string",
        "unavailableAt": "string"
      },
      "createdAt": "string",
      "updatedAt": "string"
    }
  ]
}
```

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `authorId` | path | yes | `string` | pattern: `\S` |  |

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `authorId` | path | yes | `string` | pattern: `\S` |  |

#### Request body

Optional.

`application/json`

Type: `object`.

Example:

```json
{}
```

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

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `415` Unsupported Media Type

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `scope` | query | no | `string` | pattern: `\S` |  |

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `items` | `Array<BlocklistEntry>` | yes |  |  |

Example:

```json
{
  "items": [
    {
      "scope": "string",
      "extensionId": "string",
      "channelKey": "string",
      "authorIdentity": "string",
      "createdAt": "string"
    }
  ]
}
```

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

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `scope` | `string` | yes | pattern: `\S` |  |
| `authorIdentity` | `string` | yes | pattern: `\S` |  |

Example:

```json
{
  "scope": "string",
  "authorIdentity": "string"
}
```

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

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `415` Unsupported Media Type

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `extensionId` | path | yes | `string` | pattern: `\S` |  |
| `channelKey` | path | yes | `string` | pattern: `\S` |  |
| `authorIdentity` | path | yes | `string` | pattern: `\S` |  |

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

### `GET /api/examined-interactions`

**List examined interactions without a Webmention**

Returns the process-local examined-without-a-Webmention window with its account labels.

Operation ID: `listExaminedInteractions` · Tags: `Interactions`

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `items` | `Array<ExaminedInteraction>` | yes |  |  |

Example:

```json
{
  "items": [
    {
      "siloAccountId": "string",
      "siloItemId": "string",
      "type": "in-reply-to",
      "authorIdentity": "string",
      "channelScope": "string",
      "body": "string",
      "excerpt": "string",
      "reason": "string",
      "examinedAt": "string",
      "account": {
        "extensionId": "string",
        "extensionName": "string",
        "accountId": "string",
        "displayName": "string"
      }
    }
  ]
}
```

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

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

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `items` | `Array<Extension>` | yes |  |  |

Example:

```json
{
  "items": [
    {
      "id": "string",
      "displayName": "string",
      "credentialFlow": {
        "kind": "redirect",
        "startUrl": "string",
        "scopes": [
          "string"
        ]
      }
    }
  ]
}
```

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `extensionId` | path | yes | `string` | pattern: `\S` |  |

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

### `GET /api/health`

**Read service health**

Returns the read-only management probe status of the running service.

Operation ID: `getHealth` · Tags: `Health`

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `status` | `"ok"` | yes |  |  |
| `version` | `string \| null` | yes |  |  |

Example:

```json
{
  "status": "ok",
  "version": "string"
}
```

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/interactions`

**List recorded interactions**

Returns recorded interactions for the chosen scope. The default scope lists interactions with at least one target; all also lists targetless and gone interactions. An absent scope means default.

Operation ID: `listInteractions` · Tags: `Interactions`

#### Parameters

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `scope` | query | no | `"default" \| "all"` |  |  |

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `items` | `Array<InteractionSummary>` | yes |  |  |
| `scope` | `"default" \| "all"` | yes |  |  |

Example:

```json
{
  "items": [
    {
      "id": "string",
      "type": "in-reply-to",
      "authorIdentity": "string",
      "siloItemId": "string",
      "body": "string",
      "excerpt": "string",
      "siloPermalink": "string",
      "publishedAt": "string",
      "gone": true,
      "goneAt": "string",
      "account": {
        "extensionId": "string",
        "extensionName": "string",
        "accountId": "string",
        "displayName": "string"
      },
      "targets": [
        {
          "id": "string",
          "state": "unsent",
          "lastReason": "string"
        }
      ]
    }
  ],
  "scope": "default"
}
```

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/interactions/{interactionId}`

**Read one recorded interaction**

Returns one recorded interaction with its account labels, read-only source page and targets. An unknown interaction id answers 404.

Operation ID: `getInteraction` · Tags: `Interactions`

#### Parameters

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `interactionId` | path | yes | `string` | pattern: `\S` |  |

#### Responses

##### `200` OK

`application/json`

Schema: `InteractionDetail` (see [Schemas](#schemas)).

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

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `items` | `Array<OwnSite>` | yes |  |  |

Example:

```json
{
  "items": [
    {
      "domain": "string"
    }
  ]
}
```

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

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `items` | `Array<SiloAccount>` | yes |  |  |

Example:

```json
{
  "items": [
    {
      "id": "string",
      "extensionId": "string",
      "identity": {
        "accountId": "string",
        "displayName": "string",
        "avatarUrl": "string",
        "profileUrl": "string"
      },
      "lastPolledAt": "string",
      "lastDeliveryAt": "string",
      "lastDeliveryState": "unsent",
      "nextPollAt": "string",
      "pollIntervalMs": 1,
      "disabledAt": "string",
      "disabledReason": "string",
      "credentialError": "string",
      "lossWindows": [
        {
          "from": "string",
          "to": "string",
          "reason": "string"
        }
      ],
      "createdAt": "string",
      "connected": true
    }
  ]
}
```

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

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `extensionId` | `string` | yes | pattern: `\S` |  |
| `credential` | `string` | yes | pattern: `\S` |  |

Example:

```json
{
  "extensionId": "string",
  "credential": "string"
}
```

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

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `415` Unsupported Media Type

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `accountId` | path | yes | `string` | pattern: `\S` |  |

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `accountId` | path | yes | `string` | pattern: `\S` |  |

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

### `DELETE /api/source-pages/{pageId}`

**Tombstone one source page**

Operator-tombstones one source page and returns the updated tombstone resource. Every historical target is queued for redelivery once; a repeated delete of an existing tombstone answers 200 with the same resource and queues nothing further. An unknown or absent source page answers 404.

Operation ID: `tombstoneSourcePage` · Tags: `Interactions`

#### Parameters

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `pageId` | path | yes | `string` | pattern: `\S` |  |

#### Responses

##### `200` OK

`application/json`

Schema: `SourcePage` (see [Schemas](#schemas)).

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

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `items` | `Array<SyndicationMapping>` | yes |  |  |
| `activeCount` | `integer` | yes |  |  |
| `lastDiscoveryAt` | `string \| null` | yes |  |  |

Example:

```json
{
  "items": [
    {
      "id": "string",
      "siloCopyUrl": "string",
      "ownSiteUrl": "string",
      "manual": true,
      "discovered": true,
      "active": true,
      "createdAt": "string",
      "updatedAt": "string"
    }
  ],
  "activeCount": 1,
  "lastDiscoveryAt": "string"
}
```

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

Example:

```json
{
  "mappings": [
    {
      "siloCopyUrl": "string",
      "ownSiteUrl": "string"
    }
  ]
}
```

#### Responses

##### `200` OK

`application/json`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `imported` | `integer` | yes |  |  |
| `items` | `Array<SyndicationMapping>` | yes |  |  |

Example:

```json
{
  "imported": 1,
  "items": [
    {
      "id": "string",
      "siloCopyUrl": "string",
      "ownSiteUrl": "string",
      "manual": true,
      "discovered": true,
      "active": true,
      "createdAt": "string",
      "updatedAt": "string"
    }
  ]
}
```

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `415` Unsupported Media Type

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `POST /api/targets/{targetId}/resends`

**Resend one target**

Stages one failed, errored or sent target for immediate redelivery and returns the target after the attempt. An unknown target answers 404 and a non-resendable delivery state answers 409. An absent body or an empty object is accepted.

Operation ID: `resendTarget` · Tags: `Interactions`

#### Parameters

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `targetId` | path | yes | `string` | pattern: `\S` |  |

#### Request body

Optional.

`application/json`

Type: `object`.

Example:

```json
{}
```

#### Responses

##### `200` OK

`application/json`

Schema: `Target` (see [Schemas](#schemas)).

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

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `415` Unsupported Media Type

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

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `items` | `Array<Task>` | yes |  |  |

Example:

```json
{
  "items": [
    {
      "id": "poll",
      "label": "string",
      "enabled": true,
      "forceSupported": true,
      "kind": "due-driven",
      "intervalMs": 1,
      "running": true,
      "pendingWake": true,
      "pendingForce": true,
      "nextCheckAt": "string",
      "nextDueAt": "string",
      "lastStartedAt": "string",
      "lastFinishedAt": "string",
      "lastSummary": "string",
      "lastError": "string",
      "disabledReason": "string"
    }
  ]
}
```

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `taskId` | path | yes | `string` | pattern: `\S` |  |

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

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `taskId` | path | yes | `string` | pattern: `\S` |  |

#### Request body

Optional.

`application/json`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `force` | `boolean` | no |  |  |

Example:

```json
{
  "force": true
}
```

#### Responses

##### `202` Accepted

`application/json`

| Field | Type | Required | Constraints | Description |
| --- | --- | --- | --- | --- |
| `task` | `Task` | yes |  |  |

Example:

```json
{
  "task": {
    "id": "poll",
    "label": "string",
    "enabled": true,
    "forceSupported": true,
    "kind": "due-driven",
    "intervalMs": 1,
    "running": true,
    "pendingWake": true,
    "pendingForce": true,
    "nextCheckAt": "string",
    "nextDueAt": "string",
    "lastStartedAt": "string",
    "lastFinishedAt": "string",
    "lastSummary": "string",
    "lastError": "string",
    "disabledReason": "string"
  }
}
```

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

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `415` Unsupported Media Type

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `POST /api/telegram/imports`

**Create a history import preview**

Validates a raw history bundle ZIP archive as application/zip, holds its parsed snapshot as an in-memory preview for ten minutes and returns the preview resource with an admin-root-prefixed Location header. An optional single accountId selects the connected importing account; an absent one uses the sole connected account of the importing extension. A blank accountId, a bad account binding, an invalid archive or an archive budget failure answers 400 or 413, an unknown account answers 404, another media type answers 415 and an oversize body answers 413.

Owned by the `telegram` extension; available while the `telegram` extension is enabled.

Operation ID: `createHistoryImport` · Tags: `History imports`, `extension:telegram`

#### Parameters

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `accountId` | query | no | `string` |  |  |

#### Request body

Required.

`application/zip`

Type: `string`. Constraints: format: `binary`.

Example:

```json
"<binary>"
```

#### Responses

##### `201` Created

Response headers:

| Name | Type | Description |
| --- | --- | --- |
| `location` | `string` | The admin-root-prefixed `Location` URL of the newly created resource. |

`application/json`

Schema: `HistoryImportPreview` (see [Schemas](#schemas)).

##### `400` Bad Request

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `401` Unauthorized

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `404` Not Found

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `415` Unsupported Media Type

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

### `GET /api/telegram/imports/{importId}`

**Read a history import preview or committed import**

Returns the still-live preview resource or the committed resource for an import id. An unknown id or an expired preview answers 404.

Owned by the `telegram` extension; available while the `telegram` extension is enabled.

Operation ID: `getHistoryImport` · Tags: `History imports`, `extension:telegram`

#### Parameters

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `importId` | path | yes | `string` | pattern: `\S` |  |

#### Responses

##### `200` OK

`application/json`

Type: `HistoryImportPreview | HistoryImportCommitted`.

Example:

```json
{
  "id": "string",
  "accountId": "string",
  "status": "previewed",
  "expiresAt": "string",
  "summary": {
    "outcomes": {
      "new": 1,
      "updated": 1,
      "unchanged": 1,
      "ignored": 1,
      "refusedNotPublic": 1,
      "refusedBlocklist": 1,
      "siloPosts": 1,
      "sourcePages": 1,
      "targets": 1,
      "requeuedTargets": 1
    },
    "bundle": {
      "messages": 1,
      "threads": 1,
      "recognizedPosts": 1,
      "directComments": 1,
      "automaticForwardRoots": 1,
      "nestedReplies": 1,
      "rangeCoverage": {
        "requested": {
          "since": 1,
          "until": 1,
          "minPostId": 1,
          "maxPostId": 1
        },
        "coverage": {
          "complete": true,
          "oldestPostId": 1,
          "newestPostId": 1,
          "oldestPostAt": 1,
          "newestPostAt": 1
        }
      },
      "avatarAvailability": {
        "available": 1,
        "none": 1,
        "unavailable": 1,
        "files": 1
      }
    }
  }
}
```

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

### `POST /api/telegram/imports/{importId}/commits`

**Commit a history import preview**

Commits one preview once against the current state and returns the committed resource with the actual created, skipped, blocked, ignored, source-page and target counts. An absent body or an empty object is accepted. An unknown or expired import answers 404; a repeated or concurrent commit or an account that is no longer connected answers 409.

Owned by the `telegram` extension; available while the `telegram` extension is enabled.

Operation ID: `commitHistoryImport` · Tags: `History imports`, `extension:telegram`

#### Parameters

| Name | In | Required | Type | Constraints | Description |
| --- | --- | --- | --- | --- | --- |
| `importId` | path | yes | `string` | pattern: `\S` |  |

#### Request body

Optional.

`application/json`

Type: `object`.

Example:

```json
{}
```

#### Responses

##### `200` OK

`application/json`

Schema: `HistoryImportCommitted` (see [Schemas](#schemas)).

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

##### `413` Payload Too Large

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `415` Unsupported Media Type

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).

##### `default` Unexpected server error

`application/json`

Schema: `ErrorEnvelope` (see [Schemas](#schemas)).
