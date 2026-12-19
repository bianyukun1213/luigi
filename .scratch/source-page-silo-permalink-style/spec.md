# Spec: source pages identify their silo permalink and use a quiet reading style

Status: ready-for-agent

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0003](../../docs/adr/0003-listen-only-and-hosted-source-pages.md), [ADR-0014](../../docs/adr/0014-subdirectory-base-path.md), and [ADR-0025](../../docs/adr/0025-live-source-pages-identify-and-redirect-to-the-silo-permalink.md).

## Problem Statement

A `luigi` source page has two audiences. A Webmention receiver fetches it to check that it links to the target on the user's own site. A person who opens the same URL currently sees an unstyled document that names itself with the entry's `u-url`, while the interaction's actual home on the silo is only a secondary “Happened on” link. Bridgy's pages instead identify the native post as `u-url` and send a browser there: the user wants that behavior for `luigi`.

The interaction's native address is its **silo permalink**. The Webmention contract still needs `luigi` to own the **source** URL and serve a document there containing each **target** link, so a real HTTP redirect cannot replace that document. The wanted behavior uses an HTML refresh for browser visitors while keeping the verification response in place.

The same source pages have no visual styling, responsive viewport declaration, or dark appearance. The user wants a simple, calm reading page that works on a phone, in light or dark mode, and without adding infrastructure or assets to a protocol document. Because a live page with a usable silo permalink leaves immediately, this styling is seen mainly on live pages without one, tombstones, temporarily unavailable pages, and live pages whose refresh the browser did not execute. That immediate refresh remains intentional.

## Solution

A live source page with a usable silo permalink uses that address as the entry's `u-url` and canonical URL and includes an HTML `meta refresh` to it. It remains the permanent `luigi` Webmention source, still returned with its existing status and content type as a complete microformats2 document with its target links. The existing “Happened on” link becomes the single visible entry-level `u-url`, with `rel="nofollow"`.

The behavior covers every interaction type and every stored live page. It works from the saved `siloUrl`, with no backfill or redelivery. Missing, malformed, non-HTTP(S), credential-bearing, or self-pointing addresses fall back to the current self-identifying page. Tombstones and temporarily unavailable pages keep their present semantics and never refresh.

All public source page documents, including fallback live pages, tombstones, and temporarily unavailable pages, share one self-contained inline stylesheet. It presents the entry as a narrow, quiet reading card with a warm light palette, system sans-serif typography, a larger body, muted metadata, and blue links. CSS custom properties and a dark-mode media query supply the darker palette automatically. The layout is responsive, adds no JavaScript or external presentation assets, and does not change the visible wording, link targets, or microformats2 meaning of the entry.

## User Stories

### A live page leads to the interaction's silo permalink

