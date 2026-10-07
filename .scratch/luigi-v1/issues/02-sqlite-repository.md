# 02: sqlite-repository

**What to build:** The pipeline of 01 becomes durable. Stopping the process and starting it again leaves the source page at the same URL, the pending targets still pending, and the next poll continuing from where the last one stopped rather than replaying what it already saw.

All persistence goes through the asynchronous repository interface. The shipped implementation is SQLite in write-ahead-log mode with writes serialized through a single channel, and schema migrations applied on startup.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Killing the process mid-flight and restarting leaves every target row present with its previous delivery state
- [ ] The source URL of an existing interaction is byte-identical before and after a restart
- [ ] After a restart, the next poll resumes from the persisted cursor and does not re-enumerate interactions it already recorded
- [ ] Starting against an empty data directory creates the schema and is immediately usable
- [ ] Starting against a directory whose schema is older applies the migrations and leaves existing rows readable
- [ ] Two writes issued concurrently both commit, and the second does not fail with a lock error
- [ ] The pipeline's tests run against an in-memory implementation of the same interface with no SQLite present
