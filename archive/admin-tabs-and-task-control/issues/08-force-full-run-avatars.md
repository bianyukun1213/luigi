# 08: Force full run — avatars

**What to build:** The avatars task gains force semantics through its task row checkbox and the run API. A forced avatars pass processes every queued avatar job regardless of `nextAttemptAt`, keeping the normal download, validation, upload, version checks, attempt counting and failure backoff. Ordinary `Run now` still processes only due jobs, and the avatars row remains disabled with no trigger controls when avatar storage is not configured. The repository gains a way to list all avatar jobs ignoring time, with SQLite and in-memory implementations returning the same jobs in the same order.

**Blocked by:** 04 — Force full run — shared loop plumbing and account polling

**Status:** done

- [x] The enabled avatars row shows the `Force full run` checkbox (unchecked by default) and `force: true` is accepted for the avatars task.
- [x] A forced avatars pass processes every queued avatar job regardless of `nextAttemptAt`, without waiting for the scheduled delay.
- [x] Normal download, validation, content-addressed upload, version advancement, attempt counting, failure backoff and summary accounting still apply; a failure schedules its next attempt through the normal backoff.
- [x] An ordinary avatars `Run now` still processes only due jobs; when avatar storage is absent the avatars row stays disabled and force requests answer 409.
- [x] Repository support lists all avatar jobs ignoring time with identical ordering and behaviour in both SQLite and in-memory implementations.
- [x] Tests cover forced vs ordinary job selection, failure/backoff behaviour and both repository implementations. `npm run typecheck` and `npm test` pass.

## Comments

Implemented on ticket commit `5d19de20329e862cdabe747d085e9a1acede5e3a` (ticket
tip `aad78b4a04f2ed566792f18819785094f23b258c`) and merged into
`feat/admin-tabs-and-task-control` in merge commit
`6fa2df3f9e0689803209b17569b16b73665908eb`.

Avatar force support: new repository `listAllAvatarJobs()` (both SQLite and
memory, identical `nextAttemptAt ASC, createdAt ASC, id ASC` ordering, with
contract tests). `runAvatarJobs`, `AvatarWorker.runOnce` and
`Pipeline.runAvatarJobs` accept `{ force }`; forced passes process every
queued job regardless of `nextAttemptAt`, while ordinary passes use due jobs.
Download, validation, content-addressed upload, version checks, attempts,
failure backoff and summaries stay unchanged. The enabled avatars descriptor has
`forceSupported: true` and renders the unchecked `Force full run` checkbox;
with avatar storage absent the avatars row stays disabled with no controls and
answers 409.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
788/788 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 802/802 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