1. As a reader opening a live source page with a usable silo permalink, I want my browser to go to the interaction on its silo immediately, so that I reach the native conversation instead of a copy.
2. As a site owner familiar with Bridgy, I want `luigi` live pages to use the same `u-url` and refresh pattern, so that both services present native silo posts consistently.
3. As a microformats consumer, I want the entry's `u-url` to be the interaction's silo permalink, so that the entry identifies the native post it represents.
4. As a search or metadata consumer, I want the canonical URL to match that same silo permalink, so that the source page names one preferred address.
5. As a reader, I want the navigation expressed as an HTML `meta refresh` with zero delay, so that it works in a browser without requiring a click.
6. As a site owner whose silo publishes plain HTTP permalinks, I want those addresses accepted, so that the rule does not depend on HTTPS.
7. As a site owner whose stored address has surrounding whitespace, I want the trimmed address used, so that harmless formatting does not disable the behavior or leak into the destination.
8. As a site owner whose silo permalink contains a query or fragment, I want the address preserved verbatim and escaped only for HTML, so that readers reach the exact native post.
9. As a site owner, I want the Webmention `source` to remain the `luigi` source page URL, so that receivers keep fetching the document `luigi` controls.
10. As a Webmention receiver, I want a normal GET to return the complete entry with a link matching each target exactly, so that verification succeeds without executing the refresh.
11. As a site owner, I want all six interaction types to identify and navigate to their silo permalink, so that replies, likes, boosts, bookmarks, mentions, and RSVPs follow one rule.
12. As a site owner, I want every existing live source page to adopt the behavior from its stored silo permalink on its next request, so that upgrading requires no backfill.
13. As a site owner with a live interaction whose page has no target, I want it still to identify and navigate to its silo permalink, so that navigation depends on the page state and available address alone.
14. As a site owner, I want usability decided from the stored address's shape without a network request, so that rendering stays deterministic and does not depend on silo availability at read time.
15. As a reader following a silo permalink that has since disappeared, I want `luigi` to hand me to the native silo address rather than substitute another destination, so that the silo remains the authority for its own content.
16. As an operator, I want no proactive Webmention redelivery from this change, so that existing targets and delivery state remain untouched.
17. As an operator, I want no new configuration option, migration, or extension change, so that existing installations adopt the behavior directly.
18. As a site owner, I want the stored `siloUrl`, interaction, and source page records left as they are, so that this remains a rendering change.

### Missing addresses and non-live states stay safe and predictable

19. As a site owner whose interaction has no stored silo permalink, I want its live page to keep identifying itself with the source URL, so that an optional address never leaves the page without an entry `u-url`.
20. As a site owner with a malformed or relative stored address, I want the page to fall back to its current self-identifying shape, so that an unusable value is never emitted as a destination.
21. As an onlooker protected from script or data links, I want non-HTTP(S) schemes refused as destinations, so that a stored value cannot turn the page into an active-content redirect.
22. As a security-conscious site owner, I want addresses carrying user credentials refused, so that secrets embedded in a URL are not republished or followed by the page.
23. As a site owner whose stored value points back at the source page itself, I want the fallback shape with no refresh, so that the page cannot loop on itself.
24. As a Webmention receiver fetching a fallback live page, I want canonical and the entry's single visible `u-url` to point to the source page and no refresh to be present, so that the page keeps its established contract.
25. As a reader of a fallback page with an unusable stored address, I want no visible outbound link built from that value, so that malformed or unsafe values cannot become clickable.
26. As a reader of a tombstone, I want its 410 response, deletion notice, self-pointing `u-url`, and canonical preserved with no target or silo link and no refresh, so that a deleted interaction is not presented as a working native post.
27. As a Webmention receiver encountering a temporarily unavailable interaction, I want its existing error status and content preserved with no `h-entry` and no refresh, so that temporary unavailability stays an error response.
28. As an operator opening a source page from the admin interface, I want that ordinary browser visit to follow the same behavior with no special bypass route or query parameter, so that the public representation has one path.

### The verification document keeps its meaning

29. As a microformats consumer, I want the existing “Happened on” anchor promoted to the entry-level `u-url`, carrying `rel="nofollow"` and the silo host as its visible text, so that the native address appears once as a visible link.
30. As a reader of a live page with a usable silo permalink, I want the separate anchor that pointed at the source page removed, so that I do not see two competing entry links.
31. As an author-profile consumer, I want the nested h-card's `u-url` to remain the author's profile link, so that changing the entry URL does not alter author presentation.
32. As a search crawler, I want the existing `noindex` robots directive preserved, so that the copy remains excluded from indexing.
33. As a reader, I want the document title and visible wording to remain those already rendered, so that adding navigation and style does not invent labels, headings, or branding.
34. As a reader, I want the author, publication time, body, native link, and target links to keep their existing content and order, so that the page still describes the same interaction.
35. As a microformats consumer, I want each target to retain its interaction-type property or mention fallback, so that the six interaction types keep their established meaning.
36. As a Webmention receiver, I want every target URL written exactly as computed with only HTML escaping, so that a refresh or stylesheet never disturbs verification.
37. As a security-conscious site owner, I want the silo permalink and every other displayed value escaped in HTML attribute and text contexts, including inside the refresh declaration, so that silo-controlled strings cannot inject markup or script.
38. As a maintainer, I want presentational wrappers or class hooks limited to grouping existing content, so that the entry's microformats2 classes and visible text remain intact.

