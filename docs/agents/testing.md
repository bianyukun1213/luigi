# Testing conventions

Read this before changing tests, fixtures, listeners, or scratch-directory cleanup.

## What accepts a change

- Run `npm test` at the default file concurrency and run the typecheck before finishing.
- A routine feature or bug fix is accepted with one green `npm test` run plus typecheck.
- Five consecutive full green `npm test` runs are the acceptance bar only for test-infrastructure changes made because of flakiness: port helpers, cleanup, retries, and the tests that exercise them. That is roughly 3–4 minutes of wall time; keep the bar off routine changes.
- Keep the default concurrency. Fix a flake at its cause; do not use `--test-concurrency` or global retries as a workaround.
- If `npm run typecheck` reports that `tsc` is not recognized, run `node node_modules/typescript/bin/tsc --noEmit`.

## Loopback listeners

- A test-owned listener that is reached through global `fetch` uses `listenOnFetchableEphemeralPort` from `src/http/fetch-port.ts`, or `startServer(t, responder)` from `src/fixtures/local-server.ts`, which uses it. `listen(0)` can return a port Fetch refuses before connecting (6667 and 6697 were observed).
- CLI tests that need "the service is not running" use `refusingLoopbackPort(t)` from `src/fixtures/refusing-loopback-port.ts`. It holds the port and destroys every accepted connection; probing a port and releasing it leaves a TOCTOU gap.
- The direct `.listen(0)` in `src/delivery/guarded-fetch.test.ts` is a TLS-handshake target reached through a CONNECT tunnel and is never addressed by a URL fetch.

## Scratch directories and cleanup

- Remove test scratch directories with `removeScratchDirectory(path)` from `src/fixtures/scratch-directory.ts`, and await it inside async hooks. It retries `EPERM`, `EBUSY`, `ENOTEMPTY`, `EMFILE` and `ENFILE` asynchronously and clears read-only bits. Synchronous retries block the event loop that releases the handle.
- `t.after` hooks run in registration order (FIFO). Register service and server stop hooks first, then the directory removal (`runningService` does both in one hook). A helper that deletes a scratch directory at creation time would delete before a later-registered stop hook runs.
- `src/service/logging.test.ts` keeps its `chmodSync(0o444)` read-only log-file subcase. A directory at the active log-file path is not a substitute: on Windows `fs.openSync(dir, 'a')` succeeds and serve starts. The root-container limitation of mode bits remains accepted.
