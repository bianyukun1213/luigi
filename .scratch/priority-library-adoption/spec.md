# Spec: use established libraries for priority protocol and parsing work

Status: ready-for-agent

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0003](../../docs/adr/0003-listen-only-and-hosted-source-pages.md), [ADR-0007](../../docs/adr/0007-single-process.md), [ADR-0008](../../docs/adr/0008-extension-contract.md), [ADR-0009](../../docs/adr/0009-single-user-service.md), [ADR-0018](../../docs/adr/0018-outbound-proxy-for-silo-traffic.md), and the feature specs [source-page-author-profiles](../source-page-author-profiles/spec.md), [rotating-file-logs](../rotating-file-logs/spec.md), [channel-account-blocklist](../channel-account-blocklist/spec.md), and [telegram-non-text-comments](../telegram-non-text-comments/spec.md).

This spec supersedes the hand-written S3 SigV4 and “no new runtime dependency” decisions in the author-profile spec. It also makes the logging spec's winston choice part of the runtime dependency manifest. The blocklist and Telegram no-text specs are unaffected in behavior.

## Problem Statement

Several pieces of protocol signing and document parsing are currently implemented with regular expressions and small hand-written helpers:

- the author-avatar feature was specified with a hand-written SigV4 single-object S3 PUT;
- Webmention endpoint discovery scans raw HTML for `<link>` and `<a>` tags with a regular expression and a custom attribute parser;
- Mastodon status HTML is converted to text and links with hand-written tag stripping and entity decoding;
- Atom and RSS XML feeds are parsed with regular-expression tag extraction;
- the serving process logs through a tiny custom stderr writer, while the approved logging design calls for rotating files.

These are mature, well-specified formats with many edge cases. A hand-written subset is adequate for common documents and has tests, but subtle differences in malformed HTML, namespaces, CDATA, entities or S3 signing/checksum behavior cause avoidable failures. At the same time, `microformats-parser` is imported by production feed parsing while declared as a development dependency, so a production-only installation cannot run that code path reliably.

The deployment wants the priority protocol/parsing subsystems delegated to established libraries while keeping the project's own domain model, state machines and security-critical network policy.

## Solution

Adopt the four priority library choices:

1. `@aws-sdk/client-s3` performs avatar object uploads using a real S3 client and PUT command, with a custom request handler that routes its HTTP exchange through the existing guarded direct or `outboundProxy` transport. The durable avatar job remains the single retry owner.
2. `parse5` parses HTML for Webmention endpoint discovery and Mastodon status content; `html-to-text` converts Mastodon status content to visible text with explicit options preserving the existing text contract.
3. `fast-xml-parser` parses Atom/RSS XML in the feed parser; `microformats-parser` continues to parse HTML h-feeds and microformats2 and is moved to runtime dependencies.
4. `winston` and `winston-daily-rotate-file` implement the already-specified rotating file logging, and are declared as runtime dependencies.

The external behavior of endpoint discovery, Mastodon normalization, feed parsing and logging is preserved, with edge cases now handled according to the relevant HTML/XML specifications. Parsing remains pure and synchronous where it is today, including inside the feed parser worker. No on-demand libraries, domain rewrites or alternative HTTP transports are included.

## User Stories

### Dependency manifest and installation

1. As an operator installing production dependencies, I want every package imported by production code declared in `dependencies`, so that a production-only install can serve requests and run discovery.
2. As an operator, I want `microformats-parser` moved from `devDependencies` to `dependencies`, so that the h-feed parser works after `npm install --omit=dev`.
3. As an operator, I want `@aws-sdk/client-s3` declared as a runtime dependency, so that avatar uploads use the official S3 implementation in production.
4. As an operator, I want `parse5`, `html-to-text` and `fast-xml-parser` declared as runtime dependencies, so that parsing modules do not rely on development installs.
5. As an operator, I want `winston` and `winston-daily-rotate-file` declared as runtime dependencies, so that the approved rotating file logger works in production.
6. As a developer, I want the lockfile updated consistently with the manifest, so that reproducible installs select the same library versions and integrity hashes.
7. As a developer, I want no additional unused SDK bundles, logging frameworks, parser forks or credential packages added, so that the dependency footprint stays limited to the agreed choices.
8. As a developer, I want type checking and all tests to resolve the new package types from the installed dependencies, so that no local shims are needed for the adopted libraries.

