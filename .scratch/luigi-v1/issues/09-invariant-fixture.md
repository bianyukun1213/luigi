# 09: invariant-fixture

**What to build:** The architecture's load-bearing invariant — that the core contains no application-specific knowledge and an extension cannot reach around the pipeline — is enforced by tests that fail when it breaks.

Two fixtures. A `hostile` extension that deliberately reproduces the prior art's known failure modes: it tries to make the permanent URL depend on its own identifier encoding, it provides a fetch path that bypasses the core's shared post-processing, and it declares an interaction type outside the closed set. Each attempt must fail. A `reference` extension whose credential flow, declared capabilities, error mapping, and poll bounds all differ from both shipped applications, so the interface is validated against more than the two applications that happen to exist.

This ticket also writes down how to add an extension, so the seam has a description that matches its tests.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] The `hostile` fixture's attempt to influence a permanent URL fails, and the URL is unaffected
- [ ] The `hostile` fixture's attempt to skip shared post-processing fails, and the interaction is processed normally
- [ ] The `hostile` fixture's declared type outside the closed set is rejected rather than rendered
- [ ] The `reference` fixture uses a credential flow that is not the default, declares a capability the shipped applications do not have, and declares poll bounds outside both applications' ranges — and all three are honored
- [ ] Swapping the two shipped extensions out for the fixtures requires no change to any core module
- [ ] A source-tree check finds no application name outside the extensions directory
- [ ] A written guide takes an author from a new application to a working extension using only the interface, and every step of it is exercised by the fixtures
