# Spec: per-channel account blocklist

Status: done

> Historical record. ADR-0022 added Blocklist admin management and ADR-0023 removed the own-action refusal; both supersede clauses below. The per-channel blocklist and scope rules remain in force.

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0008](../../docs/adr/0008-extension-contract.md), [ADR-0009](../../docs/adr/0009-single-user-service.md), [ADR-0012](../../docs/adr/0012-administration-is-local-single-writer.md), [ADR-0013](../../docs/adr/0013-examined-item-explanations.md), and the admin/CLI patterns in the deployment guide.

## Problem Statement

Every non-private interaction from another account currently becomes a Webmention, with no way for the site owner to exclude a specific account. A person commenting on a Telegram channel needs to be able to stop their own comments from being converted, and that preference must apply only to that channel. The future Telegram bot command that lets a user set this preference needs a durable, immediately effective write path that does not require editing the startup configuration or restarting the service.

The repository currently has silo accounts but no concept of a channel scope. Telegram one bot account may serve several channels, while Mastodon has no channel structure. A blocklist therefore needs an explicit scope identity that is independent of the current bot connection and does not mistake mutable display names or usernames for account identity.

## Solution

Add a per-channel account blocklist stored in SQLite. A **channel scope** is identified by an extension id plus a stable native channel key supplied by the extension; extensions without channels use their stable silo account identity as the key. An **account blocklist entry** is an exact canonical author identity denied in one channel scope.

The default is an empty set: every non-private, non-own interaction is allowed. Account blocklist entries are managed through core service operations, authenticated local admin API endpoints and CLI `blocklist` commands. Writes are persisted and take effect for subsequent observations without restarting. The core refuses a blocked author's new interaction before any record, source page or target exists, logs the reason and shows it in the existing examined explanation window. Existing interactions are untouched, making the rule prospective only. The admin web pages stay unchanged.

This version provides the core service and management interfaces that a future Telegram bot command can reuse. The command itself and the extension-facing write capability are deferred; later, the extension receives a restricted blocklist capability scoped to its account/channel rather than the admin token.

## User Stories

### Default behavior and scope

1. As a site owner, I want an empty blocklist by default, so that no interaction is ignored after upgrading.
2. As a site owner, I want each Telegram channel to have its own independent blocklist, so that blocking someone under one channel does not affect their comments under another channel.
3. As a site owner, I want a Telegram channel's blocklist to follow the channel's stable native chat id, so that reconnecting the bot or changing to another bot account preserves the list.
4. As a site owner, I want a Mastodon account without a channel structure to use its stable account identity as its scope, so that the same blocklist mechanism works for every silo.
5. As a site owner, I want extension aliases to remain distinct scopes through their extension id, so that two configured extensions do not accidentally share a blocklist.
6. As a site owner, I want the blocklist keyed by extension plus native channel key, so that two applications that happen to use the same native identifier cannot collide.
7. As a site owner, I want the channel scope for a Telegram comment derived from the channel whose post is discussed, so that comments in the linked discussion group or nested replies all share that channel's list.
8. As a site owner, I want the scope to remain independent of the current silo account connection, so that disconnecting or reconnecting an account does not erase the blocklist.

### Match identity

9. As a site owner, I want entries to match the extension's canonical author identity exactly, so that a changed display name or username cannot bypass or misdirect the blocklist.
10. As a site owner, I want Telegram entries such as `telegram:520334623` to match the numeric user identity used for own-action checks and stored interactions, so that the same identity is authoritative everywhere.
11. As a site owner, I want Mastodon entries such as `@bob@example.social` to use the same lowercased `@user@domain` identity that the extension already produces, so that matching is consistent.
12. As a site owner, I want blank or malformed management input to be rejected rather than stored as an unusable entry, so that the list stays trustworthy.
13. As a site owner, I want entries stored as data rather than interpreted as patterns or regular expressions, so that a value matches one account only.

### Blocked interactions