### S3 SDK uploads

9. As a site owner, I want avatar objects uploaded with the official `@aws-sdk/client-s3` PutObject command, so that SigV4 signing, request construction, checksums and S3 error decoding come from a maintained implementation.
10. As a site owner, I want the SDK configured with the existing `avatarStorage` endpoint, region, bucket, key prefix and path-style setting, so that R2, MinIO-style and AWS S3 endpoints keep working through the same configuration.
11. As a site owner, I want the existing AWS access key, secret and optional session token environment variables passed explicitly to the SDK client, so that credentials keep the approved startup-validation behavior and no unintended credential provider chain is consulted.
12. As a site owner, I want object requests to use the content-addressed avatar key, validated content type and immutable cache-control header, so that object naming and EdgeOne caching behavior are unchanged.
13. As a site owner, I want the SDK's automatic checksum behavior configured for compatibility with S3-compatible services, so that R2 receives the intended raw object body and headers without unsupported streaming checksum encoding.
14. As a site owner, I want SDK-level retries disabled so each avatar job attempt performs one PUT, and the existing durable retry queue owns backoff and the next attempt time, so that failures are recorded once and retries follow the documented schedule.
15. As a site owner, I want the SDK request handler to send requests through the existing guarded transport, so that uploads keep the current direct address checks and DNS pinning or, when configured, the `outboundProxy` CONNECT tunnel and TLS verification.
16. As a site owner, I want the guarded transport to gain only the binary PUT capability needed by the SDK adapter, so that GET discovery, form POST extension calls, redirect rules and response-size ceilings remain intact.
17. As a site owner, I want the SDK adapter to preserve the method, URL, signed headers, body bytes and abort signal prepared by the SDK, so that changing the transport does not invalidate the signature or alter the object.
18. As a site owner, I want redirects on an upload to be treated as non-success and never followed, so that a PUT cannot silently turn into a GET.
19. As a site owner, I want SDK/S3 failures mapped to the existing avatar job failure logging and retry path, with status/code/message available and credentials or authorization headers excluded, so that operators can diagnose storage problems safely.
20. As a site owner, I want a successful SDK PUT response (any 2xx) to complete the avatar job through the existing write-back path, so that source-page ETag and no-resend behavior stay unchanged.
21. As a site owner, I want the hand-written SigV4 signer and its signing-only tests removed, so that there are not two upload implementations to keep aligned.
22. As a reviewer, I want the custom HTTP handler adapter and guarded binary PUT to have their own behavior tests through the service seam, so that the only remaining custom code is narrowly the transport bridge.

### HTML endpoint discovery

23. As a site owner, I want endpoint discovery to parse target HTML with `parse5` instead of scanning raw tags with regular expressions, so that comments, scripts, malformed markup, entity-encoded attributes and unusual quoting follow HTML parsing rules.
24. As a site owner, I want an HTTP `Link` header with a Webmention relation to retain precedence over any HTML advertisement, so that the Webmention discovery order is unchanged.
25. As a site owner, I want the first `<link>` or `<a>` element carrying the Webmention relation in document order to provide the endpoint, so that the specified discovery order is preserved across head and body.
26. As a site owner, I want `rel` values split into case-insensitive whitespace tokens and the legacy `http://webmention.org/` relation recognized, so that existing relation handling stays compatible.
27. As a site owner, I want only real elements from the parsed document considered, so that markup inside comments, scripts, styles and inert template contents cannot advertise an endpoint.
28. As a site owner, I want HTML entities in an `href` or `rel` attribute decoded by the parser, so that an endpoint URL containing `&amp;` resolves to the actual URL.
29. As a site owner, I want relative endpoint URLs resolved against the target document and fragments removed, so that endpoint resolution behavior is unchanged.
30. As a site owner, I want an HTML document with no Webmention advertisement to return no endpoint without throwing, including malformed but parseable markup, so that discovery records the existing no-endpoint outcome.
31. As a site owner, I want the custom `Link` header parser and its tests to remain, so that this change only replaces HTML parsing where the chosen library adds value.

### Mastodon status HTML

