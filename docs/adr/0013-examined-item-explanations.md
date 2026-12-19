# ADR-0013: Examined interactions that sent nothing have a process-local explanation window

## Status

Accepted. Clarifies the silent-drop decision in ADR-0008 and the no-record rule
in the single-user spec.

Amended by ADR-0023: the own-action refusal is removed; the explanation window
shows non-public refusals and blocklist refusals, the latter carrying their
channel scope.

## Context

The admin UI needs to show why an interaction it examined produced no
Webmention. ADR-0008 and the single-user spec say that a refused interaction
gets no stored interaction record, and that a null-classified item gets no
record or audit trail beyond a log line. Persisting these items would grow the
store with records nothing else reads, and would add a table for refused
interactions alone.

A recorded interaction that has a source page but no target is already
explainable from its persisted interaction, source page, and target rows. The
remaining cases are interactions the core refused before recording them (a
non-public interaction or the user's own action).

## Decision

Refused interactions still get no interaction, source-page, or target record;
this decision adds no schema change. The pipeline keeps a bounded in-memory
feed of the latest 200 refused interactions with their reason, author identity,
body, and the time they were examined. The admin interaction views show this
feed as a recent, process-local explanation window. It is cleared on restart
and never written to the store.

Null-classified items and own posts are not added to the feed: a null item is
not an interaction, and an own post is already stored as an own-post record and
is never a Webmention. Interactions that were recorded but matched no configured
own site are explained from their persisted rows instead.

## Consequences

This decision leaves the schema alone and adds no table for refused items; a
quiet poll does not grow the database with them. The separate syndication
mapping ticket later adds `syndication_mappings` for persisted copy-to-post
pairs, which this explanation window neither reads nor writes. The explanation
window is lossy across restarts and keeps only the latest 200 entries; the UI
states this. The operator log remains the durable account of every examined item.