14. As a site owner, I want an interaction from a blocked author in a blocked channel scope to produce no Webmention, so that the blocklist has the intended effect.
15. As a site owner, I want that interaction not to create an interaction record, source page or target rows, so that blocked content is not retained or published.
16. As a site owner, I want blocked interactions counted in the poll's `suppressed` total, so that poll summaries distinguish refusal from unrelated dropped items.
17. As a site owner, I want blocked interactions logged with the existing `interaction produces no Webmention` event and a reason naming the blocklist, so that I can see why nothing was sent.
18. As a site owner, I want the log record to carry the channel scope and author identity, so that a blocklist refusal is distinguishable from another channel's rule.
19. As a site owner, I want blocked interactions shown in the existing in-memory `Examined` explanation window with the blocklist reason, so that the admin view explains recent refusals.
20. As a site owner, I want existing refusals for non-public content and the user's own actions to keep their current reasons and precedence, so that current policy behavior is unchanged.
21. As a site owner, I want only newly recorded interactions to be subjected to the blocklist, so that an already-recorded interaction's source-page updates, refetches, tombstones and deliveries continue normally after its author is blocked.
22. As a site owner, I want adding an entry to leave existing interactions, source pages, targets and delivery states unchanged, so that a blocklist change cannot trigger Webmention resends.
23. As a site owner, I want removing an entry not to resurrect interactions that were refused, so that the safe default of having no stored record remains.
24. As a site owner, I want a later observation of a previously refused interaction to become permitted after removal, so that a Mastodon interaction seen again in a later poll can be recorded then.
25. As a site owner, I want blocked lookups not to change own-action detection, target computation, syndication mappings or delivery retry behavior, so that the blocklist is a single narrow policy gate.
26. As a site owner, I want an interaction's channel key to be stable across polls, restarts and edits, so that a blocklist entry cannot stop matching because of recalculation.
27. As a site owner, I want an extension that supplies no channel key to default to its account identity, preserving compatibility with existing extensions, so that adding this feature does not require every extension to change.

### Durable dynamic storage

28. As a site owner, I want blocklist entries persisted in SQLite through the repository interface, so that they survive service restarts and backups.
29. As a site owner, I want the in-memory repository to enforce the same uniqueness and behavior as SQLite, so that pipeline tests exercise the real contract.
30. As a site owner, I want the schema migration applied automatically on startup, so that upgrading requires no manual database work.
31. As a site owner, I want the tuple of extension id, native channel key and author identity to be unique, so that adding an existing entry is idempotent.
32. As a site owner, I want entries to have creation timestamps, so that operators can see when a preference was first stored.
33. As a site owner, I want entries not dependent on a foreign key to the current silo account, so that reconnecting or replacing the bot connection preserves them.
34. As a site owner, I want a write to be visible to the very next policy evaluation after it succeeds, without a restart, so that future bot commands and CLI changes take effect immediately.
35. As a site owner, I want list results in a deterministic order, so that CLI and API output is stable.
36. As a site owner, I want add and remove operations to be idempotent from the management caller's point of view, so that retrying a command is harmless.

### Core service and management API

37. As a site owner, I want a core blocklist service with add, remove, list and membership operations, so that policy, admin API and future extension capabilities share one implementation.
38. As a site owner, I want the policy gate and admin operations to use the same service instance, so that a write cannot leave a stale cache or alternate source of truth.
39. As a site owner, I want local admin HTTP endpoints to list, add and remove blocklist entries, so that a CLI or future bot integration can manage them while the one service process owns writes.
40. As a site owner, I want the new admin API routes protected by the same admin token/cookie authentication as every existing admin route, so that unauthenticated callers receive 401 and cannot read or modify lists.
41. As a site owner, I want invalid scope, missing extension, blank author identity or malformed JSON to return a 400 error naming the problem, so that clients can correct input.
42. As a site owner, I want unknown extension ids rejected against the configured registry when adding an entry, so that typos do not create unreachable scopes while still allowing a channel to be preconfigured after its extension is configured.
43. As a site owner, I want the API to return the stored extension id, native channel key, canonical channel scope and author identity, so that clients can display and remove exactly what was stored.
44. As a site owner, I want list filtering by channel scope, so that the CLI and future bot can inspect one channel's list.
45. As a site owner, I want blocklist additions and removals logged as structured lifecycle events with scope and author identity, so that file/console history records management changes.
46. As a site owner, I want the admin web pages and their existing read-only behavior unchanged, so that this feature adds management API and CLI without redesigning the UI.

### CLI

