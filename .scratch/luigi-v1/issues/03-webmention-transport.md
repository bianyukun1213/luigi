# 03: webmention-transport

**What to build:** Webmentions are actually delivered to a destination on the network.

Endpoint discovery follows the specification's precedence exactly: an HTTP `Link` header first, then the first `<link>` or `<a>` with that relation in document order. Relative endpoints resolve against the target. Query-string parameters on an endpoint are preserved and stay out of the POST body. The POST is form-encoded `source` and `target`. Any 2xx counts as success. A `POST` never follows a redirect. Endpoints are cached per target domain with a time to live, and discovery respects the destination's cache headers.

The network-safety rules apply to every request: HTTP and HTTPS only, public addresses only, the checked address pinned for the request, redirects re-checked, and a response size ceiling.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] A destination advertising the endpoint only in a `Link` header is discovered
- [ ] A destination advertising it in both a `Link` header and a `<link>` element resolves to the header's value
- [ ] A destination advertising two `<a>` elements resolves to the first in document order
- [ ] A relative endpoint is resolved against the target URL, not the source URL
- [ ] An endpoint carrying query parameters receives them intact
- [ ] The POST body is form-encoded and the destination sees exactly the source and target strings that were passed in
- [ ] 200, 201, and 202 are all recorded as success
- [ ] A 201's status URL is retained rather than discarded
- [ ] A destination whose page is a 404 is recorded as failed, and a destination that times out is recorded as error and retried
- [ ] A second delivery to the same domain reuses the cached endpoint, and the cache expires
- [ ] An endpoint resolving to a loopback or private address is refused and nothing is sent
- [ ] An endpoint that redirects is not followed by the POST, and a redirect to a private address is refused
- [ ] A response larger than the ceiling is abandoned rather than buffered
