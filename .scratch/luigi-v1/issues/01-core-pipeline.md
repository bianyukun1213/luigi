# 01: core-pipeline

**What to build:** The whole path from "an interaction exists on another application" to "a source page serving it is live and its targets have delivery states", running in-process against a fake extension, with no network.

This ticket is the executable form of the extension boundary. It delivers: the extension interface and its registry; a fake extension fixture; the walkthrough that connects an account, polls, classifies, normalizes, mints a source page, computes targets against the user's verified own sites, and advances each target's delivery state; and the source page rendered as microformats2 HTML carrying the correct property for each of the six interaction types.

Deliveries are advanced against a no-op transport in this ticket — nothing is actually sent. Real delivery is 03.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Registering two extensions with the same identifier fails, so the registry cannot silently lose one
- [ ] A poll over a fixture containing one reply, one like, one boost, one bookmark, one unclassified mention, and one of the user's own posts yields five interactions and one own post, with the own post stored as such and the unclassifiable items stored nowhere
- [ ] An interaction whose links point only at domains that are not the user's own sites produces no target and sends nothing
- [ ] An interaction whose links include the user's own site produces exactly one target per distinct own-site URL
- [ ] Each of the six interaction types renders on its source page as the matching microformats2 property
- [ ] The source page contains a link whose target attribute parses to exactly the target URL, with no normalization in between
- [ ] A target moves unsent → sent on a 2xx, → skipped when no endpoint is found, → failed on a client error, → error on a server error, and error is retried
- [ ] The fake fixture extension records every value it is handed, and no recorded value is a URL that `luigi` serves
- [ ] Re-polling an unchanged fixture re-sends nothing and creates no duplicate interaction or source page
- [ ] The interface admits a silo whose native identifiers contain slashes without any core change