47. As a site owner, I want `luigi blocklist add <scope> <author-identity>` to add an entry through the running service, so that I can curate a channel's list from the terminal.
48. As a site owner, I want `luigi blocklist remove <scope> <author-identity>` to remove an entry through the running service, so that I can undo a block immediately.
49. As a site owner, I want `luigi blocklist list [<scope>]` to print stored entries, optionally filtered to one channel scope, so that I can audit current policy.
50. As a site owner, I want the CLI to use the existing admin client behavior, including the config file, management token, subdirectory base path and "service not running" error, so that it fits existing operational commands.
51. As a site owner, I want CLI input/output to use the canonical scope spelling `<extensionId>:<channelKey>`, so that examples such as `telegram:channel:-1001111` and `mastodon:@alice@instance` are unambiguous.
52. As a site owner, I want CLI failures to return non-zero and name the invalid argument or API error, so that scripts can detect them.
53. As a site owner, I want CLI operations to work while the service is running without blocking polling or delivery, so that dynamic updates are safe during normal operation.

### Future Telegram command foundation

54. As a future Telegram bot command handler, I want a reusable core service operation to add/remove the current author in the current channel scope, so that the command will not need a second policy store.
55. As a future Telegram bot command handler, I want the channel key available on normalized Telegram interactions, so that the command can target the same scope the policy gate uses.
56. As a site owner, I want the extension-facing write capability deferred to the future command change, so that this version does not expose an unused mutation interface.
57. As a site owner, I want the future extension capability to be restricted to its account/channel rather than receiving the admin token, so that extension code cannot administer unrelated channels.

### Documentation and migration

58. As an operator, I want the glossary to define **channel scope** and **account blocklist**, so that future code and discussion use the same terms as author identity and silo account.
59. As an operator, I want deployment docs to document the management API, CLI examples, default-allow behavior, exact identity matching, prospective semantics and fixed extension-id/account-identity scope rules, so that I can operate the list without reading code.
60. As an extension author, I want the extension author guide to describe the optional stable native channel key and the core's policy ownership, so that future extensions can participate without implementing their own blocklist checks.
61. As an existing operator, I want no blocklist configuration keys added to the JSON config, so that the database stays the single source of truth and the startup-only config model is preserved.
62. As an existing operator, I want existing databases upgraded automatically with an empty blocklist, so that no authors are suddenly excluded after upgrade.

## Implementation Decisions

### Domain vocabulary

- **channel scope**: the identity under which a channel's account blocklist is stored. It is composed of the extension id and a native channel key. For Telegram the channel key is `channel:<channelChatId>`; the canonical management spelling is `telegram:channel:-1001111`. For an extension without channels the core falls back to the stable silo account identity as the native key; a Mastodon account on the default extension is `mastodon:@alice@instance`. An aliased extension such as `mastodon-work` produces `mastodon-work:@alice@instance`.
- **account blocklist**: the set of canonical author identities denied in one channel scope. Empty by default.
- **blocked interaction**: a newly observed interaction whose author identity is in the blocklist for its channel scope. It is refused by core policy before record creation.
- Channel scope parsing splits the canonical spelling at the first colon into extension id and native channel key. Native keys may contain further colons. The storage keeps extension id and native channel key as separate columns; the canonical spelling is derived for management output.
- Native channel keys are opaque, stable, non-empty strings owned by the extension. For Telegram they come from the channel whose post is the interaction's subject; comments in its linked discussion group and nested replies share the channel's key.

### Extension contract

- A normalized interaction gains an optional native channel key. The extension supplies it when its silo has a channel structure; absence is valid and means the core uses the authenticated silo account's stable `identity.accountId` as the native key.
- The extension still supplies the canonical author identity as today. Core policy owns the blocklist decision; extensions do not inspect blocklists or implement their own filtering.
- Telegram normalization supplies the same channel key for every comment in a channel's discussion, derived from the subject channel post's channel chat id. A channel post itself may carry the key, though own posts never propagate. Mastodon supplies no key and therefore gets account-scoped blocking.
- No extension-facing blocklist read/write capability is added in this change. The core blocklist service is built as a reusable service so a later Telegram command change can inject a capability restricted to the current account/channel.

### Persistence

