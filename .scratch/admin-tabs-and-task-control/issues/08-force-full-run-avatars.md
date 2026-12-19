# 08: Force full run — avatars

**What to build:** The avatars task gains force semantics through its task row checkbox and the run API. A forced avatars pass processes every queued avatar job regardless of `nextAttemptAt`, keeping the normal download, validation, upload, version checks, attempt counting and failure backoff. Ordinary `Run now` still processes only due jobs, and the avatars row remains disabled with no trigger controls when avatar storage is not configured. The repository gains a way to list all avatar jobs ignoring time, with SQLite and in-memory implementations returning the same jobs in the same order.

**Blocked by:** 04 — Force full run — shared loop plumbing and account polling

**Status:** ready-for-agent

- [ ] The enabled avatars row shows the `Force full run` checkbox (unchecked by default) and `force: true` is accepted for the avatars task.
- [ ] A forced avatars pass processes every queued avatar job regardless of `nextAttemptAt`, without waiting for the scheduled delay.
- [ ] Normal download, validation, content-addressed upload, version advancement, attempt counting, failure backoff and summary accounting still apply; a failure schedules its next attempt through the normal backoff.
- [ ] An ordinary avatars `Run now` still processes only due jobs; when avatar storage is absent the avatars row stays disabled and force requests answer 409.
- [ ] Repository support lists all avatar jobs ignoring time with identical ordering and behaviour in both SQLite and in-memory implementations.
- [ ] Tests cover forced vs ordinary job selection, failure/backoff behaviour and both repository implementations. `npm run typecheck` and `npm test` pass.
