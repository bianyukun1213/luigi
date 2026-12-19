# 04: Author-level avatar jobs, uploads and fan-out

**What to build:** Move the durable avatar job from one interaction to one author. An author observation carrying bytes or a descriptor updates that author's single job through the existing validate, download, upload, attempt and backoff lifecycle. One refresh or observation downloads, validates and uploads at most one image per author; the content-addressed public avatar URL and author avatar version are copied into every live interaction snapshot of that author. A completion for a superseded author avatar version is discarded; newer observations replace or cancel pending work as today; an author with no live page runs no avatar work. A missing avatar candidate preserves the last uploaded URL, and no avatar storage still means no avatar network work and existing URLs stay. Store avatar jobs against authors in the fresh schema and remove the per-interaction job shape. Keep existing image validation, size/format limits, S3 upload, proxy and retry behaviour.

**Blocked by:** 02 — Author records, native ids and the authors list

**Status:** ready-for-agent

- [ ] A new observation with valid avatar bytes or a descriptor creates or replaces one durable job for the author, not one per interaction; the job survives SQLite reopen.
- [ ] One author refresh/observation performs one download, validation and upload path and copies the resulting public URL/version into every live snapshot of that author.
- [ ] A stale completion from an older author avatar version is discarded; a newer observation supersedes pending work; tombstoned pages and authors with no live page are not updated and run no avatar work.
- [ ] A missing candidate keeps the last uploaded URL; avatar storage disabled means no avatar requests and existing URLs stay.
- [ ] Fresh schema and both repositories share the author-scoped contract; existing avatar pipeline, durability, extension and S3 tests are updated and pass; typecheck and the full suite pass.
