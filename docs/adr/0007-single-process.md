# ADR-0007: One process, with worker threads for CPU-bound work

## Status

Accepted.

## Context

The service has three roles: serving source pages over HTTP, polling silos, and delivering Webmentions. They could run in one process or in separate ones. Node runs one JavaScript thread per process but places no limit on how many processes or worker threads a deployment uses, so the choice is architectural rather than imposed by the runtime.

Two constraints interact with it. SQLite permits a single writer, and Telegram's `getUpdates` permits a single consumer — a second concurrent consumer makes the method fail. Both are per-deployment invariants, not per-process ones, so splitting roles across processes turns each from something the architecture guarantees into something that must be actively maintained.

## Decision

One `luigi` process runs all three roles. CPU-bound work — microformats2 parsing and bulk crawl processing — runs on worker threads.

## Consequences

The single-writer property of the repository (ADR-0004) holds because there is one process to hold it. The Telegram poller is the sole `getUpdates` consumer by construction. Neither invariant needs a lease table or a designated-writer rule. ADR-0012 adds an exclusive lock on the data directory so a second service process cannot start.

Node's non-blocking I/O is what makes this workable rather than merely simple: a long poll and an HTTP server coexist on one event loop, because the poll is a suspended promise rather than a blocked thread. The thing that would not coexist is CPU-bound parsing, which is why that goes to worker threads — a synchronous parse on the main thread stalls source page responses for its duration.

The cost is weaker crash isolation than separate processes would give. A worker thread crash is recoverable by the supervisor in the main process; an unhandled error in the main process takes down all three roles together.

## Alternatives considered

**Separate processes per role.** Rejected because its principal benefit — crash isolation — is largely obtainable from worker threads, while its costs land precisely on this design's two invariants: multiple processes writing SQLite need cross-process exclusion, and multiple Telegram pollers need arbitration.

## Revisit if

Source page request volume grows to the point of contending with polling for the event loop, or one self-hosted instance's user count makes polling a sustained CPU load. Splitting is then local rather than a rewrite, because the repository interface is already asynchronous (ADR-0004); the work is adding a writer lease, not changing call sites.
