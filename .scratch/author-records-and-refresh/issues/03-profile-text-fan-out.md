# 03: Share latest name, handle and profile URL across live pages

**What to build:** Make every successful profile observation feed the shared author profile. A poll item or source-page refetch that supplies an author profile updates that author's latest display name, handle and profile URL and copies changed fields into every live interaction snapshot of that author. Rendering stays on the interaction's own snapshot. Writes for one author are serialized; an unchanged profile writes nothing and advances no version. A missing or empty text field clears that snapshot field using the existing absent-clears rule so the page falls back through display name, handle and author identity. Tombstoned interactions and other authors' pages are untouched. Profile-only changes update stored snapshots and rendered bytes/ETag and never stage any target for Webmention redelivery. The same internal author-profile write path must be usable by the later author refresh operation.

**Blocked by:** 02 — Author records, native ids and the authors list

**Status:** ready-for-agent

- [ ] Observing one interaction by an author updates the latest profile and every live snapshot of that author without refetching the other interactions; other authors and tombstoned pages do not change.
- [ ] Simultaneous observations for one author are serialized; an unchanged profile performs no write and no version advance.
- [ ] Missing display name, handle or profile URL clears that field on snapshots and the rendered page uses display name → handle → author identity fallback.
- [ ] The page's bytes and ETag change on a profile-only update, and no delivery target is staged or attempted for that change.
- [ ] Poll and source-page refetch tests cover fan-out, absent fields, unchanged writes, tombstoned pages and no redelivery; existing rendering tests pass; typecheck and the full suite pass.
