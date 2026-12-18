# 08: invariant-fixtures

**What to build:** Two fixture extensions and an extension-author guide enforce the seam. A `hostile` extension deliberately reproduces the prior art's known failure modes — it tries to influence a permanent source-page URL through its identifier encoding, provides a fetch path that bypasses the core's shared post-processing, and declares an interaction type outside the closed vocabulary; each attempt fails and the interaction is processed normally. A `reference` extension uses a credential flow other than the default, declares a capability the shipped applications do not have, and declares poll bounds outside both real applications' ranges; all are honoured. Swapping in either fixture requires no core change, and the core source contains no application name. A written guide takes an author from a new application to a working extension using only the interface, and every step is exercised by the fixtures.

**Blocked by:** 01 (single-user-core)

**Status:** ready-for-agent

- [ ] The `hostile` fixture's attempt to influence a permanent URL fails, and the URL is unaffected.
- [ ] The `hostile` fixture's attempt to skip shared post-processing fails, and the interaction is processed normally.
- [ ] The `hostile` fixture's declared type outside the closed set is rejected rather than rendered.
- [ ] The `reference` fixture uses a non-default credential flow, declares a capability the shipped applications lack, and declares poll bounds outside both real applications' ranges — and all three are honoured.
- [ ] Swapping in either fixture requires no change to any core module.
- [ ] A source-tree check finds no application name outside the extensions area.
- [ ] The written extension-author guide takes an author from a new application to a working extension using only the interface, and every step of it is exercised by the fixtures.
