# ADR-0012: Administration is local and token-guarded, and the service process is the only writer

## Status

Accepted. Amends the consequence in ADR-0007 that no lock is needed. Amended by
ADR-0015: admin routes follow the configured base path. Amended by ADR-0016
and ADR-0017: the listener may bind any configured network address.
Amended by ADR-0028: the management token comes from `LUIGI_ADMIN_TOKEN` in
the environment, and the CLI reads it from the same variable.

## Context

With no login (ADR-0009) the operator still needs to connect and disconnect silo accounts, see account and delivery state, resend a failed delivery, and read a Telegram loss window. Two ways in are settled: a CLI for credential operations, and a minimal read-mostly web UI on the loopback interface.

The SQLite write channel is serialized inside one process, and the single-writer and single-`getUpdates`-consumer invariants hold because one process holds them. A CLI that opened the database directly while the service ran would be a second writer, and a second `luigi` process would be a second consumer.

Source pages must be publicly fetchable, while nothing else should be.

## Decision

The service process is the only process that opens the database for writing.

- The service listens on the loopback interface only. One HTTP listener serves the source pages, the web UI, and the JSON admin API. A reverse proxy in front of it is the public face and forwards only the source-page routes; admin routes are reachable from the local machine alone.
- Admin routes require a management token configured in the service's environment as `LUIGI_ADMIN_TOKEN` (ADR-0028). The CLI sends it in an `Authorization` header on every request.
- The browser enters through a management link the CLI prints, with the token as the `/admin?token=…` query parameter. A valid first visit sets an `HttpOnly`, `SameSite=Strict` cookie and redirects to the same address without the token. Every later browser request carries that cookie. There is no login page and no session store; the cookie value is the token.
- The CLI is a local client of the running service. It reaches the service on the loopback admin routes and every command it issues is executed inside the service process. It reads the token from `LUIGI_ADMIN_TOKEN` in its own environment.
- At startup the service takes an exclusive lock on its data directory. A second service process fails fast with a message saying the data directory is already in use.

## Consequences

A stale lock cannot outlive the process that took it: the lock is the operating system's hold on the data directory, so a crash releases it.

The CLI only works while the service is running. There is no offline mode to maintain, and no second write path to test.

## Alternatives considered

**CLI writes SQLite directly.** Rejected: two processes writing would break the single-writer invariant and reintroduce busy handling and cross-process exclusion.

**Offline-only CLI that requires stopping the service.** Rejected: resending a failed delivery or reconnecting an account would interrupt polling and source page serving.