32. As a reader, I want Mastodon status HTML converted with `html-to-text` using explicit options, so that visible text stays readable without adding markdown or unexpected wrapping.
33. As a reader, I want paragraphs, line breaks, list items, blockquotes and headings to retain the existing newline/tidying behavior, so that source pages do not change their displayed sentence structure.
34. As a reader, I want script, style and other non-visible content excluded from the body, so that markup code never appears as status text.
35. As a reader, I want HTML entities and non-breaking spaces decoded/cleaned as before, so that status text renders correctly.
36. As a reader, I want anchor elements to contribute their visible anchor text to the body, keeping link URLs separate in the extracted link list as today.
37. As a site owner, I want link targets extracted from the parsed DOM's anchors in document order with duplicates and blanks removed, so that target computation receives the same ordered link set for normal statuses.
38. As a site owner, I want parser tolerance for malformed status HTML and a safe fallback so a status can never crash normalization, so that one unusual post does not fail a poll.
39. As a site owner, I want relative link handling, link roles, card links, quoted-post content links and reaction actor behavior to remain unchanged by the parser swap, so that Webmention targets are unaffected.
40. As a maintainer, I want the hand-written HTML tag stripping, attribute regex and entity decoder used only by Mastodon HTML removed once the library path is live, so that there is one HTML interpretation path.

### Atom and RSS XML feeds

41. As a site owner, I want Atom and RSS XML parsed with `fast-xml-parser`, so that namespaces, CDATA, entities and malformed XML follow a maintained XML parser instead of regex tag matching.
42. As a site owner, I want namespace prefixes ignored consistently so Atom `<entry>` and RSS `<item>` elements are recognized regardless of prefix, so that existing feed compatibility continues.
43. As a site owner, I want single and repeated elements normalized to lists without changing duplicate/order behavior, so that feeds with one link or multiple links produce the same entries.
44. As a site owner, I want Atom entry permalink resolution preserved: alternate/empty-rel link first, `id` fallback, syndication links collected, updated and published timestamps kept, so that syndication discovery maps the same posts.
45. As a site owner, I want RSS item permalink resolution preserved: link text/href alternate, guid `isPermaLink=false` respected, pubDate/published/date and updated timestamps kept, syndication links collected, so that RSS discovery keeps working.
46. As a site owner, I want feed-level next links and HTTP `Link: rel=next` pagination preserved, so that multi-page feeds still advance.
47. As a site owner, I want entry merging, deduplication, timestamp ordering and URL resolution applied after library parsing exactly as before, so that crawl output ordering stays stable.
48. As a site owner, I want malformed XML treated as no usable entries rather than crashing the crawler worker, so that one broken feed does not stop discovery.
49. As a site owner, I want HTML h-feed and microformats parsing to continue through `microformats-parser`, so that the mf2 path and its fixups are untouched.
50. As a maintainer, I want the custom XML tag regex helpers used only by Atom/RSS parsing removed, so that feed XML has one parser.

### Logging dependency

51. As an operator, I want the already-approved rotating file logger to use `winston` and `winston-daily-rotate-file`, so that dual stderr/file output, daily and size rotation, retention and gzip archives are implemented by maintained transports.
52. As an operator, I want the line format, defaults, configuration validation, startup failure handling and flush-on-shutdown behavior described in the rotating file logs spec to remain the acceptance contract, so that library adoption does not change operator behavior.
53. As a developer, I want logger construction isolated behind the existing Logger interface so core modules do not import winston types, so that tests and domain modules stay independent of the transport library.

### Compatibility and cleanup

54. As a site owner, I want outward-facing behavior of endpoint discovery, Mastodon normalization, feed parsing and logging to remain compatible, so that existing interactions, targets and source pages are unaffected.
55. As a site owner, I want only improvements on inputs the hand-written parsers mishandled (comments/scripts, entities, namespaces, CDATA, malformed but parseable documents) to change, so that edge-case fixes are deliberate and tested.
56. As a maintainer, I want no fallback to the removed regex implementations, so that production has a single path through the adopted libraries.
57. As a maintainer, I want no domain/security-critical code replaced beyond the priority list, so that the guarded transport's policy, Webmention state machine, persistence, credential encryption and extension logic remain under this project's tests and control.
58. As a developer, I want import/boundary rules still respected: extension modules do not learn application names in core, parse modules stay pure, and the feed parser worker remains free of I/O, so that the existing architecture tests keep passing.
59. As an operator, I want existing configuration files and environment variables to require no changes for the parsing and S3 SDK adoption, so that upgrading is invisible apart from dependency installation.
60. As a reviewer, I want the author profile spec amended where it previously mandated hand-written SigV4/no runtime dependency, so that future agents see one consistent S3 decision.

