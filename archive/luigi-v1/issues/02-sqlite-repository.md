# 02: sqlite-repository

**What to build:** The pipeline of 01 becomes durable. Stopping the process and starting it again leaves the source page at the same URL, the pending targets still pending, and the next poll continuing from where the last one stopped rather than replaying what it already saw.

All persistence goes through the asynchronous repository interface. The shipped implementation is SQLite in write-ahead-log mode with writes serialized through a single channel, and schema migrations applied on startup.

**Blocked by:** 01

**Status:** done

- [x] Killing the process mid-flight and restarting leaves every target row present with its previous delivery state
- [x] The source URL of an existing interaction is byte-identical before and after a restart
- [x] After a restart, the next poll resumes from the persisted cursor and does not re-enumerate interactions it already recorded
- [x] Starting against an empty data directory creates the schema and is immediately usable
- [x] Starting against a directory whose schema is older applies the migrations and leaves existing rows readable
- [x] Two writes issued concurrently both commit, and the second does not fail with a lock error
- [x] The pipeline's tests run against an in-memory implementation of the same interface with no SQLite present

## Comments

Implemented and committed. `node:sqlite`'s `DatabaseSync` is the driver, so the
default storage needs no dependency and no database server: `npm test` runs the
suite, `npm run typecheck` checks it, and nothing new has to be installed.

Where it lives:

- `src/repository/sqlite.ts` — the shipped implementation. Opening the
  repository opens the database, and opening the database migrates it.
- `src/repository/migrations.ts` — the schema and the migration runner.
- `src/repository/write-channel.ts` — the single lane every write goes down.
- `src/repository/sqlite-transaction.ts` — one write, atomically, shared with
  the migration runner.
- `src/repository/sqlite-values.ts` — the boundary between SQLite's value types
  and the records the interface promises.
- `src/repository/errors.ts` — `UniqueViolationError` and `NoSuchRecordError`,
  raised by both implementations.
- `src/core/durability.test.ts` — the pipeline across a restart, a kill, and a
  back-off.
- `src/repository/sqlite.test.ts`, `src/repository/write-channel.test.ts` —
  the storage facts the pipeline cannot express.

Decisions worth carrying into later tickets:

- **`synchronous = FULL`.** WAL plus an fsync per commit costs a fraction of a
  millisecond and this process writes a few rows per poll. Durability is what
  the store is for, so the trade is taken in that direction. `busy_timeout` and
  `foreign_keys` are set on the one connection, beside it.
- **A migration is history.** The closed vocabularies are spelled out in
  migration 1 rather than interpolated from `interaction-types.ts`, because a
  merged migration only ever lands on databases created afterwards. A test
  inserts every kind and state the code declares, which is what holds the two
  together.
- **`user_version` is the marker**, written inside the migration's own
  transaction, so a migration either lands completely or not at all. A database
  newer than the build is refused rather than read.
- **One transaction per write, on one lane.** Two repository methods can never
  be mid-transaction together, and a write that fails settles its own promise
  without poisoning the lane. Reads are single statements on the same
  connection, so they need no lane.
- **`create*` reads the row back.** A create and a get return the same shape,
  and a write that did not land is an error rather than a record that was never
  stored.
- **Timestamps are epoch milliseconds**, so ranges are compared in SQLite.
  `links` and the silo identity are JSON; `identity_account` is a derived column
  that backs the uniqueness the identity JSON cannot express on its own.
- **Lists come back in `rowid` order**, which is insertion order, matching the
  in-memory implementation. The delivery loop therefore attempts targets in the
  order they were computed.
- **Both stores raise the same errors.** The in-memory fake is not more
  forgiving than the shipped store on any of the six uniqueness constraints, and
  a test drives both through all six and compares the words.
- **`Walkthrough.repo` is typed `Repository`,** not `InMemoryRepository`, which
  is what let the durability tests put the shipped store behind the same seam
  without changing a pipeline test.

Deferred, deliberately:

- **The composition root is ticket 12's.** `close()` is idempotent and awaits
  queued writes, and it is deliberately not on the `Repository` interface:
  lifecycle is not persistence, and the one place that chooses an implementation
  is the one place that can close it.
- **Cross-process `SQLITE_BUSY` rests on the busy timeout.** A second process is
  waited out rather than retried; no test holds the write lock from outside this
  process, because the shipped configuration never has two.
- **Credential encryption is ticket 07's.** The `credential` column stores
  whatever it is given, which today is the plaintext token.
- **The lane is the seam for a worker thread.** Nothing here needs one at a few
  rows per poll, and ADR-0007 already puts the CPU-bound work elsewhere.

Reviewed on both axes (standards and spec) before committing. What that review
changed, and what it left alone:

- **Fixed.** A duplicate `opaque_id` was reported as an interaction clash;
  both source-page constraints now report themselves. The `conflict` helper is
  gone in favour of naming the constraint at each site. The transaction wrapper
  is shared with the migration runner instead of duplicated. The closed
  vocabularies are now *checked* on decode rather than cast, so a row holding a
  kind the core cannot render is an error rather than a value that reaches the
  renderer. The older-schema test builds a real v1 database through the
  repository rather than hand-mangling a current one. Unused exports were
  un-exported, and the encode helpers are named `bind*` so they do not read like
  their decode counterparts.
- **Declined.** A generic insert/update helper over the nine write methods: the
  SQL is per table and the conflict mapping is per constraint, so the
  parameterised version would trade readable statements for indirection. And a
  field added to a record still touches the schema, the statements and the row
  mapper — that is what a relational mapping is, not shotgun surgery.
- **A reviewer finding that did not hold.** A duplicate `addOwnSite` does not
  succeed silently: the primary key refuses it and both implementations raise
  the same error. It was checked by running it, and the parity test now proves
  it rather than asserting it.
