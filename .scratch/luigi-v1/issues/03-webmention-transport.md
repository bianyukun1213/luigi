# 03: webmention-transport

**What to build:** Webmentions are actually delivered to a destination on the network.

Endpoint discovery follows the specification's precedence exactly: an HTTP `Link` header first, then the first `<link>` or `<a>` with that relation in document order. Relative endpoints resolve against the target. Query-string parameters on an endpoint are preserved and stay out of the POST body. The POST is form-encoded `source` and `target`. Any 2xx counts as success. A `POST` never follows a redirect. Endpoints are cached per target domain with a time to live, and discovery respects the destination's cache headers.

The network-safety rules apply to every request: HTTP and HTTPS only, public addresses only, the checked address pinned for the request, redirects re-checked, and a response size ceiling.

**Blocked by:** 01

**Status:** done

- [x] A destination advertising the endpoint only in a `Link` header is discovered
- [x] A destination advertising it in both a `Link` header and a `<link>` element resolves to the header's value
- [x] A destination advertising two `<a>` elements resolves to the first in document order
- [x] A relative endpoint is resolved against the target URL, not the source URL
- [x] An endpoint carrying query parameters receives them intact
- [x] The POST body is form-encoded and the destination sees exactly the source and target strings that were passed in
- [x] 200, 201, and 202 are all recorded as success
- [x] A 201's status URL is retained rather than discarded
- [x] A destination whose page is a 404 is recorded as failed, and a destination that times out is recorded as error and retried
- [x] A second delivery to the same domain reuses the cached endpoint, and the cache expires
- [x] An endpoint resolving to a loopback or private address is refused and nothing is sent
- [x] An endpoint that redirects is not followed by the POST, and a redirect to a private address is refused
- [x] A response larger than the ceiling is abandoned rather than buffered

## Comments

Implemented and committed. `node:http` with the address already decided is the
driver, so nothing new has to be installed: `npm test` runs the suite,
`npm run typecheck` checks it. The transport's tests talk to a real server on the
loopback interface; nothing is mocked, as the spec's testing decisions require.

Where it lives:

- `src/delivery/guarded-fetch.ts` — the client every request goes through: HTTP
  and HTTPS only, every resolved address checked, the checked address pinned for
  the connection, redirects re-checked hop by hop, a POST that stops at a 3xx, and
  a byte ceiling that truncates rather than buffers.
- `src/core/address-guard.ts` — the address decision, as a table over the IANA
  special-purpose registries for both families. An IPv4-mapped IPv6 address is
  decided by the IPv4 it carries.
- `src/delivery/endpoint-discovery.ts` — the specification's precedence (a `Link`
  header, then the first `<link>` or `<a>` in document order), relative
  resolution against the target, fragment stripping, and the destination's own
  cache headers read as a time to live.
- `src/delivery/endpoint-cache.ts` — the entry map, with lazy expiry and a bound.
- `src/delivery/webmention-transport.ts` — discovery, the form-encoded POST, and
  the mapping from status to the delivery vocabulary.
- `src/fixtures/local-server.ts` — the local receiver, with its request log.

Decisions worth carrying into later tickets:

- **The pin is `node:http`'s `lookup`, not `fetch`.** `fetch` resolves the
  hostname itself, which is the same resolution a hostile DNS answer would win a
  second time, so the client presents a small result type instead of a stream.
  `autoSelectFamily` is on by default in Node 24, so the injected `lookup` answers
  in whichever shape the caller asked for.
- **A refused address is `failed`, and the cached endpoint is forgotten with it.**
  An address that may not be reached is settled, so it sits beside the 4xx and DNS
  cases rather than the retryable ones. A name that did not resolve this minute is
  different, and leaves the cache alone.
- **The ceiling truncates rather than throws.** `GuardedResponse.complete` says
  whether the body was cut off, so discovery fails a page it could not finish
  reading (the advertisement may be further down) while a POST is satisfied by the
  status line alone.
- **The cache is per domain, keyed scheme + host, with a trailing `/` for a home
  page**, as `docs/design/core-state-machine.md` settles. A miss is cached too; a
  page that could not be read is not. The consequence to watch: a site that
  genuinely advertises one endpoint under `/post/` and another under `/notes/`
  would have its second answer served from the first section's entry. The prior
  art has the same shape and the reviewer raised it; the decision stands as
  written, and the fix, if it is ever wanted, is a per-path key.
- **A page that could not be read is not "no endpoint".** `TargetUnreadableError`
  separates a 404 from a 200 that advertises nothing, which is the difference
  between a mistake on the site and a site that takes no mentions. This changes
  `delivery.test.ts`'s scripted 404 only in what the real transport reports; the
  state machine is untouched.
- **The discovery body is read whatever the destination calls it.** The
  specification's precedence is about where an advertisement appears, and a
  receiver with a misconfigured `Content-Type` still advertises the endpoint it
  accepts.
- **`redirectLocation` was added to `DeliveryOutcome` and then removed.** Nothing
  consumes it — `attemptOutcome` records no such field — so the refusal carries
  the redirect in its message instead.
- **The deadline is one per delivery**, composed with the shutdown signal. A
  socket Node aborts reports `AbortError` whether the deadline fired or the
  process is stopping, so the signal's own reason is what tells the two apart.
- **`isLoopbackAddress` is exported from `core/address-guard.ts`** as a test seam.
  The production policy is `isPublicAddress`; a test that needs a real socket
  needs an address the machine actually has.

Reviewed on both axes (standards and spec) before committing. What that review
changed:

- **Fixed.** The cache is per domain with the home-page key, as the settled design
  says, and its tests now observe reuse rather than distinct paths. Element
  discovery no longer depends on the `Content-Type`. A relative `Location` is
  resolved for a 201 as well as for a redirect. The duplicate URL-parse-and-require-HTTP
  shape moved into `eligibleUrl`, shared by both callers. `#describeFailure` takes
  the cache key it was recomputing, drops a `phase` field that only logging used,
  and no longer restates the outcome's reason and error. `reasonFromErrorCode`
  collapsed to the two cases it distinguishes. The two cache-policy tests now test
  what their names claim. The design doc records the two new `failed` causes and
  the cache's exact key.
- **Declined, with the reason recorded above.** Per-path cache keys. Negative
  caching, which the spec's "respect the destination's cache headers" instruction
  supports rather than forbids. `isLoopbackAddress`'s home in the core.
- **Still open for its own ticket.** The guarded client is not yet in
  `ExtensionContext`, so an extension does not inherit it until 08 wires it; the
  class comment says so. Per-silo rate limiting belongs with the poll cadence.
  A host whose answers mix permitted and private addresses has the refused answer
  reported while the permitted one is the address actually dialled — no leak, and
  a confusing message in a case that does not arise for a receiver.