## Implementation Decisions

### Runtime dependency manifest

- Move `microformats-parser` from `devDependencies` to `dependencies`; it is imported by the production feed parser and is already used by tests.
- Add `dependencies` entries for `@aws-sdk/client-s3`, `parse5`, `html-to-text`, `fast-xml-parser`, `winston`, and `winston-daily-rotate-file`. Keep existing dev tooling (`typescript`, `@types/node` and any dev-only types) in `devDependencies`. Update the lockfile with the matching resolved versions/integrity entries.
- Production source may import only Node built-ins and packages declared in `dependencies`. The adopted libraries' own bundled types are used; no hand-written type declarations for them.
- No on-demand libraries (`ipaddr.js`, `http-link-header`, `commander`, `grammY`, `Telegraf`, ORM packages) are added by this change.

### S3 SDK upload and transport bridge

- Replace the hand-written SigV4 PUT implementation from the author-profile spec with `@aws-sdk/client-s3`: construct an S3 client configured with the validated `avatarStorage` endpoint, region, bucket, `forcePathStyle`, and explicit credentials from the already-required `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / optional `AWS_SESSION_TOKEN`. Use the PutObject command with Key, Body bytes, ContentType and CacheControl.
- Client options: disable SDK retries (`maxAttempts: 1`) because the durable avatar job queue owns retry count/backoff/next-attempt persistence; configure request checksum calculation and response checksum validation to the “when required” mode so R2/S3-compatible endpoints receive the ordinary signed raw-body PUT without automatic checksum/chunked headers; use the existing configured region/endpoint. 2xx responses complete the job.
- Implement a custom SDK HTTP handler adapter that bridges SDK HTTP requests to the existing guarded transport. Extend the guarded client with a binary PUT operation that accepts arbitrary signed headers, a byte body and an abort signal, uses the same URL scheme check and direct address check/pin or the configured `outboundProxy` CONNECT/TLS path as other guarded requests, never follows a redirect, and enforces the existing timeout/response ceiling. The adapter preserves SDK method/URL/headers/body and maps status, headers and response bytes back to the SDK. It is the only new transport-shaped code.
- The adapter must not re-sign requests, alter payload bytes, swallow abort signals or bypass the proxy when one is configured. S3 error responses become SDK errors carrying HTTP status/code/message; avatar job logs surface those details while redacting credentials/authorization headers. The existing avatar job retry/backoff and object-key/cache-rule behavior stay as specified in the author-profile spec, now feeding through the SDK.
- Remove the custom SigV4 signer and its direct PUT signing path. Update the author-profile spec's conflicting user story/implementation/testing/further-notes wording to point at the SDK decision. The SDK signing implementation is trusted; fake S3 tests verify the wire request observable at the server rather than reimplementing signature verification.

### HTML parsing for endpoint discovery

- Use `parse5` to parse the full target HTML document. Walk real elements in document order for HTML `<link>` and `<a>` elements. Match `rel` whitespace tokens case-insensitively (including the legacy `http://webmention.org/` value), ignore elements without a non-empty `href`, and ignore markup in comments, script/style text and inert template contents.
- Attribute values are HTML-decoded by the parser. Resolve the selected href against the target base URL, strip the fragment and return source `element`, preserving the existing header-first precedence and `DiscoveredEndpoint` shape.
- Keep the custom HTTP `Link` header parser unchanged. Keep the no-endpoint/no-throw behavior; parse5 is tolerant, and any unexpected parse failure yields no HTML advertisement rather than crashing discovery.
- Replace the custom HTML attribute scanner used for endpoint discovery. The resulting URL behavior for normal documents (quoted/unquoted attributes, case, self-closing/void link tags, order across head/body, legacy rel, relative links, fragments, empty href) remains the same.

### HTML parsing for Mastodon content

