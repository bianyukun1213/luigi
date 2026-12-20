# ADR-0009: `luigi` is a single-user, single-instance service

## Status

Accepted. Supersedes ADR-0001 and the login half of ADR-0005.

Amended by ADR-0028: deployment secrets, including the management token and
silo-application client secrets, come from environment variables, and the JSON
configuration file holds non-secret settings only.

## Context

The first direction made `luigi` a multi-user service from the first version: a user table, an owner on every persisted record, IndieAuth login with its own authorization and token endpoints, sessions, and per-user domain verification. That direction was chosen to avoid retrofitting a login later.

The direction changed: `luigi` should be less complex. The core-plus-extension split stays exactly as it is: the extension contract of ADR-0002 and ADR-0008 is unchanged, including the three `CredentialFlow` kinds. One deployment serves the person who runs it.

## Decision

One `luigi` instance serves exactly one user: the person who runs it. `luigi` has no user entity, no login, no session, and no owner on any record. Records are keyed by the things they belong to — the silo account, the source page, the target — and the repository API takes no user id.

One user may connect several silo accounts, on the same silo or on different ones. `user` and `silo account` stay distinct terms.

## Consequences

- `UserRecord`, every `userId` field, the `users` table, and all IndieAuth endpoints and session material disappear.
- Own-site domains come from configuration, not from a login: see ADR-0010.
- Credentials are still encrypted at rest, with a single key: see ADR-0011.
- Configuration is one hand-written JSON file holding non-secret settings: `ownSites`, `publicUrl`, `dataDir`, the listen address, and extension and storage structure; deployment secrets come from environment variables (ADR-0028). It is read once at startup; an invalid file, a missing required setting, or an empty `ownSites` fails startup naming the setting, and a change takes a restart. There is no `init` command.
- Administration is a CLI (connect and disconnect accounts, start the service) plus a loopback web UI served by the same process (read-only views of accounts, interactions, deliveries, loss windows, and manual resend). The CLI is a client of the running service: see ADR-0012.
- The pre-release SQLite schema is rewritten as a new initial migration. There is no upgrade path from the multi-user schema.

## Alternatives considered

**Keep an owner column and a singleton user row for a later multi-user return.** Rejected: it preserves the shape that makes every query, record, and test carry an owner for a case that is now out of scope.

**Single user, still behind a login.** Rejected: the person who can edit the configuration already controls the instance, so a login guards nothing the operator does not already hold.