### HTTP behaviour, validators, and delivery stay stable

39. As a Webmention receiver, I want affected live pages still answered with their existing successful status and HTML content type, so that adding a refresh never becomes an HTTP redirect.
40. As an HTTP client, I want no `Location` header or HTTP 3xx response introduced, so that clients retain control over whether to follow the HTML refresh.
41. As a Webmention receiver with any `Accept` header, I want the same response bytes for the same page, so that verification does not depend on request headers.
42. As an HTTP client using HEAD, I want the existing header-only response behaviour preserved, so that no body is introduced for a HEAD request.
43. As a caching client, I want the ETag computed over the exact final page bytes, so that changed links or inline styles produce a validator matching the new representation.
44. As a caching client, I want a matching conditional request to keep receiving 304 and a changed page to be returned in full on refetch, so that cache behavior follows the rendered HTML.
45. As an operator, I want rendering a source page to make no new delivery attempt or change a target's delivery state, so that presentation stays separate from delivery.

### Public source pages become comfortable to read

46. As a reader, I want a live page that does not refresh to present its entry on a calm, centered card with generous whitespace, a light warm page background, a slightly lighter paper surface, a fine border, and a small corner radius, so that the content is easy to scan.
47. As a mobile reader, I want a responsive viewport declaration and padding that adapts to the screen, with no horizontal scrolling from ordinary text or long links, so that the entry is readable at any width.
48. As a reader, I want clean system sans-serif typography with a larger, comfortably spaced body, quieter author and time metadata, and clearly distinguishable blue links, so that the interaction text is the focus.
49. As a reader, I want an uploaded author avatar shown as a small circular image when one exists, and omitted cleanly when none exists, so that the author area feels finished without inventing a placeholder.
50. As a reader using a dark system theme, I want the page to switch automatically to a dark background, slightly lighter card, soft light text, and brighter links, so that reading is comfortable without changing settings.
51. As a keyboard or low-vision reader, I want readable contrast and clearly visible focused links, so that the styling does not make navigation harder.
52. As a reader, I want the CSS delivered inline in the same response, so that a source page needs no secondary stylesheet request or new public route.
53. As a privacy-conscious site owner, I want no JavaScript, web fonts, icon libraries, external stylesheets, or new external images introduced, so that presentation adds no third-party request.
54. As a reader of a live fallback page, tombstone, or temporarily unavailable page, I want the same quiet card language applied there too, so that every public source page state feels consistent.
55. As a Webmention receiver or microformats consumer, I want the stylesheet and presentational wrappers to leave entry properties, target links, body text, and refresh behavior unchanged, so that the visual improvement has no protocol cost.
56. As a site owner, I want the existing author and avatar data sources used for display, so that styling introduces no new storage, upload, or silo lookup.

## Implementation Decisions

### One source-page rule for identity, navigation, and fallback

- The source page renderer owns the choice of effective entry URL, canonical URL, refresh destination, and visible silo link. The pipeline continues supplying the existing source URL, state, and optional stored silo address in the view; extensions, stored records, and target computation do not change.
- The behavior applies only to live views with a usable silo permalink. All interaction types follow it, and rendering always consults the current stored value, so existing live pages adopt it without migration.
- “Usable” is a syntactic test on the trimmed stored value: it must parse as an absolute URL with an `http` or `https` scheme, carry neither a username nor a password, and not name the source page itself. Self-detection compares the normalized destination with the page's own origin and path, treating query and fragment variants as the same page. No DNS lookup, request, or reachability check occurs.
- The trimmed address is used verbatim for every rendered destination, preserving path, query, and fragment. It is escaped for HTML at each output site. The renderer performs this check itself, so direct callers and all page states receive the same protection.
- When the address is absent or unusable, the renderer takes the existing fallback shape for a live page: canonical and one visible entry-level `u-url` name the source page, with no refresh. It does not render a separate outbound link from the unusable value.
- A tombstone takes its established shape even when `siloUrl` is usable: self-pointing canonical and `u-url`, deletion content, no target or silo links, and no refresh. The temporary-unavailable page stays outside the entry renderer's h-entry shape and never refreshes.

