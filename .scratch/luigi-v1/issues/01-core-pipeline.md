# 01: core-pipeline

**What to build:** The whole path from "an interaction exists on another application" to "a source page serving it is live and its targets have delivery states", running in-process against a fake extension, with no network.

This ticket is the executable form of the extension boundary. It delivers: the extension interface and its registry; a fake extension fixture; the walkthrough that connects an account, polls, classifies, normalizes, mints a source page, computes targets against the user's verified own sites, and advances each target's delivery state; and the source page rendered as microformats2 HTML carrying the correct property for each of the six interaction types.

Deliveries are advanced against a no-op transport in this ticket — nothing is actually sent. Real delivery is 03.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Registering two extensions with the same identifier fails, so the registry cannot silently lose one
- [x] A poll over a fixture containing one reply, one like, one boost, one bookmark, one unclassified mention, and one of the user's own posts yields five interactions and one own post, with the own post stored as such and the unclassifiable items stored nowhere
- [x] An interaction whose links point only at domains that are not the user's own sites produces no target and sends nothing
- [x] An interaction whose links include the user's own site produces exactly one target per distinct own-site URL
- [x] Each of the six interaction types renders on its source page as the matching microformats2 property
- [x] The source page contains a link whose target attribute parses to exactly the target URL, with no normalization in between
- [x] A target moves unsent → sent on a 2xx, → skipped when no endpoint is found, → failed on a client error, → error on a server error, and error is retried
- [x] The fake fixture extension records every value it is handed, and no recorded value is a URL that `luigi` serves
- [x] Re-polling an unchanged fixture re-sends nothing and creates no duplicate interaction or source page
- [x] The interface admits a silo whose native identifiers contain slashes without any core change

## Comments

Implemented and committed. Node 24 runs the TypeScript directly, so there is no
build step: `npm test` runs the suite, `npm run typecheck` checks it.

Where it lives:

- `src/extension/interface.ts`, `src/extension/registry.ts` — the contract and the
  registry. A duplicate id throws and the first registration is retained.
- `src/repository/interface.ts`, `src/repository/memory.ts` — the asynchronous
  repository and the in-memory implementation, enforcing the same uniqueness
  constraints the SQLite schema will (`(account, silo item id)`, `(page, target
  url)`, one page per interaction, one account per silo identity).
- `src/core/` — the interaction-type table and its microformats2 properties,
  domain-level own-site matching, target computation, edit detection, the
  microformats2 source page, and the walkthrough that ties them together.
- `src/delivery/` — the transport contract, the delivery state machine with
  back-off, and the no-op transport this ticket is delivered against.
- `src/fixtures/` — the recording fake extension, the walkthrough harness, and
  the test doubles. Ticket 12's local demonstration runs on the same pieces.

Decisions worth carrying into later tickets:

- **Target computation is a union.** Every link on a verified own site becomes a
  target, whatever the silo's attribution; the role only decides which target
  carries the interaction type's property on the page. A URL is never rewritten:
  domain matching parses it, and nothing else does.
- **A source page is never rendered from the target rows.** The interaction
  record carries its current links, so a link removed by an edit stops being
  rendered while its target row survives — which is what 05 needs. That
  invariant is locked by a test here rather than left to 05's re-notification
  tests.
- **An absent `nextCursor` leaves the stored cursor alone**; returning `''`
  clears it. The core hands the cursor back unread, so it cannot know that
  absence means "forget my mark".
- **Own-site matching canonicalizes at the set, not at the comparison.**
  `ownDomainsFrom` produces the only accepted shape of the verified set, so a
  domain stored as a URL or in mixed case still matches.
- **An item classified as `null`, a non-public interaction, and the user's own
  action get no record at all**; the log line is the whole audit trail (ADR-0008).
- **The interaction vocabulary is spelled once**, in
  `src/core/interaction-types.ts`; the extension contract re-exports it, because
  ADR-0002 makes the core its owner.
- **Interface additions beyond `docs/design/extension-interface.ts`**:
  `NormalizedInteraction.siloUrl` (the visible link back to the silo),
  `InteractionRecord.links`, and on a target `lastReason` and `nextAttemptAt`.
  The design file records the delta.

Still open for their own tickets: SQLite and durability (02), the real Webmention
transport and its endpoint cache (03), poll cadence (04), edit and delete
re-notification (05), own-site verification and the HTTP surface (06, 12),
credential encryption (07), the shipped extensions and the
`reference`/`hostile` fixtures (08–11).

Reviewed on both axes (standards and spec) before committing. What that review
changed, and what it left for later tickets:

- **Deferred, deliberately.** The Webmention endpoint cache is per target domain
  with a TTL, and 03's checklist owns it: discovery does not exist yet, so
  nothing could populate a cache. The target row's `endpoint` is the endpoint the
  last attempt used, matching the state machine's field table rather than its
  "settled after review" note. `fetchItem`'s three-way availability has no caller
  until 05 puts it on the render path; the fixture implements it so the interface
  is exercised, and the recording log covers it.
- **Left alone on purpose.** The renderer's user-visible copy says "the
  application it came from": the GLOSSARY's *Avoid* lists pin the code's domain
  vocabulary, and the spec's own prose calls it an application to the reader.
  `ROLE_PRIORITY` is an exhaustive `Record<LinkRole, number>`, so a role added to
  the contract fails to compile until it is ranked.
