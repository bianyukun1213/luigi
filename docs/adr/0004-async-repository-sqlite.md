# ADR-0004: Pluggable storage behind an async repository interface, SQLite by default

## Status

Accepted.

## Context

The service has three concurrent writers — polling, authentication callbacks, and source page rendering — plus a delivery loop that must survive restarts. The prior art splits between a managed datastore on a cloud platform and a client/server database with an external worker process; neither is a good fit for a self-hosted service that should install without additional infrastructure.

## Decision

All persistence goes through an asynchronous repository interface. The only shipped implementation is SQLite, running in WAL mode, with writes serialized through a single channel.

## Consequences

The interface is async from the start even though the SQLite implementation could satisfy a synchronous signature, because switching to a client/server database later would otherwise change every call site.

Serializing writes through one channel keeps busy-handling and retry logic in one place instead of scattering it across repository methods. The tradeoff is that write throughput has a single-lane ceiling, which is far above what a self-hosted instance produces.

The state machine's guarantee — that a target row is never removed while its source page lives — is what makes the specification's re-send-on-update requirement satisfiable, and it depends on writes being durable rather than queued in memory. A scheduler alone is not sufficient, because it does not persist its state across a crash.

## Alternatives considered

**A durable queue system with an external broker.** Rejected for the default configuration, since it adds an operational dependency to a service whose main advantage is installing without one. The repository interface keeps it available.

**A synchronous interface.** Rejected purely on migration cost: it would force every call site to change signature at the moment storage changes.
