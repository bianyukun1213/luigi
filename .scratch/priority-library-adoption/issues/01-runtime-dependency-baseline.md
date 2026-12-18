# 01: Runtime dependency baseline

**What to build:** Establish the approved runtime dependency manifest before any behavior changes land. Move `microformats-parser` from development dependencies to runtime dependencies, add the adopted libraries (`@aws-sdk/client-s3`, `parse5`, `html-to-text`, `fast-xml-parser`, `winston`, `winston-daily-rotate-file`) under runtime dependencies, and update the lockfile. Production-only installation must be able to resolve every production import. This ticket changes packaging only; no runtime behavior changes yet.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `microformats-parser` appears under `dependencies` and no longer under `devDependencies`.
- [ ] All six adopted libraries are declared under `dependencies` with matching lockfile entries and integrity data.
- [ ] No on-demand libraries, unused SDK bundles, parser forks or replacement type shims are added.
- [ ] A production-only dependency install resolves all production imports that use the moved/adopted packages; type checking and the existing test suite pass with the updated manifest.
- [ ] No source behavior is intentionally changed by this ticket.

