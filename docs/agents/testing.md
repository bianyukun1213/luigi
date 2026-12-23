# Testing conventions

Read this before changing tests, fixtures, listeners, or scratch-directory cleanup.

## Layout

- Test cases live under `tests/`, mirroring the production directories under `src/`. Their names end in `.test.ts`; test titles stay stable because the Admin API behavior document links to them.
- Shared test code lives under `tests/support/` in exactly one of five role categories: `fixtures/` (fixed data and builders), `doubles/` (fake implementations and recorders), `assertions/` (reusable contract checks and DOM query helpers), `generators/` (fixture renderers and writers), and `harness/` (listeners, service startup and other environment wiring).
- Admin browser-module tests execute the module graph the real page serves. `loadServedAdminPageClient` in `tests/support/harness/served-browser-modules.ts` reads the page's module entry and import map, fetches each dependency through Fastify, and lets Node execute those bytes against the test DOM. Extension browser-module tests use this harness; they import the extension source only for types.
- Tests for test support live beside the support code they cover. Production `src/` contains no test files or test support, and production code never imports from `tests/`.
- `tests/structure.test.ts` and `tests/extension/boundary.test.ts` enforce this layout and the extension boundary.
- Run `npm run fixtures:check` after changing the Telegram history bundle fixture sources; `npm run fixtures:build` regenerates the checked-in artifacts under `contracts/`.

## What accepts a change

- Run `npm test` at the default file concurrency and run the typecheck before finishing.
- A routine feature or bug fix is accepted with one green `npm test` run plus typecheck.
- Five consecutive full green `npm test` runs are the acceptance bar only for test-infrastructure changes made because of flakiness: port helpers, cleanup, retries, and the tests that exercise them. That is roughly 3–4 minutes of wall time; keep the bar off routine changes.
- Keep the default concurrency. Fix a flake at its cause; do not use `--test-concurrency` or global retries as a workaround.
- If `npm run typecheck` reports that `tsc` is not recognized, run `node node_modules/typescript/bin/tsc --noEmit`.

## Loopback listeners

- A test-owned listener that is reached through global `fetch` uses `listenOnFetchableEphemeralPort` from `src/http/fetch-port.ts`, or `startServer(t, responder)` from `tests/support/harness/local-server.ts`, which uses it. `listen(0)` can return a port Fetch refuses before connecting (6667 and 6697 were observed).
- CLI tests that need "the service is not running" use `refusingLoopbackPort(t)` from `tests/support/harness/refusing-loopback-port.ts`. It holds the port and destroys every accepted connection; probing a port and releasing it leaves a TOCTOU gap.
- The direct `.listen(0)` in `tests/delivery/guarded-fetch.test.ts` is a TLS-handshake target reached through a CONNECT tunnel and is never addressed by a URL fetch.

## Scratch directories and cleanup

- Remove test scratch directories with `removeScratchDirectory(path)` from `tests/support/harness/scratch-directory.ts`, and await it inside async hooks. It retries `EPERM`, `EBUSY`, `ENOTEMPTY`, `EMFILE` and `ENFILE` asynchronously and clears read-only bits. Synchronous retries block the event loop that releases the handle.
- `t.after` hooks run in registration order (FIFO). Register service and server stop hooks first, then the directory removal (`runningService` does both in one hook). A helper that deletes a scratch directory at creation time would delete before a later-registered stop hook runs.
- `tests/service/logging.test.ts` keeps its `chmodSync(0o444)` read-only log-file subcase. A directory at the active log-file path is not a substitute: on Windows `fs.openSync(dir, 'a')` succeeds and serve starts. The root-container limitation of mode bits remains accepted.
