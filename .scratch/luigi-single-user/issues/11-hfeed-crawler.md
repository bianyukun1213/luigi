# 11: hfeed-crawler

**What to build:** The mapping store fills itself by crawling the user's own site. The crawler fetches the identity page, discovers feeds through `rel="feed"` and alternate links, parses entries ordered by update and publication time, reads the syndication link from each entry, and falls back to fetching the entry's permalink when the feed copy carries none. A feed reachable only through a `feed` relation or only through an alternate link is found and used; a feed large enough to need paging is processed without exhausting memory. The crawler records negative results — a page examined and found to have no syndication link is not fetched again on the next run — and re-checks a page whose syndication links change, updating the mapping. A mapping that disappears stops being used. A newly published post that is syndicated afterwards is picked up on the following run. Feed parsing runs on a worker thread so a concurrently served source page stays responsive. Discovery runs on its own schedule and records when it last ran; the web UI reports how many mappings exist and when discovery last ran.

**Blocked by:** 03 (configured-service), 10 (syndication-mappings)

**Status:** ready-for-agent

- [ ] A like on a copy of the user's post produces a Webmention on the post it maps to, with no link between the two in the interaction itself.
- [ ] A feed discovered only through a `feed` relation is found and used.
- [ ] A feed discovered only through an alternate link is found and used.
- [ ] An entry whose feed copy carries the syndication link is mapped without fetching its permalink.
- [ ] An entry whose feed copy carries no syndication link is mapped by fetching its permalink.
- [ ] A page already examined and found to have no syndication link is not fetched again on the next run.
- [ ] A page whose syndication links change is re-examined and its mapping updated.
- [ ] A mapping that disappears from the user's site stops being used, and existing records are not destroyed.
- [ ] A newly published post that is syndicated afterwards is picked up on the following run.
- [ ] A feed large enough to require paging is processed without exhausting memory, and parsing does not block a concurrently served source page.
- [ ] The web UI reports the number of mappings and the time of the last discovery run.
