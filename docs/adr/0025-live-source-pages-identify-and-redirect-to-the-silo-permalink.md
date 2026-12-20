# ADR-0025: Live source pages identify and redirect to the silo permalink

## Status

Accepted. Amends ADR-0003's choice that every entry-level `u-url` and canonical
URL name the source page and that the page never navigates visitors onward. The
Webmention `source` remains the permanent, `luigi`-owned page; the verification
document, its target links and its HTTP response remain intact. Further
amended by ADR-0032: a request is answered from the stored snapshot, and the
subject is re-observed in the background, so a temporarily unavailable silo
leaves that snapshot in place instead of rendering an error page.

## Context

A source page is both the document a Webmention receiver fetches and a page a
person can open. Today its `h-entry` `u-url` and its canonical URL both name the
`luigi` page, and the interaction's address on its silo appears only as a plain
visible link. Bridgy's pages instead identify the native silo post with
`u-url` and send a browser directly there while still serving the microformats2
document at the Bridgy URL. The user wants that behavior for `luigi`.

The interaction's address on the silo is its **silo permalink**, already carried
by an extension as the optional `siloUrl` and retained on the recorded
interaction. It is separate from the **target**, which is on the user's own
site, and from the **source**, which is the `luigi` source page URL sent as the
Webmention `source`.

A real HTTP redirect would break verification: a receiver that follows it reads
the silo's page, which has no reason to link to the target. Deciding between a
redirect and the document from request headers would make protocol verification
depend on receiver behavior. An HTML `meta refresh` keeps one response for every
client. Clients that parse the response as a plain document still receive the
complete entry and its target links; browser-like clients that execute the
refresh go to the silo.

## Decision

### When the behavior applies

It applies to every **live** source page whose interaction has a usable silo
permalink. This covers all six interaction types and all existing records. The
renderer reads the stored `siloUrl` on each request; no backfill or data
migration is required.

A silo permalink is usable when it is a parseable absolute `http` or `https` URL
after trimming surrounding whitespace, contains no user credentials, and does
not name the source page itself. Usability is a property of the stored address,
checked without contacting the silo. The trimmed address is used verbatim, with
its path, query and fragment preserved. Addresses that fail these conditions
are unusable.

### What a live page with a usable silo permalink serves

The response keeps the source page's existing HTTP status and content type. It
is still a complete microformats2 entry with the same body, author, publication
time, target links and exact target URLs. The `Webmention` `source` parameter
still uses the `luigi` source page URL. No HTTP 3xx response is introduced, and
the response does not vary by `Accept`, path, query or any other request
property.

Three things in that response change together:

- The entry-level `u-url` is the silo permalink.
- `<link rel="canonical">` is the silo permalink.
- `<head>` contains `<meta http-equiv="refresh" content="0;url=…">`, with the
  silo permalink as its destination. The URL is escaped for its HTML attribute
  context.

The existing “Happened on” anchor becomes the entry's one visible `u-url`
anchor. It carries `rel="nofollow"`, keeps the silo host as its visible text and
points to the silo permalink. The separate anchor that previously pointed at
the source page is removed. The author's h-card `u-url` is the author's profile
link and stays unchanged. The existing `noindex` robots directive stays.

### Fallbacks and other page states

A live page with no usable silo permalink keeps the existing self-identifying
shape: canonical and the one visible entry-level `u-url` point to the source
page, and there is no refresh. An unusable stored address gets no visible
outbound link.

A tombstone keeps its 410 response and deletion notice. Its canonical and
entry-level `u-url` remain the source page's own URL, it shows no target or silo
link, and it carries no refresh, even when the stored address would be usable on
a live page.

The temporarily unavailable error page keeps its status and content. It has no
`h-entry` and carries no refresh.

### Effects on stored pages and delivery

This is a presentation change. Existing interactions, source pages, targets and
delivery state stay as recorded, and no Webmention redelivery is queued
proactively. The rendered bytes and therefore the ETag change on the next
request for affected live pages; a receiver that refetches the source receives
the new representation.

The admin interface keeps its existing source page link and adds no bypass
route or query parameter. Opening that link in a browser follows the same
refresh as any other browser visit.

## Consequences

A browser visitor reaches the interaction on its silo, and microformats
consumers see the same native address in `u-url` and canonical. Keeping the
complete verification document in the original response preserves the
Webmention contract for clients that read the response body. The deliberate
cost is that a verification client which executes `meta refresh` will navigate
away from that document and fail to find the target on the silo page. This
matches Bridgy's trade-off and is accepted for browser-like clients.

Shape-only validation keeps rendering network-free and deterministic. A silo
may later remove the post or make its URL unreachable; `luigi` still sends
visitors to the address supplied by the extension and leaves the outcome to the
silo. The stored address's scheme and shape are checked, while its reachability
is never guaranteed.

## Alternatives considered

**Return an HTTP 3xx redirect.** Rejected: a receiver that follows it sees the
silo page and cannot verify its link to the target. HTML `meta refresh` leaves
the verification document in the original response.

**Return an HTTP 3xx only when request headers suggest a browser.** Rejected:
verification would depend on what headers a receiver sends, the concern that
led ADR-0003 to reject a conditional redirect.

**Keep the self `u-url` and the plain silo link.** Rejected: it leaves the
source page identifying itself as the entry and does not match the Bridgy
behavior the user wants.

**Apply the change only to replies or only to interactions observed after
deployment.** Rejected: the behavior describes live source pages generally, and
the stored `siloUrl` already supplies what every interaction type needs.

**Check that the silo permalink is reachable before rendering.** Rejected:
rendering would acquire network latency and nondeterminism, and a temporarily
unreachable silo would silently change the published page.

**Add a non-refreshing viewing route for administrators.** Rejected: the admin
page already separates the source page link from the displayed silo URL, and a
second representation would add a public way to vary the verification response.
