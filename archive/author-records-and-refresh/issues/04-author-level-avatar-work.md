# 04: Author-level avatar jobs, uploads and fan-out

**What to build:** Move the durable avatar job from one interaction to one author. An author observation carrying bytes or a descriptor updates that author's single job through the existing validate, download, upload, attempt and backoff lifecycle. One refresh or observation downloads, validates and uploads at most one image per author; the content-addressed public avatar URL and author avatar version are copied into every live interaction snapshot of that author. A completion for a superseded author avatar version is discarded; newer observations replace or cancel pending work as today; an author with no live page runs no avatar work. A missing avatar candidate preserves the last uploaded URL, and no avatar storage still means no avatar network work and existing URLs stay. Store avatar jobs against authors in the fresh schema and remove the per-interaction job shape. Keep existing image validation, size/format limits, S3 upload, proxy and retry behaviour.

**Blocked by:** 02 — Author records, native ids and the authors list

**Status:** done

- [x] A new observation with valid avatar bytes or a descriptor creates or replaces one durable job for the author, not one per interaction; the job survives SQLite reopen.
- [x] One author refresh/observation performs one download, validation and upload path and copies the resulting public URL/version into every live snapshot of that author.
- [x] A stale completion from an older author avatar version is discarded; a newer observation supersedes pending work; tombstoned pages and authors with no live page are not updated and run no avatar work.
- [x] A missing candidate keeps the last uploaded URL; avatar storage disabled means no avatar requests and existing URLs stay.
- [x] Fresh schema and both repositories share the author-scoped contract; existing avatar pipeline, durability, extension and S3 tests are updated and pass; typecheck and the full suite pass.

## Comments

Implemented on ticket work commit `5517860` (ticket branch merge commit
`ccc2409ff6c285032f57f0fc75377f635557e0bb`) and merged into
`feat/author-records-and-refresh` in merge commit
`5aec7cfeef798e260a997c2686e6d13b488ef869`. The ticket branch merged ticket 03's
integration tip and resolved overlaps between text fan-out and author avatar work.

The fresh schema stores avatar URL/version on the author and moves the durable
avatar job to the author (no per-interaction job). One job per author drives the
existing download, validation, content-addressed upload, attempt and retry
lifecycle; the public URL and author avatar version are copied to every live
interaction snapshot. Superseded completions are discarded, newer observations
replace or cancel pending work, tombstoned pages and authors with no live page do
no avatar work, a missing candidate keeps the last uploaded URL and disabled avatar
storage performs no avatar network work. Added author-scoped repository operations
in both SQLite and memory with reopen durability; existing avatar pipeline,
durability, extension and S3 tests were updated.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
658/658 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 707/707 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
