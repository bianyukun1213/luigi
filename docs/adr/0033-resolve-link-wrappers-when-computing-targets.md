# ADR-0033: Resolve link wrappers when computing targets

## Status

Accepted. Extends ADR-0008 and ADR-0010: an extension may declare an optional,
pure expansion for a link wrapper, and target computation uses the resulting
**link destination** as an own-site candidate. The stored link keeps the URL the
silo published. Classification is unchanged from ADR-0020.

## Context

On Telegram the user shares own-site posts in Instant View form:
`https://t.me/iv?url=<percent-encoded destination>&rhash=<template hash>`.
Telegram puts that wrapper URL in the message's link entities. The destination
is the `url` query parameter; `rhash` selects an Instant View template.

`computeTargets` decides whether a `LinkRef.url` is a target by checking its
hostname against `ownSites`. A wrapper's hostname is `t.me`, so an Instant View
link never matches the user's blog even when the destination does. A direct
comment under such a channel post is recorded as a targetless interaction: it
has no source page, target row or delivery, and waits for a link or mapping that
produces one.

Adding `t.me` to `ownSites` would make the wrapper URL the target, which
contradicts ADR-0010's rule that a Webmention goes to a URL on the user's own
site. Following the wrapper over the network would add a request, a failure
mode and a redirect surface that reading the destination does not need. The
silo is the only side that knows its own wrapper formats, and reading one is
ordinary normalization work: a pure string operation over data the silo
already supplied.

## Decision

### A link wrapper names a link destination

A **link wrapper** is a silo-published URL whose destination is carried inside
it, such as a Telegram Instant View link. Its **link destination** is the URL
it names, before own-site matching. A link destination may be on any site; it
becomes a **target** only when it is on one of the user's configured own sites.
The target remains the URL a Webmention is sent to, and the source page still
renders a link to that target exactly as computed, so receiver verification is
unchanged.

For a Telegram Instant View link the link destination is the decoded value of
the `url` query parameter. `rhash` takes no part in it. The destination is kept
as decoded, without further rewriting or canonicalization, and enters target
computation unchanged. A destination on another site produces no target.

### Both published link forms resolve to the same candidate

Plain own-site links and wrapped links are both accepted. Each published
`LinkRef` resolves to at most one candidate URL: the link destination when its
URL is a recognized wrapper, otherwise the published URL itself. A wrapper that
cannot be read falls back to its published URL.

Targets are deduplicated by the resulting candidate URL string, with the
existing role priority selecting the role when several links reach the same
URL. An interaction that publishes both a plain link and one or more wrappers
to the same blog post therefore produces one target row and one delivery.

### The extension owns wrapper formats; the core owns target computation

An extension may declare an optional method on its contract:

```ts
expandLinkUrl?(url: string, identity: SiloIdentity): string | null;
```

It is pure and synchronous and makes no network request. It returns the link
destination for a wrapper the extension recognizes and `null` otherwise. The
core calls it for each `LinkRef` before own-site matching and uses the published
URL when the method is absent or returns `null`. Own-site filtering, role
priority, direct-link target selection, source pages and delivery remain core
responsibilities. Syndication mapping triggers continue to compare the
silo-published URLs with `siloCopyUrl` using the extension's existing URL
canonicalization; link destination resolution feeds only direct own-site
candidates.

Only the Telegram extension implements this capability. It recognizes an
http(s) URL on `t.me`, `www.t.me`, `telegram.me`, `www.telegram.me` or
`telegram.dog` whose path is `/iv` (allowing a trailing slash) and whose query
has a non-empty `url` parameter naming an absolute http(s) URL. Other query
parameters do not change the destination. Resolution reads exactly one
wrapper: it follows no redirects and unwraps no nested wrapper. It applies to
every link candidate the Telegram extension emits from message or caption
entities, including the links a comment inherits from its subject channel
post. A `tg://` wrapper is outside this version.

### Published links stay stored; resolution happens when targets are computed

Normalization keeps producing `LinkRef` values with the URL the silo
published. The stored interaction links and the content hash used for edit
detection are unchanged. Expansion is applied whenever targets are computed
from those stored links: recording an observation, rendering a stored source
page and the existing startup recalculation.

`recalculateTargetsForRecordedInteractions` therefore resolves stored links as
well. A targetless interaction whose stored link is a wrapper gains its first
target and source page through the ordinary promotion rule, and an existing
page gains missing targets the resolution newly reaches. Existing target rows,
tombstones and delivery state keep the rules already in force. No schema
change or data migration is introduced, and the normal startup recalculation
covers recorded interactions.

Telegram classification does not change: channel posts remain silo posts and
only their direct comments become interactions. A decoded link inherited from
the subject channel post is a target candidate for the comment; a channel post
itself still creates no source page or Webmention.

## Alternatives considered

**Rewrite `LinkRef.url` to the destination during normalization.** This loses
the published wrapper from the stored record, changes the content hash of
items whose text did not change, and leaves already-recorded targetless
interactions holding a wrapper URL that a later recomputation cannot decode.

**Teach the core to recognize `t.me/iv` links.** A Telegram-specific wrapper
format would sit in the silo-independent target computation and every future
silo wrapper would need another core branch.

**Rely on syndication mappings for every Telegram post.** A mapping from the
channel post URL to the own-site post works today, but it must be created for
each pair and does not cover a blog link in a comment body. Mappings continue
to work as an independent path and combine with direct targets under the
existing deduplication rule.

**Configure `t.me` as an own site.** The resulting target would be Telegram's
wrapper URL rather than the user's blog, and would still require `t.me` to be
treated as the user's own domain.

## Consequences

A Webmention target may now differ from the URL the silo published; it is the
link destination that falls on an own site. The own-site rule of ADR-0010 is
unchanged.

Telegram's Instant View links join plain own-site links as target sources with
no network cost or new configuration. Every link candidate is considered, so
an Instant View link in a comment body works as well as one in the channel post
it replies under.

The extension contract gains one optional capability. An extension that omits
it keeps its previous target computation, and an extension that implements it
supplies a deterministic pure answer that the core can apply during any target
recomputation.
