# 13: deploy-and-demo

**What to build:** `luigi` is deployable and demonstrable as a single-user self-hosted service. A fresh machine with a written configuration file and `LUIGI_ENCRYPTION_KEY` reaches a running instance following only the documentation: the docs give a complete sample configuration with every setting explained, the one required environment variable, and a reverse-proxy sample that forwards only the source-page route prefix to the loopback listener. Logs record each poll, each delivery attempt with its outcome, and each state transition, with enough context to answer why a given interaction produced nothing. The full journey — connect a fake silo account, publish, produce a source page, deliver a Webmention, view it in the loopback UI — runs locally against fake applications with no real credentials and no network access, is repeatable, and is exercised by an automated check. A source page request completes promptly while a large feed is parsed on a worker thread. Starting twice against the same data directory neither corrupts state nor double-delivers. The docs state that the service listens on loopback only, that the reverse proxy exposes only the source-page routes, and that a pre-release multi-user database is discarded with no upgrade path.

**Blocked by:** 06 (delivery-views), 07 (source-page-lifecycle), 08 (invariant-fixtures), 09 (mastodon-extension), 11 (hfeed-crawler), 12 (telegram-extension)

**Status:** ready-for-agent

- [ ] A written deployment procedure takes a fresh machine from an empty directory to a running single-user instance using only the documentation: a complete sample configuration, `LUIGI_ENCRYPTION_KEY`, and a reverse-proxy sample forwarding only the source-page route prefix.
- [ ] Every setting in the configuration file and the one environment variable are documented with purpose and whether required; a missing required value fails naming it.
- [ ] The full journey — connect a fake silo account, publish, produce a source page, deliver a Webmention, view it in the loopback UI — runs locally against fake applications with no real credentials and no network access, and is repeatable.
- [ ] The demonstration path is exercised by an automated check, so it cannot rot.
- [ ] Logs record each poll, each delivery attempt with its outcome, and each state transition, with enough context to answer why a given interaction produced nothing.
- [ ] A source page request completes promptly while a large feed is parsed on a worker thread.
- [ ] Starting twice against the same data directory does not corrupt state or double-deliver.
- [ ] The docs state that the service listens on loopback only, that the reverse proxy exposes only the source-page routes, and that a pre-release multi-user database is discarded rather than upgraded.
- [ ] The written procedure's claims match what the automated check exercises.