- Append a new schema migration creating an account blocklist table. Each row stores extension id, native channel key, author identity and creation timestamp, with a unique constraint on `(extension_id, channel_key, author_identity)`. There is no foreign key to silo accounts; entries survive reconnect/replacement.
- Repository operations: list entries optionally filtered by extension id and/or native channel key, add an entry idempotently (return existing row when already present), remove an entry, and check membership by `(extensionId, channelKey, authorIdentity)`. Both SQLite and in-memory repositories implement the same behavior and ordering (extension id, channel key, author identity ascending).
- Author identity is trimmed by management input validation and stored verbatim otherwise. Matching is exact and case-sensitive against the normalized extension output; clients are expected to submit the canonical form documented per extension. Blank values are rejected. Empty/whitespace channel keys are rejected.
- Entries are not secret and are not encrypted. Removing an entry returns whether a row existed; repeating add or remove is idempotent.
- A new migration is append-only. Existing data needs no backfill; the absent rows define the default allow-all policy.

### Core blocklist service and policy gate

- Add one core blocklist service over the repository with operations: add entry, remove entry, list entries with optional scope filter, and membership check. The pipeline policy gate and admin API call this same service; writes are serialized through the repository so a successful add/remove is visible to every policy evaluation that begins afterwards with no restart.
- Policy checks run when deciding whether to create a new interaction record. Compute the interaction's channel scope from the account's extension id and the normalized interaction's native channel key, falling back to `account.identity.accountId`. If the normalized author identity is in that scope's blocklist, refuse the interaction before interaction/source-page/target creation. Existing recorded interactions are recognized before the blocklist check and continue normal update, refetch, tombstone and delivery behavior.
- Precedence: existing non-public and own-action refusals keep their current reasons; the blocklist check runs after them. A refusal increments `suppressed`, adds an `ExaminedItem` with a clear reason such as "author is blocklisted for this channel" (message wording may be finalized in implementation but must name the blocklist), and logs `interaction produces no Webmention` with the reason plus `channelScope` and author identity fields. No new persistent record is created.
- Adding/removing entries never mutates existing interactions or targets. Removing an entry permits interactions observed afterwards (Mastodon may see the same previously refused item on a later poll; Telegram's update stream is one-shot in the ordinary case).
- Blocklist additions/removals emit structured lifecycle log events naming the channel scope and author identity. They do not log the admin token.

### Management API

- Add authenticated JSON endpoints under the existing admin API root:
  - `GET /admin/api/blocklist` returns entries, optionally filtered by `scope` query parameter. Response includes each entry's `scope`, `extensionId`, `channelKey` and `authorIdentity`.
  - `POST /admin/api/blocklist` accepts JSON `{ scope, authorIdentity }`, validates the scope's extension id is registered in the builder's configured registry, channel key is non-empty, and author identity is non-empty; stores idempotently and returns the stored entry.
  - `DELETE /admin/api/blocklist?scope=...&authorIdentity=...` removes the entry and reports whether it existed.
- The existing admin authentication guard applies before routing, so missing/invalid token or cookie returns 401 JSON. Unsupported methods return the existing 405 behavior. Invalid JSON, missing/invalid fields, unknown extension id and malformed scope return 400 with an error message; no partial write occurs.
- The existing admin web pages (`accounts`, `interactions`, `mappings`, `own-sites`, interaction detail) keep their current routes, content and read-only behavior. No blocklist management UI is added.
- Management writes persist before responding. Listing reflects commits in the single service process.

### CLI

- Add a `blocklist` command group using the same admin client as connect/disconnect/import/link commands:
  - `luigi blocklist add <scope> <authorIdentity> [--config <path>]`
  - `luigi blocklist remove <scope> <authorIdentity> [--config <path>]`
  - `luigi blocklist list [<scope>] [--config <path>]`
- The CLI parses `<scope>` only enough to pass the canonical string to the API; invalid input comes back as the API's 400 message and exits non-zero. `list` prints one readable line per entry with scope and author identity, deterministic in repository order; an empty list says so clearly. Add/remove print a confirmation. Service-unreachable errors follow existing client behavior.
- Help text and docs list the commands and examples. No CLI command edits the database directly; all writes go through the running service so the single-writer rule holds.
- Future extension capability is not implemented here. The core service and key derivation are factored so later extension context injection can reuse them and scope writes to the current account/channel without exposing the admin token.

### Documentation

- Add **channel scope** and **account blocklist** to the glossary with the definitions above. Use these terms in docs and tests.
- Update deployment docs with the API endpoints, CLI syntax/examples, default allow-all behavior, scope naming, exact identity matching, idempotency, prospective-only semantics, persistence across reconnects and lack of admin UI changes.
- Update the extension author guide to describe the optional native channel key, how the core derives account-scoped fallback and that blocklist policy belongs to the core.

## Testing Decisions

Good tests assert externally visible behavior at the approved existing seams: whether interactions produce records/source pages/Webmentions, the explanation/log visible to the operator, API responses/status codes, CLI output/exit behavior and state after reopening SQLite. They use canonical literal identities/scopes as independent expectations and avoid testing private helper names or SQL directly.

Approved seams:

1. **Shipped extension seam.** Extend existing Telegram/Mastodon extension tests using local fake Bot/Mastodon APIs and the real pipeline:
   - a Telegram comment in a channel's linked discussion and a nested reply both normalize with that channel's stable native key; the canonical scope resolves to `telegram:channel:<chatId>`;
   - two channels under the same bot produce different scopes;
   - Mastodon normalized interactions omit the channel key, and the core resolves scope from the account identity (including aliased extension ids).
2. **Pipeline plus repository seam.** Use the existing walkthrough/fake-extension pipeline with both in-memory and SQLite repositories, including a close/reopen durability test:
   - no entries means all eligible interactions propagate as before;
   - adding an entry for one scope refuses a new interaction from that author: no interaction/source page/target, no delivery request, `suppressed` increments, examined reason contains the blocklist explanation and logs carry reason/scope/author;
   - the same author in another channel/extension scope still propagates;
   - identity matching is exact (display names/usernames are irrelevant);
   - an already-recorded interaction remains updateable/refetchable/deliverable after its author is added, and adding an entry triggers no resends;
   - removing the entry allows a subsequent observation of the same item while no refused record was created earlier;
   - entries persist across reopening SQLite, remain after account disconnect/reconnect/removal, deduplicate on repeated add and list in stable order;
   - non-public and own-action reasons keep precedence; missing channel key falls back to account identity.
3. **Service, admin API and CLI seam.** Use existing `startService` wiring with a temporary data directory, an injected registry/fake extension, and loopback listener, plus CLI client tests against the running service:
   - authenticated API list/add/remove works; unauthenticated requests get 401; malformed/unknown-extension requests get 400; duplicate add and missing remove are idempotent;
   - CLI `blocklist add`, `list`, `remove` round-trip, filter by scope, print deterministic output, return non-zero on bad input and report service-not-running like existing commands;
   - dynamic load: poll after CLI add suppresses a new interaction without restarting; CLI remove makes the next observation propagate; state survives service stop/restart using a real SQLite file;
   - adding/removing entries writes lifecycle logs; existing admin HTML pages still render and contain no new management section.

Prior art: existing pipeline tests for non-public/own-action refusals and examined explanations, lifecycle logging tests, SQLite durability/restart tests, extension tests that run a local fake API plus real pipeline, and CLI accounts/mappings tests that start the real service and drive CLI clients.

## Out of Scope

- Implementing Telegram bot commands, command parsing, confirmation replies or any extension-facing blocklist read/write interface in this version.
- Admin web UI pages or buttons to view/edit the blocklist.
- Retroactive deletion, tombstoning or cancellation of existing interactions/pages/targets when an entry is added.
- Pattern, wildcard, domain or display-name/username matching; blocking an entire silo or global allow/deny lists other than the per-scope account list.
- Per-interaction-type rules, temporary/TTL entries, scheduled unblocking, import/export of blocklists or syncing a blocklist JSON config file.
- Automatic blocklist entries from silo blocks/mutes or own-action detection changes.
- Authenticating individual Telegram users at the core API; future command authorization belongs to the Telegram extension layer.

## Further Notes

The blocklist is intentional policy rather than silo visibility: the extension still reports whether an interaction is public, and the core applies the operator's per-channel account preference after the existing public and own-action checks.

Keeping the default set empty and the scope key stable makes the feature safe to deploy without configuration. The stored channel scope is independent of any one bot connection, which is what lets a future Telegram command and the polling policy agree on the same list across reconnects.
