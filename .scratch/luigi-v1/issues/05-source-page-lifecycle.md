# 05: source-page-lifecycle

**What to build:** A source page is a permanent URL with its own lifecycle, and it behaves correctly when the interaction behind it is edited or deleted.

The page serves at one URL for the lifetime of the interaction and never issues a redirect. Editing the subject recomputes the targets and re-notifies everything previously notified, including targets that are no longer linked. Deleting the subject makes the page report gone and re-notifies everything previously notified. The page renders the current links; a target that is no longer linked is not rendered, but its record survives so the re-notification still reaches it.

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] A source page is fetched twice and returns identical content at the identical URL
- [ ] A request to a source page never receives a redirect, for any request headers
- [ ] Editing the interaction's body to remove one of two links re-notifies both targets, and the page no longer renders the removed one
- [ ] The removed target's row survives the edit with its previous state recorded
- [ ] A target added by an edit is notified and appears on the page
- [ ] Deleting the subject makes the page report gone
- [ ] Deleting the subject re-notifies every target that was ever notified, including ones already skipped or failed
- [ ] Re-notifying re-discovers the endpoint rather than reusing the cached one
- [ ] An interaction whose target set is currently empty still has a source page minted, and adding a mapping later does not change its URL
- [ ] Fetching a source page whose subject the silo reports as temporarily unavailable returns an error rather than a gone report, and notifies nothing
- [ ] A conditional request with a matching validator returns not-modified rather than the body
