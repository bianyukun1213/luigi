# 01: single-user-core

**What to build:** The core pipeline and its store run for one user with no owner on anything. Every record is keyed by the things it belongs to — the silo account, the source page, the target — and the repository interface takes no user id. Own sites arrive as a supplied domain set instead of being read from storage. The existing walkthrough still works end to end: connect an account, poll, classify, normalize, mint a source page, compute targets against the supplied own sites, deliver, and survive a restart. The pre-release SQLite schema is rewritten as the fresh initial migration: no `users`, no `own_sites`, no `user_id` column anywhere. The in-memory and SQLite repositories enforce the same global uniqueness constraints.

This is the one wide refactor in the set: a mechanical change across record types, both repository implementations, the pipeline, the fixtures, and the existing tests. It lands green in one pass, with the existing suite updated to the single-user shapes as its proof.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] No record type, repository method, or schema table or column carries a user or owner id; the user-record and own-site repository methods are gone.
- [ ] Connecting an account takes the extension id and the credential; listing silo accounts returns them all; silo-account uniqueness is on extension plus identity account id, interaction uniqueness on silo account plus silo item id, target uniqueness on source page plus target URL.
- [ ] The pipeline computes targets and renders source pages from the own-site set it is given; a URL outside that set produces no target.
- [ ] Every existing pipeline, scheduler, delivery, SQLite, and durability behaviour still passes with the single-user shapes; the durability check still restarts a real process against a real database.
- [ ] A fresh database created by the rewritten initial migration has only the silo accounts, interactions, source pages, and targets tables with their indexes; no path from the old multi-user schema exists.
- [ ] The in-memory repository still enforces the same uniqueness constraints as SQLite.
- [ ] No user object needs to exist before an account is connected or polled.
