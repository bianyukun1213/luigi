# 11: hfeed-crawler

**What to build:** The mapping store fills itself by crawling the user's own site. The crawler fetches the identity page, discovers feeds through `rel="feed"` and alternate links, parses entries ordered by update and publication time, reads the syndication link from each entry, and falls back to fetching the entry's permalink when the feed copy carries none. A feed reachable only through a `feed` relation or only through an alternate link is found and used; a feed large enough to need paging is processed without exhausting memory. The crawler records negative results — a page examined and found to have no syndication link is not fetched again on the next run — and re-checks a page whose syndication links change, updating the mapping. A mapping that disappears stops being used. A newly published post that is syndicated afterwards is picked up on the following run. Feed parsing runs on a worker thread so a concurrently served source page stays responsive. Discovery runs on its own schedule and records when it last ran; the web UI reports how many mappings exist and when discovery last ran.

**Blocked by:** 03 (configured-service), 10 (syndication-mappings)

**Status:** done

- [x] A like on a copy of the user's post produces a Webmention on the post it maps to, with no link between the two in the interaction itself.
- [x] A feed discovered only through a `feed` relation is found and used.
- [x] A feed discovered only through an alternate link is found and used.
- [x] An entry whose feed copy carries the syndication link is mapped without fetching its permalink.
- [x] An entry whose feed copy carries no syndication link is mapped by fetching its permalink.
- [x] A page already examined and found to have no syndication link is not fetched again on the next run.
- [x] A page whose syndication links change is re-examined and its mapping updated.
- [x] A mapping that disappears from the user's site stops being used, and existing records are not destroyed.
- [x] A newly published post that is syndicated afterwards is picked up on the following run.
- [x] A feed large enough to require paging is processed without exhausting memory, and parsing does not block a concurrently served source page.
- [x] The web UI reports the number of mappings and the time of the last discovery run.

## Comments

Implemented `DiscoveryCrawler` in `src/crawler/` with a pure HTML mf2 / Atom / RSS parser running in a worker thread. The crawler fetches each configured own site's `https://<domain>/` identity page, follows `rel=feed` and feed-like `rel=alternate` links, and paginates through HTML `rel=next` or HTTP `Link: rel=next`. Entries are ordered newest first by `dt-updated`/`dt-published` (or Atom/RSS equivalents), use feed-copy syndication without fetching the permalink, and otherwise fetch the permalink and read `rel=syndication` plus h-entry `u-syndication`.

Migration 5 adds `crawled_pages` (negative-result readings with a feed-entry version stamp) and `discovery_state` (`last_run_at`). Both repositories implement batch discovered-claim sync and crawl-state methods. Discovery runs at startup and every 15 minutes in the service's single process; its last run survives restarts. The admin home page shows total/active mapping counts and the last run time; `/admin/mappings` and `GET /admin/api/mappings` expose the read-only mapping list.

Tests cover relation-only and alternate-only feed discovery, HTML and XML feeds, feed-copy and permalink fallback (including isolation from related entries on the same permalink page), ordering, negative caching and changed stamps, mapping updates/removals, newly syndicated posts, disappeared feed entries, pagination, worker-thread responsiveness, SQLite persistence, the schedule, and the admin UI. `npm run typecheck` and `npm test` pass (305 tests).