### Effective live-page output

- A successful live page with a usable silo permalink keeps its existing successful HTTP status and HTML content type. Its HTTP response headers gain no redirect. All paths serving the same page return identical bytes.
- The complete microformats2 entry remains in the response: author, published time, body, and every target keep their current text, property classes, and exact target URL values. The `noindex` directive stays.
- The entry-level `u-url` and the canonical link both become the silo permalink. The h-card's own nested `u-url` is outside this rule and remains the profile address.
- The head also carries an HTML refresh declaration with zero delay and the silo permalink as its destination. This is the only navigation mechanism; the response is never an HTTP redirect and never varies by `Accept`, a query flag, or another request property.
- The existing “Happened on” paragraph remains in place and its anchor gains `u-url`, retains `rel="nofollow"`, keeps the silo host as its visible text, and points at the silo permalink. The former standalone self-pointing entry anchor disappears. On the fallback shape the self-pointing entry anchor remains the one visible entry-level link.
- The refresh addition and changes to canonical and the visible entry link stay together: a page never refreshes to a destination that differs from its effective `u-url`.
- The existing HTML escaping boundary is sufficient and mandatory for URLs, titles, author values, body text, and style-adjacent attributes. No silo-controlled text is inserted as raw markup.

### Self-contained public-page styling

- Every public source page document uses the same document shell and inline stylesheet: live pages with or without a usable address, tombstones, and temporarily unavailable pages. The admin interface and unrelated pages stay outside this styling work.
- The visual direction is a quiet reading card: a centered, narrow reading column; a warm, pale page background in light mode; a slightly lighter paper-colored card; a hairline border and small radius; generous spacing; and smaller horizontal padding on narrow screens. The viewport declaration and fluid sizes make the page usable on mobile.
- Typography uses a local system sans-serif stack with no downloaded font. The interaction body is the largest reading text with comfortable line height; author and time are visually quieter; links use a calm blue with clear hover or focus treatment. Long words and URLs are allowed to wrap so ordinary content cannot force horizontal scrolling.
- The existing author image is constrained to a small circle when present. No placeholder image or initials are introduced when it is absent.
- Colour is expressed through CSS custom properties. A dark-mode media query switches to a dark page background, slightly raised card surface, soft light text, muted metadata, and a brighter link colour. No theme toggle, JavaScript, or stored preference is introduced.
- The stylesheet is inline in the document and uses no external URL imports, icon fonts, JavaScript, or third-party assets. Existing avatar URLs remain the only possible image resources and are not fetched or transformed by the renderer while styling.
- Presentational elements and classes may wrap or group existing content and provide styling hooks. Existing visible wording, order, link destinations, microformats2 classes, and the refresh declaration remain unchanged. No visible heading, section labels, logos, or luigi branding are added.
- The stylesheet is part of the exact HTML bytes. Any style edit therefore changes the ETag through the existing digest of the final document, as does a change between fallback and silo-permalink link forms. No separate CSS asset, cache entry, or validator is introduced.

### Unchanged system boundaries

- The pipeline, repository, extension interface, delivery scheduler, target records, and HTTP router gain no feature-specific branch. Refreshing remains browser behavior expressed in HTML; the server continues returning the document.
- Validation and updates of the silo address, source page lifecycle, author refresh, avatar jobs, target computation, and Webmention delivery are unchanged. Rendering performs no writes and schedules no redelivery.
- The admin interface continues linking to the same public source page and displaying the stored silo address separately. It adds no inspection mode or response variation.
- There is no new configuration key, schema column, public route, or background task.

