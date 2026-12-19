# 03: Share latest name, handle and profile URL across live pages

**What to build:** Make every successful profile observation feed the shared author profile. A poll item or source-page refetch that supplies an author profile updates that author's latest display name, handle and profile URL and copies changed fields into every live interaction snapshot of that author. Rendering stays on the interaction's own snapshot. Writes for one author are serialized; an unchanged profile writes nothing and advances no version. A missing or empty text field clears that snapshot field using the existing absent-clears rule so the page falls back through display name, handle and author identity. Tombstoned interactions and other authors' pages are untouched. Profile-only changes update stored snapshots and rendered bytes/ETag and never stage any target for Webmention redelivery. The same internal author-profile write path must be usable by the later author refresh operation.

**Blocked by:** 02 — Author records, native ids and the authors list

**Status:** done

- [x] Observing one interaction by an author updates the latest profile and every live snapshot of that author without refetching the other interactions; other authors and tombstoned pages do not change.
- [x] Simultaneous observations for one author are serialized; an unchanged profile performs no write and no version advance.
- [x] Missing display name, handle or profile URL clears that field on snapshots and the rendered page uses display name → handle → author identity fallback.
- [x] The page's bytes and ETag change on a profile-only update, and no delivery target is staged or attempted for that change.
- [x] Poll and source-page refetch tests cover fan-out, absent fields, unchanged writes, tombstoned pages and no redelivery; existing rendering tests pass; typecheck and the full suite pass.

## Comments

Implemented on ticket commit `05bd7cfc8aac34f32cf263a3e74564fd43ebf444` and merged
into `feat/author-records-and-refresh` in merge commit
`881d3cad752ea3e9cd3f357d2be7a95a3873ac09` (no conflicts).

Added the shared serialized `Repository.applyAuthorProfile` write path used by
both poll recording and source-page refetch (and later author refresh). It updates
the author's latest display name, handle and profile URL and fans changed fields
out to every live interaction snapshot, clears absent/empty text fields, writes
nothing for an unchanged profile, leaves tombstones and other authors untouched
and updates page bytes/ETag without staging any Webmention redelivery. Rendering
still reads only the interaction snapshot; interactions without an author keep
their per-interaction behaviour.

Verification after ticket merge: `npm run typecheck` passed; `npm test` passed
649/649 tests.

Final verification on the merged integration branch after review fixes: `npm run typecheck` passed; `npm test` passed 707/707 tests with 0 failures, 0 cancelled, 0 skipped, 0 todo.
