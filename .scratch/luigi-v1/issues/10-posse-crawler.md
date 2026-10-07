# 10: posse-crawler

**What to build:** The mapping between a user's own posts and their copies on other applications fills itself, so that a like or a boost — which carry no link back to the user's site — still produces a Webmention on the right post.

The crawler reads syndication links from pages the user already owns. It fetches the identity document, discovers feeds through `feed` and alternate relations, parses the feed's entries ordered by update and publication time, reads the syndication link from each entry, and falls back to fetching an entry's permalink when the feed copy carries none. It records negative results so a page with nothing to tell it is not re-fetched, and it re-checks a page whose syndication links have changed. Feed parsing runs on a worker thread so it cannot stall source-page responses.

Hand-imported mappings and discovered mappings write the same table, and the interface shows how many exist and when discovery last ran.

**Blocked by:** 06

**Status:** ready-for-agent

- [ ] A like on a copy of the user's post produces a Webmention on the post it maps to, with no link between the two in the interaction itself
- [ ] A feed discovered only through a `feed` relation is found and used
- [ ] A feed discovered only through an alternate link is found and used
- [ ] An entry whose feed copy carries the syndication link is mapped without fetching its permalink
- [ ] An entry whose feed copy carries no syndication link is mapped by fetching its permalink
- [ ] A page already examined and found to have no syndication link is not fetched again on the next run
- [ ] A page whose syndication links change is re-examined and its mapping updated
- [ ] A mapping that disappears from the user's site stops being used, and existing records are not destroyed
- [ ] A manually imported mapping and a discovered mapping for the same pair resolve to one mapping rather than two
- [ ] The interface reports the number of mappings and the time of the last discovery run
- [ ] A feed large enough to require paging is processed without exhausting memory, and parsing does not block a concurrently served source page
- [ ] A newly published post that is syndicated afterwards is picked up on the following run
