# 12: integrate-and-harden

**What to build:** `luigi` is deployable and demonstrable: one process serves the interface, polls, and delivers; a fresh install is configured from documented environment variables alone; and the whole journey runs end to end locally against fake applications.

One process runs the HTTP server, the poll loop, and delivery. CPU-bound work runs on worker threads so a parse cannot stall source-page responses. Every environment variable is documented with its purpose and whether it is required.

**Blocked by:** 04, 05, 08, 10, 11

**Status:** ready-for-agent

- [ ] One process serves source pages, the interface, the authorization endpoints, the poll loop, and delivery, and stays responsive while a large feed is parsed
- [ ] A source page request completes promptly while parsing is in progress on a worker thread
- [ ] Every environment variable needed to start is documented, and starting with one missing names the variable and its purpose rather than failing obscurely
- [ ] A written deployment procedure takes a fresh machine to a running instance using only the documentation
- [ ] The full journey — sign in, connect an account, publish, receive a Webmention — runs locally against fake applications with no real credentials and no network access, and is repeatable
- [ ] The demonstration path is exercised by an automated check, so it cannot rot
- [ ] Logs record each poll, each delivery attempt with its outcome, and each state transition, with enough context to answer why a given interaction produced nothing
- [ ] Starting twice against the same data directory does not corrupt state or double-deliver
