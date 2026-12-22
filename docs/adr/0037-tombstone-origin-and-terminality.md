# ADR-0037: Tombstone origin and operator terminality

## Status

Accepted.

Amended by ADR-0040: the schema baseline is version 19, `tombstone_cause` is
part of the fresh baseline schema, and the version 17 to 18 forward migration
is removed.

## Context

A source page becomes a tombstone when its silo subject is observed deleted.
An operator also needs to end publication of one existing source page for an
individual interaction, for example after an author asks that their already
published comment stop being reachable. Both actions use the public tombstone
effect: the same URL answers `410`, the interaction is no longer rendered, and
every target the page ever had is re-notified so receivers can drop the
mention. The automatic path keeps its current observation behavior, while an
operator action must not let a later silo edit resurrect the page. At the same
time, delivery attempts and manual resends remain the operator's tool for
making sure receivers learn that the interaction is gone.

## Decision

`source_pages` gains a nullable `tombstone_cause` with the closed values
`silo-deleted` and `operator`. Existing tombstone rows are backfilled as
`silo-deleted`; live rows keep `NULL`. The schema version increments and a
forward migration from version 17 adds the column at schema version 18 with
the live/tombstone cause consistency constraint. The public state vocabulary
stays `live` and `tombstone`.

An **automatic tombstone** (`silo-deleted`) keeps the current behavior. It is
created when a source page refresh receives `deleted` from the extension,
stages every target for redelivery with fresh endpoint discovery, and delivers
pending work. A later fresh observation may still update the interaction or
stage target work.

An **operator tombstone** (`operator`) applies to one live source page and uses
the same transition: the page answers `410`, renders the existing tombstone
notice, clears its rendered body and targets, stages every historical target
for redelivery and rediscovers endpoints. It is triggered only from the Admin
Interactions detail page (and its RESTful `DELETE /api/source-pages/{pageId}`
soft-delete endpoint); no CLI command is added. Targetless and gone
interactions have no source page resource and are outside this operation.
A repeated DELETE of an existing tombstone is an idempotent `200` that queues
no further redelivery.

The operator tombstone is terminal for what the page says and for which
targets exist: a later observation, silo edit, history import or target
recalculation skips the interaction without changing its stored snapshot, its
page, its target set or staging a new edit notification. Target delivery state
remains mutable: ordinary retries, delivery attempts and manual resends follow
the existing rules and Admin UI. A manual resend is offered for `failed`,
`error` and `sent` targets and withheld for `skipped` and `unsent` targets; it
re-notifies the target while the page stays a tombstone.

## Consequences

The two tombstone origins are observable in the Admin API resource, and the
recording path can distinguish them by the source page row. An operator
tombstone does not delete the interaction, page or target rows; it preserves
the audit record and the delivery controls. A relike or reboost on the same
silo item id remains the same interaction, so an operator-tombstoned page
stays terminal rather than creating a new page.
