# 01: Live source pages identify and navigate to their silo permalink

**What to build:** Make every live source page with a usable **silo permalink** use that address as the entry-level `u-url`, the canonical URL, and a zero-delay HTML `meta refresh` destination. The existing “Happened on” anchor becomes the one visible entry-level `u-url` link, keeps the silo host as its text and `rel="nofollow"`, and the separate self-pointing anchor disappears. The page remains the permanent `luigi` Webmention source and still returns its existing successful status and content type as a complete microformats2 entry containing every exact target link. Cover all interaction types and existing stored live pages from the saved silo permalink, with no backfill, new configuration, or proactive redelivery.

A silo permalink is usable when its trimmed value parses as an absolute `http` or `https` URL, carries no user credentials, and does not name the source page itself. Use the trimmed value verbatim, preserving path, query, and fragment, and escape it for each HTML context. Decide usability without contacting the silo. A live page with a missing or unusable address keeps the current fallback: canonical and its one visible entry-level `u-url` point to the source page, no refresh is present, and an unusable value produces no outbound link. Tombstones keep their 410 response, deletion notice, self-pointing `u-url` and canonical, with no target or silo link and no refresh even when the stored silo permalink is usable. Temporarily unavailable pages keep their existing status and content, have no `h-entry`, and never refresh.

This is rendering behavior. Keep the author h-card's profile `u-url`, the `noindex` directive, title, visible wording, content order, body, target properties, and exact target URLs unchanged. No HTTP 3xx response or `Location` header is introduced; responses stay identical across request headers, HEAD remains bodyless, and ETags continue to cover the exact final bytes so refetch and 304 behavior follow the rendered page. The admin link follows the same public behavior and gains no bypass. ADR-0025 records these decisions. Styling is delivered separately.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] A successful live page with a usable silo permalink has the same entry-level `u-url`, canonical URL, and zero-delay HTML refresh destination, all set to that silo permalink; its Webmention `source` remains the `luigi` source page URL.
- [x] The response retains its successful status, HTML content type, complete microformats2 entry, exact target links and properties, author and publication data, body, title, and `noindex`; no HTTP 3xx, `Location`, or request-header-dependent variant is introduced.
- [x] The existing “Happened on” anchor is the entry's one visible entry-level `u-url`, keeps `rel="nofollow"` and the silo host as visible text, and the separate self-pointing entry anchor is removed; the nested author h-card `u-url` remains the profile link.
- [x] Usable addresses may use plain HTTP or HTTPS, have surrounding whitespace trimmed, and preserve path, query, and fragment verbatim; their values are HTML-escaped in link and refresh contexts without changing what a parser reads back.
- [x] Missing, malformed, relative, non-HTTP(S), credential-bearing, and self-pointing stored addresses fall back to the self-identifying page with no refresh; unusable values never become outbound links, and usability requires no network access.
- [x] All six interaction types and existing stored live pages adopt the usable-address behavior on their next render without data migration or extension changes; a live page with no targets follows the same rule.
- [x] Tombstones remain 410 self-identifying pages without a refresh or silo link even when the stored address is usable; temporarily unavailable pages retain their status, content, and lack of `h-entry` and refresh.
- [x] Rendering makes no delivery attempt, changes no target or delivery state, and queues no proactive redelivery; stored interactions and source pages remain unchanged.
- [x] The HTTP contract holds for GET, HEAD, ETag, 304, and varied `Accept` headers; the admin interface keeps its existing source link and adds no viewing bypass.
- [x] Renderer-level and HTTP-level tests cover the behavior above, with superseded self-`u-url` expectations updated and exact target, property, author, lifecycle, and delivery assertions preserved. No new test seam, configuration, schema column, public route, or styling requirement is introduced.

## Comments

Implemented in the source-page renderer. A live view with a usable stored silo
permalink (trimmed absolute HTTP(S) URL, no credentials, not the source page's
own origin and path) uses it as the entry-level `u-url`, canonical link, and
zero-delay `meta refresh` destination; the existing "Happened on" anchor
becomes the one visible entry-level `u-url` with `rel="nofollow"` and the
standalone self anchor is removed. Missing or unusable values, tombstones, and
temporarily unavailable pages keep the self-identifying no-refresh shape, and
the nested author h-card `u-url`, target links, properties, wording, and
`noindex` are unchanged. Renderer and real-HTTP tests cover all six interaction
types, targetless live pages, escaping, each fallback reason, stored-value
changes without delivery or record writes, GET/HEAD, `Accept` invariance,
ETag/304, and validators following the rendered bytes. Tests that exercised
`publicUrl` rendering now use a fallback live page for those assertions.
`npm run typecheck` and `npm test` pass (824 tests).

Review fixes: the usability check now parses the stored value both on its own
and against the source URL, rejects ambiguous disagreements such as
`https:/i/abc`, and checks the browser-resolved destination against every route
that reaches this source page. That includes the configured base path's
internal `/i/<opaqueId>` alias, percent-encoded spellings of the same opaque
id, and host case/default-port/trailing-dot variants. Canonical, refresh, and
the visible entry-level `u-url` now render from one resolved-destination
value. Regression tests cover base-path aliases, encoded route identities,
bare slash and scheme-ambiguous forms, and valid third-party or other-page
destinations. `npm run typecheck` and `npm test` pass (837 tests).

Follow-up review fix: self detection compares the normalized origin (scheme,
hostname with case and trailing dots normalized, and the effective port) as
well as the routed opaque id. A same-hostname destination on another port or
scheme remains usable when its path matches the source route, with positive
tests for both. `npm run typecheck` and `npm test` pass (838 tests).
