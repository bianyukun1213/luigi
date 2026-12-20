# ADR-0003: `luigi` sends Webmentions and hosts its own source pages

## Status

Accepted. Amended by ADR-0025: a live source page identifies itself with the
interaction's **silo permalink** when one is usable and navigates browser
visitors there with an HTML `meta refresh`. `luigi` continues to own and serve
the page, and a Webmention's `source` remains that `luigi` URL. Further amended
by ADR-0030: an interaction is recorded as targetless first, and its permanent
source page is created when its first own-site target appears. Further amended
by ADR-0032: a live source page is answered from its stored snapshot, and its
subject is re-observed by a background source page refresh.

## Context

The prior art service does two opposite jobs: it converts interactions on other applications into outgoing Webmentions, and it converts incoming Webmentions into posts on a user's account in another application. Doing both means inbound Webmention receiving, microformats2 parsing of arbitrary third-party sites, and write scopes on every silo's authentication.

Separately, Webmention places a hard requirement on the sender: the `source` URL must be a fetchable document containing a link that exactly matches the `target`, or the receiver rejects the mention. A URL on the third-party application cannot serve this role, because the sender does not control it and its content is the application's to decide.

## Decision

Version one listens only: interactions on other applications become outgoing Webmentions. `luigi` renders and serves a source page for every propagatable interaction, at a permanent URL it owns. Sending is limited to URLs on sites the user has verified as their own.

The source page always renders as microformats2 HTML at the same URL, with a visible link to the original interaction. It never issues an HTTP redirect, even for browser requests.

## Consequences

A redirect to the application's original page was considered for browser visitors and rejected for this version. The verification path is the reason: a receiver's fetch must reach a document that links to the target, and making the response depend on the request's `Accept` header turns a protocol requirement into an assumption about what receivers send. A visible link costs nothing and works unconditionally. A conditional redirect remains available later as a layer that leaves the verification path untouched.

Limiting targets to the user's own verified sites is what makes the interaction-type split tractable, and it removes the abuse surface of an arbitrary-URL sender.

The source page becomes a first-class record with its own lifecycle, because the specification requires re-sending every previously sent mention when the source is updated, and a 410 plus re-send when it is deleted. See ADR-0004 and `src/repository/interface.ts` for the durable lifecycle.

## Alternatives considered

**Both directions in version one.** Rejected as roughly doubling the authentication and target-space surface before the send path is proven.

**Pointing `source` at a page on the user's own site.** Rejected because it only works when the user's site already publishes a page for every application interaction — the exact case that reverse-mapping exists to avoid.
