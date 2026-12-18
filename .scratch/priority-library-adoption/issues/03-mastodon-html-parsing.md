# 03: Extract Mastodon status content with parse5 and html-to-text

**What to build:** Replace Mastodon's hand-written HTML tag stripping, attribute regexes and entity decoder with `parse5` DOM parsing and `html-to-text` configured explicitly. Preserve the visible-text contract: script/style excluded, entities and non-breaking spaces handled, line breaks/blocks readable, anchors contributing their visible text without appended URLs or markdown, no wrapping, and existing whitespace tidying. Extract anchor hrefs from the parsed DOM in order, decoded, trimmed, non-blank and deduplicated, preserving current link roles and target behavior. Malformed status HTML must never crash normalization.

**Blocked by:** priority-library-adoption/01 — Runtime dependency baseline

**Status:** ready-for-agent

- [ ] Mastodon status body text is produced through `html-to-text` with explicit options matching the documented text contract; default markdown link formatting and line wrapping are not introduced.
- [ ] Anchor hrefs come from the parsed DOM in document order with entity decoding, blank removal and first-seen deduplication; card/quote/reaction link behavior is unchanged.
- [ ] Existing Mastodon status/reaction tests still pass, with new fixtures for entities, breaks, lists, blockquotes, script/style, comments, nested anchors/tags and malformed HTML.
- [ ] A malformed fragment does not throw out of normalization or fail polling.
- [ ] The old HTML-only helper code is removed; extension interface types and classification/normalization contracts are unchanged.

