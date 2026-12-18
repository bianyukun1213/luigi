# 02: Find Webmention endpoints with parse5

**What to build:** Replace the hand-written regex/attribute scan for HTML Webmention endpoint advertisements with `parse5` DOM parsing. Keep the HTTP `Link` header as the first precedence source, then pick the first real `<link>` or `<a>` element with a Webmention relation in document order. Preserve relative resolution, fragment stripping, relation matching including the legacy relation, and the no-endpoint result. The parser should ignore comments, script/style text and inert template contents and decode HTML entities in attributes.

**Blocked by:** priority-library-adoption/01 — Runtime dependency baseline

**Status:** ready-for-agent

- [ ] Discovery uses parsed HTML elements in document order; quoted/unquoted attributes, case-insensitive tags/attributes and entity-encoded hrefs behave correctly.
- [ ] `Link` header precedence, multiple relation tokens, legacy `http://webmention.org/` matching, relative URL resolution and fragment removal keep their current behavior.
- [ ] Markup inside comments, scripts, styles or templates cannot supply an endpoint; missing/empty href and malformed but parseable HTML produce no endpoint without throwing.
- [ ] Existing endpoint-discovery and `Link` header parser tests remain valid, with new edge-case coverage.
- [ ] The obsolete custom HTML attribute scanner for discovery is removed; the custom `Link` header parser remains.