- Use `parse5` to parse Mastodon status HTML for anchors and `html-to-text` with explicit options for the text body. The text contract: visible text only; script/style/head content excluded; entities decoded and non-breaking spaces handled; `<br>` and block end tags yield newlines; paragraphs and lists remain readable; links contribute their anchor text without appended URL/markdown; line wrapping disabled; then the existing whitespace tidy rules apply. The implementation should choose `html-to-text` options/selectors to meet this contract rather than accepting library defaults that add markdown or URLs.
- Anchor extraction walks parsed DOM anchors in document order, uses decoded `href` values, trims and ignores blanks, deduplicates preserving first occurrence, and keeps existing link role/card/quote handling. Relative URL semantics, if any, remain as before (no new URL resolution policy is introduced here).
- Parsing is pure/synchronous inside normalization/fetch helpers. A malformed fragment must not throw out of normalization; tolerant parser output or a safe empty fallback is acceptable, with links/text still extracted where possible.
- Remove the custom tag-stripping/HTML-entity/attribute helpers that existed only for Mastodon HTML. Do not alter extension interface types or classification semantics.

### XML feed parsing

- Use `fast-xml-parser` for the Atom/RSS XML branch of the feed document parser, configured to preserve attributes, decode standard/numeric entities and CDATA, ignore namespace prefixes for local-name matching, avoid numeric coercion of text values, and return arrays consistently for repeated elements. Validation/tolerance behavior must treat unparseable XML as an empty document result rather than throwing through the parser worker.
- Preserve the existing output contract: `ParsedFeedDocument` fields, Atom/RSS permalink fallback and link relations, syndication URL collection, timestamps, feed/channel-level next links, `Link: rel=next` handling, relative URL resolution, merge/dedupe/order functions, and stable main-thread/worker interface. HTML document parsing still uses `microformats-parser` with its existing fixes.
- Remove only regex XML element/attribute helpers made obsolete by fast-xml-parser. Keep the custom HTTP `Link` header parser shared with discovery.

### Logging

- Implement the `.scratch/rotating-file-logs/spec.md` design using `winston` and `winston-daily-rotate-file` as runtime dependencies. Logger interface/format/defaults/config/lifecycle behavior remain exactly that spec's responsibility; library adoption adds the manifest entries and eliminates any custom rotation code.

### Documentation and cleanup

- Amend the author-profile spec in place where it required a hand-written SigV4 signer and no runtime dependency: point S3 uploads to the official SDK, preserve the custom HTTP handler/proxy bridge requirement, and remove the “no new runtime dependency” note. Add a note that the library-adoption spec supersedes those decisions.
- Update implementation/deployment notes only where they described removed hand-written parsing/signing behavior. No operator config changes are introduced. Keep dependency installation steps current (`npm install`/lockfile).
- Delete obsolete custom parser/signer helpers and their tests once replaced; retain tests that express externally observable contracts at the chosen public seams.

## Testing Decisions

Good tests assert external behavior, not which private helper parsed a document: normalized status text/links, discovered endpoints, `ParsedFeedDocument` output, S3 requests observed by a fake server, log files/stderr, and job retry outcomes. Fixtures use literal expected outputs from HTML/XML specs or existing observed contracts, not values recomputed by the same parser library.

Approved seams:

