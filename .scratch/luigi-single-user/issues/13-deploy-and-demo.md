# 13: deploy-and-demo

**What to build:** `luigi` is deployable and demonstrable as a single-user self-hosted service. A fresh machine with a written configuration file and `LUIGI_ENCRYPTION_KEY` reaches a running instance following only the documentation: the docs give a complete sample configuration with every setting explained, the one required environment variable, and a reverse-proxy sample that forwards only the source-page route prefix to the loopback listener. Logs record each poll, each delivery attempt with its outcome, and each state transition, with enough context to answer why a given interaction produced nothing. The full journey — connect a fake silo account, publish, produce a source page, deliver a Webmention, view it in the loopback UI — runs locally against fake applications with no real credentials and no network access, is repeatable, and is exercised by an automated check. A source page request completes promptly while a large feed is parsed on a worker thread. Starting twice against the same data directory neither corrupts state nor double-delivers. The docs state that the service listens on loopback only, that the reverse proxy exposes only the source-page routes, and that a pre-release multi-user database is discarded with no upgrade path.

**Blocked by:** 06 (delivery-views), 07 (source-page-lifecycle), 08 (invariant-fixtures), 09 (mastodon-extension), 11 (hfeed-crawler), 12 (telegram-extension)

**Status:** done

- [x] A written deployment procedure takes a fresh machine from an empty directory to a running single-user instance using only the documentation: a complete sample configuration, `LUIGI_ENCRYPTION_KEY`, and a reverse-proxy sample forwarding only the source-page route prefix.
- [x] Every setting in the configuration file and the one environment variable are documented with purpose and whether required; a missing required value fails naming it.
- [x] The full journey — connect a fake silo account, publish, produce a source page, deliver a Webmention, view it in the loopback UI — runs locally against fake applications with no real credentials and no network access, and is repeatable.
- [x] The demonstration path is exercised by an automated check, so it cannot rot.
- [x] Logs record each poll, each delivery attempt with its outcome, and each state transition, with enough context to answer why a given interaction produced nothing.
- [x] A source page request completes promptly while a large feed is parsed on a worker thread.
- [x] Starting twice against the same data directory does not corrupt state or double-deliver.
- [x] The docs state that the service listens on loopback only, that the reverse proxy exposes only the source-page routes, and that a pre-release multi-user database is discarded rather than upgraded.
- [x] The written procedure's claims match what the automated check exercises.

## Comments

Implemented the deployment and demonstration path. `docs/deployment.md` is the
fresh-machine procedure, with the complete `luigi.config.example.json`, every
config setting and `LUIGI_ENCRYPTION_KEY`, the loopback-only and single-writer
rules, pre-release multi-user database disposal, log fields, and local demo.
`docs/reverse-proxy/` holds Caddy and nginx samples that proxy only `/i/` and
answer every other path with 404.

`npm run demo` (`src/demo/local-demo.ts`) runs the complete offline journey:
writes a temporary config and key, starts the real service, connects a fake silo
account through the real CLI paste-token flow, publishes a fake like, polls it,
serves its permanent source page, delivers through the real Webmention
transport to a fake own site, and verifies the loopback admin account and
interaction pages. `--keep-open` leaves the demo running for browser viewing.
Only loopback is permitted and the fake own-site name resolves to 127.0.0.1.

The pipeline, scheduler, delivery service, and mapping paths now emit structured
success and state-transition logs. `poll finished` reports poll totals and the
delivery summary; `delivery attempt` carries target, source, endpoint, status,
reason, error, attempts, and retry time; `target queued for redelivery`,
interaction/page/account transitions, mapping claims, and `loss window recorded`
carry their causes and periods. Items classified as nothing, own posts, policy
suppressions, and interactions reaching no own-site target each log their
account, extension, silo item, and reason.

Automated coverage was added in `src/core/lifecycle-logging.test.ts`,
`src/demo/local-demo.test.ts`, and `src/service/deployment.test.ts`. The
deployment check uses the documented default config path from a fresh
temporary directory, starts the real CLI, verifies loopback admin rejection and
the management-link cookie flow, refuses a second process with `in use`, checks
release on restart, and proves a restart does not double-deliver. It also
asserts both proxy samples contain one proxy destination inside `/i/` and no
admin route. Existing worker-thread responsiveness coverage remains in
`src/crawler/discovery-crawler.test.ts`. `npm run typecheck` and `npm test`
pass (331 tests).
