# 07: source-page-lifecycle

**What to build:** A source page is a permanent URL with its own lifecycle when the interaction behind it is edited or deleted. The page serves at the same URL for the interaction's lifetime and never issues a redirect; fetching it twice returns identical content; a conditional request with a matching validator gets 304. Editing the interaction recomputes its targets from the current links: a target added by the edit is notified and appears on the page; a link removed by the edit is no longer rendered, while its target row survives and is notified again along with every other previously notified target, including ones already skipped or failed. Deleting the subject makes the page report gone (410) and re-notifies every previously notified target, rediscovering the endpoint rather than reusing the cached one. When the silo reports the subject temporarily unavailable, the page returns an error rather than a gone report and notifies nothing. An interaction whose target set is empty still has a source page minted at its permanent URL.

**Blocked by:** 01 (single-user-core), 03 (configured-service)

**Status:** ready-for-agent

- [ ] A source page fetched twice returns identical content at the identical URL, across edits, deletions, and restarts, and never receives a redirect for any request headers.
- [ ] A conditional request with a matching validator returns not-modified rather than the body.
- [ ] Editing the interaction's body to remove one of two links re-notifies both targets, and the page no longer renders the removed one.
- [ ] The removed target's row survives the edit with its previous state recorded.
- [ ] A target added by an edit is notified and appears on the page.
- [ ] Deleting the subject makes the page report gone (410).
- [ ] Deleting the subject re-notifies every target that was ever notified, including ones already skipped or failed.
- [ ] Re-notifying rediscovers the endpoint rather than reusing the cached one.
- [ ] An interaction whose target set is empty still has a source page minted at its permanent URL.
- [ ] Fetching a source page whose subject the silo reports as temporarily unavailable returns an error rather than a gone report, and notifies nothing.
