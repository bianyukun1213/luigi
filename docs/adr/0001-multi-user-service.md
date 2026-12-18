# ADR-0001: `luigi` is a multi-user service

## Status

Superseded by ADR-0009.

## Context

The prior art splits on this. Bridgy is a hosted multi-user service where the operator registers one OAuth application per silo and holds every user's tokens; single-user self-hosted IndieWeb tools tend to keep credentials in a config file. The decision has to be made before the first persisted row, because it determines whether every table needs an owner column and whether credentials are configuration or stored secrets.

The initial recommendation during design was the opposite of what was decided: a single-user daemon structured so multi-user could be added later, on the grounds that it avoids per-silo application registration and review, avoids a user table, and keeps credentials in a config file.

## Decision

`luigi` is a multi-user service from the first version. Every persisted record is keyed by an owning user, and every credential is a stored, encrypted secret rather than a configuration value.

## Consequences

Two obligations arrive immediately and cannot be deferred:

- **Per-user credential storage with encryption at rest**, since a database backup would otherwise leak every user's tokens. See ADR-0006.
- **A login mechanism.** IndieAuth via an external login service is the choice; it requires `luigi` to run its own authorization and token endpoints, because the external service verifies the user's identity but does not issue `luigi`'s session. See ADR-0005.

It also unblocks a per-user registration step for own-site domains, and makes the multi-account model load-bearing rather than theoretical.

## Alternatives considered

**Single-user daemon, structured for later multi-user.** Rejected because the "keep an owner column anyway" hedge covers the schema but not the two obligations above — the login mechanism and credential encryption are both first-class components that would land as retrofits.