1. **`parseFeedDocument` pure parsing seam and real worker/crawler path.** Feed HTML mf2 tests remain unchanged through `microformats-parser`. Add Atom/RSS fixtures covering namespaces/prefixes, CDATA, named/numeric entities, single and repeated entries/links, RSS guid permalink flag, relative URLs, feed-level next links and Link-header pagination, dedupe/order/timestamps, malformed XML, and empty/no-entry XML. Drive the existing worker parser/crawler for at least one fixture to confirm worker compatibility. Expected objects are literal outputs matching prior semantics plus newly handled edge cases.
2. **HTML endpoint discovery pure seam.** Exercise `findAdvertisedEndpoints`, `endpointFrom`, and the existing `parseLinkHeader` tests. Cases include Link-header precedence, multiple header values, rel token case/whitespace/legacy relation, `<link>`/`<a>` document order across head/body, unquoted and uppercase attributes, entity-encoded hrefs, comments/scripts/styles/templates ignored, missing/empty href, relative resolution and fragment stripping, malformed/unclosed markup, and empty/no advertisement input.
3. **Mastodon extension public seam with local fake Mastodon API and real pipeline.** Existing status/reaction fixtures and tests remain green. Add HTML fixtures for paragraph/breaks/lists/blockquotes/headings, entities and non-breaking spaces, scripts/styles, comments, malformed markup, anchor text extraction, nested anchors/tags, duplicate/blank hrefs and ordering. Assert normalized body text and `LinkRef[]` roles/order, not library call details. Ensure a malformed status does not fail polling.
4. **`startService` with local fake S3 and fake proxy servers.** With avatar storage configured and an avatar observation whose upload is due, capture the real SDK wire request: method PUT, URL/endpoint/path-style/host, signed `Authorization` (AWS4-HMAC-SHA256 for s3/region), `x-amz-content-sha256`, content type, immutable cache-control, session token when configured, exact payload bytes, no automatic chunked checksum encoding. Exercise `forcePathStyle` toggles. Make the fake S3 fail once and assert one HTTP attempt per avatar job attempt followed by the durable queue's next scheduled retry (no hidden SDK retry). With `outboundProxy` configured assert S3 upload arrives through CONNECT tunnel/proxy; without it assert direct guarded behavior. Exercise 2xx success updating interaction snapshot/ETag without Webmention resend, and sanitized error logging/persistent retry on 4xx/5xx. Also test the guarded binary PUT adapter's redirect refusal/timeout/response cap through this seam or its existing transport contract tests as appropriate.
5. **Logging seam.** Reuse the `.scratch/rotating-file-logs/spec.md` `runCli serve` tests for dual output, format, rotation/retention, config errors and shutdown flush. Verify through the manifest/install that winston packages are runtime dependencies.
6. **Dependency manifest/install verification.** Check `package.json` puts `microformats-parser` and all adopted packages under `dependencies`; `package-lock.json` matches; a production-only install (`npm ci --omit=dev`) followed by typecheck/test imports resolves production modules. This is a packaging invariant check, not a new runtime test API.

Prior art: existing endpoint discovery unit tests, Mastodon extension fake-server tests, discovery crawler/worker tests and fixtures, rotating file logging CLI service tests, service wiring tests with local fake servers/proxies, and the boundary tests keeping application names and fixture imports out of core.

## Out of Scope

- Replacing the guarded HTTP client's address policy, DNS pinning, CONNECT proxy, TLS handling, redirect policy, timeout or size ceilings with a generic HTTP client. Only the binary PUT capability and SDK handler bridge are added.
- The on-demand libraries (`ipaddr.js`, `http-link-header`, `commander`, `grammY`/`Telegraf`, ORM), replacing the custom `Link` header parser, or adding a web framework.
- Rewriting domain modules: pipeline, target computation, source-page rendering, Webmention transport/state machine, persistence/migrations, scheduling, credential encryption, or extension logic beyond parser internals.
- Adding a full S3 SDK abstraction for bucket operations, multipart upload, listing, presigning, deletion, SDK retry/backoff, AWS credential provider chain/SSO/IMDS, or download through the S3 SDK.
- Changing the avatar storage config, object keys, content-addressed caching, overwrite/retention behavior, retry schedule, or no-resend rule.
- Changing the rotating file logging acceptance contract, adding remote log transports, or formatting changes.
- Adding JSON Feed support, rewriting microformats2 parsing, adding HTML sanitization, preserving richer Mastodon formatting, or changing Mastodon link URL semantics.
- Preserving accidental behavior of regex parsers on malformed documents where the adopted parser is more standards-compliant; those changes are deliberate and covered by contract tests.

## Further Notes

The remaining custom code is intentional: domain state machines, persistence, security policy and the transport policy boundary stay under this project's tests. The library adoption replaces protocol/signature/parsing implementations where mature packages carry much more edge-case coverage.

AWS SDK v3 pulls a significant transitive dependency tree. The choice accepts that cost for signing and S3 compatibility, while avoiding extra SDK clients/bundles outside `client-s3`. Configuring checksum behavior and single-attempt retries is important for R2 compatibility and for keeping the avatar job as the only retry state machine.

For R2 via EdgeOne, uploads still go to the R2 S3 endpoint and public URLs still use the configured EdgeOne base; the SDK changes how the signed PUT is built, not the deployment topology.