## Testing Decisions

Good tests assert behavior visible at the module's external boundary. For the renderer that means the returned HTML parsed as HTML and microformats2: effective `u-url`, canonical link, refresh declaration, visible anchors and their attributes, target values, and the presence and behavior-level properties of the inline stylesheet. For HTTP that means status, headers, response bytes, request-header invariance, and conditional requests. Tests should avoid pinning private helper names, internal wrapper structure, exact palette hex values, precise pixel dimensions, or selector spelling beyond what a reader or protocol consumer observes.

Two existing seams cover the feature; no new seam is needed.

- **Source-page renderer seam, the primary new acceptance point.** Exercise the live and tombstone entry renderer with a view carrying each relevant combination of state and stored address, and exercise the temporary-unavailable renderer separately. Extend the existing pure renderer tests, which already parse rendered HTML with the microformats parser and inspect exact links, escaping, titles, avatars, ETags, and state-specific content. Add focused cases for usable address forms, every fallback reason, URL escaping in both href and refresh contexts, one visible entry-level link, preserved author and target properties, inline responsive and automatic dark styling, the viewport declaration, and absence of script or external stylesheet references. The unavailable-page test should confirm the shared styled shell while retaining its non-entry shape.
- **HTTP seam, for the transport contract.** Use the real HTTP listener over a real pipeline and fixture silo, as existing source-page HTTP tests do. Assert GET and HEAD status, content type, absence of `Location` and 3xx, invariant bytes across browser and non-browser `Accept` headers, ETag changes following rendered bytes, and conditional GET behavior. Include fallback, tombstone, and temporarily unavailable responses where the existing server fixtures support them. Existing pipeline delivery tests remain the evidence that rendering neither queues nor alters delivery; no new mock seam is needed for that invariant.

Existing assertions that intentionally encode the superseded self-pointing `u-url` or unstyled document should be updated to the new contract rather than removed. Assertions about exact target links, interaction-type properties, author h-card values, lifecycle states, and delivery states stay in force. The tests should demonstrate that changing the presentation layer leaves stored data and outbound behavior alone.

## Out of Scope

- HTTP 3xx redirects, `Accept`-dependent responses, a click-through landing page, or a non-zero refresh delay.
- Fetching silo pages at render time, verifying that a silo permalink is still reachable, repairing stored addresses, or backfilling historical records.
- Proactive Webmention redelivery, changing target or delivery state, or replaying old observations.
- Styling the admin interface, other `luigi` pages, or any silo-native page after the browser leaves `luigi`.
- JavaScript, theme toggles, stored user colour preferences, custom themes, animations, web fonts, icon libraries, external stylesheets, or new external images.
- New visible copy, headings, labels, logos, branding, or changes to existing page wording.
- Changing the definitions of silo permalink, own post, target, or source; changing author profiles, avatar acquisition, or image storage.
- New public routes or query parameters, including an admin-only non-refreshing view.
- Adding browser screenshot or visual-regression infrastructure.

## Further Notes

- ADR-0025 is the design record for identity, refresh, fallback, no-proactive-redelivery, and the absence of a bypass. ADR-0003 records the earlier decision and is marked as amended. The glossary now defines **silo permalink**. Implementation should follow those documents and surface any conflict instead of silently diverging.
- The browser executes the refresh before most readers can appreciate the styling on a normal live page. Styling those pages still matters because they are public documents, because a refresh can be blocked, and because one document shell keeps every source page state consistent.
- HTML refresh preserves the verification document for clients that read response bodies. The accepted risk is that a verification client which behaves like a browser and executes the refresh reaches a silo page without the target links. HTTP redirects were rejected because that loss would affect every client that follows redirects.
- No open design questions remain.
