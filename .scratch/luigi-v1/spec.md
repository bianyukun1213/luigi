# Spec: `luigi` v1 — interactions on other applications become Webmentions

Status: superseded by [luigi-single-user/spec.md](../luigi-single-user/spec.md)

Design input for this spec: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0001 through ADR-0008](../../docs/adr/), [core-state-machine.md](../../docs/design/core-state-machine.md), [extension-interface.ts](../../docs/design/extension-interface.ts).

## Problem Statement

Someone publishes on their own site and then syndicates a copy to an application like Mastodon or Telegram. People reply, like, and boost that copy, and from the site owner's point of view all of that conversation happens somewhere they can neither see nor keep. Their own site has no record of it, and their readers have no record of it.

The existing answer is a hosted third-party service, in Python, on a proprietary platform stack, that a site owner subscribes to rather than runs. It handles only the applications it supports, and there is no way to add one without editing the service's core.

## Solution

A self-hosted service, written in TypeScript, that polls the applications a user has connected, converts the interactions it finds into Webmentions, and delivers those Webmentions to the user's own site — where any Webmention-capable site setup already knows how to display them.

Support for each application lives in an extension behind a declared interface, so a new application is a new extension rather than a change to the core.

The user runs one instance. It serves its own login, a minimal web interface, an HTTP endpoint that serves the source pages receivers fetch to verify each Webmention, and a background loop that polls and delivers.

## User Stories

### Connecting accounts

1. As a site owner, I want to connect my Mastodon account by signing in on my own instance, so that `luigi` can read the interactions on my posts without me handling a token.
2. As a site owner, I want the authorization I grant to be read-only, so that a bug in `luigi` cannot post, boost, or delete anything as me.
3. As a site owner, I want to connect a Telegram bot to my channel, so that `luigi` can read the comments on my channel's posts.
4. As a site owner, I want to be told exactly which permissions a Telegram bot needs and which group it must be an administrator of, so that the extension works on the first try instead of silently seeing nothing.
5. As a site owner, I want to connect more than one account, including two accounts on different Mastodon instances, so that one installation covers everywhere I publish.
6. As a site owner, I want to see each connected account's identity, last successful poll, and last delivery time, so that I can tell whether it is actually working.
7. As a site owner, I want to disconnect an account and have its stored credential deleted, so that revoking access is a single action.
8. As a site owner, I want a new account's first poll to happen immediately rather than after the normal interval, so that I can confirm the connection works before walking away.

### Registering my own sites

9. As a site owner, I want to sign in to `luigi` with my own domain, so that I do not need to invent a new username and password.
10. As a site owner, I want `luigi` to refuse to send Webmentions to a URL I have not proven is mine, so that a misconfiguration cannot make the service send unsolicited mentions to a stranger.
11. As a site owner, I want to add a second domain by linking it from my primary domain, so that owning two domains does not mean signing in twice.
12. As a site owner, I want to see which domains `luigi` currently considers mine, so that I can notice one that is missing or one that should not be there.
13. As a site owner, I want the verification of an additional domain to be a page fetch rather than another login, so that adding it is quick.

### Mapping my posts to their syndicated copies

14. As a site owner, I want `luigi` to discover the relationship between my own posts and their copies on other applications by reading the syndication links on my own site, so that a like on a copy can be turned into a Webmention to the post it belongs to.
15. As a site owner, I want that discovery to run without me doing anything, so that publishing a new post and syndicating it is enough.
16. As a site owner, I want to import a batch of mappings by hand as well, so that I can cover posts whose relationship the automatic discovery cannot work out.
17. As a site owner, I want to see how many mappings exist and when the last discovery run happened, so that I can tell whether the automatic path is working.
18. As a site owner, I want `luigi` to remember that it looked at one of my posts and found no syndication link, so that it does not repeatedly re-fetch a page that has nothing to tell it.
19. As a site owner, I want `luigi` to re-check a post when its syndication links change, so that editing a post to point at a new copy is picked up.

### Receiving Webmentions on my site

20. As a site owner, I want a reply on Mastodon to become a Webmention on the post it replies to, so that my site shows the reply alongside the post.
21. As a site owner, I want a like on Mastodon to become a Webmention, so that my site can show who liked it.
22. As a site owner, I want a boost to become a Webmention, so that my site can show the reshare.
23. As a site owner, I want a comment on my Telegram channel's post to become a Webmention, so that my site shows the discussion that happened on Telegram.
24. As a site owner, I want every interaction type to arrive as the right kind of Webmention, so that my site renders a like as a like rather than as an unclassified mention.
25. As a site owner, I want an interaction that produces no Webmention to produce no record either, so that the store does not fill with things I will never look at.
26. As a site owner, I want the Webmention's source URL to stay the same for the lifetime of the interaction, so that editing it or re-sending it does not create a second, duplicate mention on my site.
27. As a site owner, I want editing my post to trigger a re-send to everything that interaction was previously sent to, so that receivers see the update — including where the link is gone.
28. As a site owner, I want deleting an interaction's subject to make its source page report gone, and to notify everything previously notified, so that my site does not keep displaying a mention whose subject no longer exists.

### Seeing what happened

29. As a site owner, I want to see, per interaction, which URLs it was sent to and what happened at each, so that I can tell a working setup from a broken one.
30. As a site owner, I want to distinguish "no Webmention endpoint was found at the destination" from "the destination rejected it" from "the destination was temporarily unreachable", so that I know whether to fix my site or just wait.
31. As a site owner, I want to see why a particular interaction produced nothing, so that I am not left wondering whether `luigi` saw it at all.
32. As a site owner, I want to see a Telegram loss window recorded as a visible gap, so that a period with missing comments reads as "we lost these" rather than as "nobody commented".
33. As a site owner, I want to re-send a failed delivery without waiting for my post to change, so that I can recover from a mistake on my own site.
34. As a site owner, I want to see the last poll time and the current interval for each account, so that I can tell whether cadence is behaving.

### Reliability over time

35. As a site owner, I want pending deliveries to survive a restart, so that restarting the service does not silently drop notifications.
36. As a site owner, I want polling to resume correctly after a restart without re-sending everything, so that a restart is invisible to the sites I notify.
37. As a site owner, I want each poll to continue from where the last one stopped, so that a gap in uptime does not mean a permanent gap in interactions.
38. As a site owner, I want the service to back off when an application reports that I am being rate limited, so that `luigi` does not get my account throttled or banned.
39. As a site owner, I want each application's poll interval to stay within bounds that suit that application, so that a slow application does not get hammered and a fast one does not get neglected.
40. As a site owner, I want polling to slow down when an account has been quiet for a long time, so that an idle installation does not keep spending quota.

### Running and operating it

41. As a self-hoster, I want to run one process, so that deployment is a single unit rather than an orchestration problem.
42. As a self-hoster, I want the default storage to need no separate database server, so that installing is one binary plus a data directory.
43. As a self-hoster, I want schema changes to be applied automatically on startup, so that upgrading is not a manual migration step.
44. As a self-hoster, I want to know what environment variables are required and what each does, so that I can configure it without reading the source.
45. As a self-hoster, I want to be told at startup if my encryption key is missing or malformed, so that I fail immediately rather than at the first credential write.
46. As a self-hoster, I want session and credential material to be unreadable in a database backup, so that copying the database for debugging is not a disclosure.
47. As a self-hoster, I want to rotate the encryption key without invalidating every user's connection, so that a routine security action is not a service outage.
48. As a self-hoster, I want each user's accounts, mappings, and delivery records to be visible only to them, so that one instance can serve several people.
49. As a self-hoster, I want to run a local demonstration with fake applications and no real credentials, so that I can see the whole pipeline work before registering an OAuth application anywhere.
50. As a self-hoster, I want `luigi` to never post to an address on my own network, so that a hostile endpoint advertised by someone else's page cannot be used to probe my infrastructure.

### Writing an extension

51. As an extension author, I want to add support for a new application by implementing one interface, so that I do not need to understand or modify the delivery pipeline.
52. As an extension author, I want to write my normalization as pure functions over recorded API responses, so that I can test my application's rules without a network or a live account.
53. As an extension author, I want the HTTP client handed to me rather than constructing my own, so that my extension inherits rate limiting, timeouts, and the network-safety rules without reimplementing them.
54. As an extension author, I want to declare which credential flow my application uses, so that the core renders the right sign-in experience without knowing my application's name.
55. As an extension author, I want to declare what my application can and cannot do, so that the core does not attempt a reaction enumeration my application does not support.
56. As an extension author, I want to declare my poll interval bounds, so that the core's cadence policy respects my application's limits.
57. As an extension author, I want to declare how my application's HTTP errors map onto retry, back-off, and disablement, so that a revoked credential is handled the same way everywhere.
58. As an extension author, I want my extension to hold no state between calls, so that I do not need to reason about restarts or concurrency.
59. As an extension author, I want my extension to never construct a URL that `luigi` serves, so that I cannot accidentally make an interaction's permanent URL depend on my application's identifier format.

### Keeping the architecture intact

60. As a maintainer, I want the core to contain no application names, so that adding an application never means editing the pipeline.
61. As a maintainer, I want a test fixture extension that reproduces the known failure modes of the prior art, so that a regression that reintroduces them fails the suite.
62. As a maintainer, I want a fixture extension exercising a credential flow, a capability, an error mapping, and a poll cadence that differ from any real application's, so that the interface is validated against more than the two applications shipped.
63. As a maintainer, I want to replace the storage implementation with an in-memory one in tests, so that pipeline behaviour can be tested without a database.
64. As a maintainer, I want the interaction-type vocabulary to be closed, so that an extension cannot introduce a type the core cannot render.

## Implementation Decisions

### Scope

Version one converts interactions on other applications into outgoing Webmentions. Applications supported in version one: **Mastodon** and **Telegram**. The extension interface is built to admit Bluesky and GitHub next without changing the core.

### Extension boundary

The extension owns authentication, fetching, and pure normalization. The core owns the interaction-type table, visibility policy, edit detection, target computation, the source page, and the whole delivery pipeline. **An extension never constructs a URL that `luigi` serves.**

An extension provides: authentication and identity derivation; fetching own posts and the interactions on them, including thread expansion, quoted-post resolution, and reaction enumeration; a pure `classify`; a pure `normalize`; silo-URL canonicalization; a declared credential flow; declared capabilities; declared poll bounds; and an HTTP-error mapping.

`classify` answers whether a fetched item is a propagatable interaction, one of the user's own posts, or neither. The outcome that is neither produces no record.

`normalize` returns the author's comparable identity, the body to render, the publication time, a public flag, and a list of links each annotated with how the silo attributes it. Because both functions are pure and synchronous, everything they need must already be present on the item — which is why thread expansion belongs to the fetch.

The extension answers whether its silo considers an interaction public. The core decides that a non-public interaction produces no Webmention.

### Source pages

The core renders and serves a source page for every propagatable interaction, at a permanent URL it owns. The URL contains an opaque identifier minted once and stored, never derived from the silo's own identifier format, so no application's encoding conventions reach the URL space.

The page is microformats2 HTML containing a link that exactly matches each target. It renders the **current** links: a target that is no longer linked is not rendered, but its record survives so that a re-send still reaches it.

The page always renders at the same URL and never issues an HTTP redirect.

When the subject of an interaction is gone, the page reports gone and a tombstone is served; every previously notified target is then re-notified.

An endpoint cache is kept per target domain with a time to live, because a receiver advertises one endpoint for its site.

### State

Three records carry the pipeline:

- **Interaction** — one thing someone did. Keyed by silo account plus the silo's stable item identifier. Carries the interaction type, the author's comparable identity, the rendered body, the publication time, and a content hash used for edit detection.
- **Source page** — one per propagatable interaction, carrying the permanent opaque identifier and a state of live or tombstone.
- **Target** — one row per source page and target URL pair, whose pair is unique. Carries the delivery state, attempt count, last attempt time, and the endpoint last used.

The load-bearing invariant: **a target row is never removed while its source page lives.** It is the record of what was previously notified, which is what makes re-sending after an edit satisfy the requirement to notify targets that are no longer linked.

Delivery states are unsent, sent, skipped, failed, and error. A 2xx is success. A missing endpoint and a malformed URL are skipped. A client error or a DNS failure is failed. A server error, a timeout, or a rate limit is error and is retried with back-off.

Re-fetching one interaction for a page render reports one of three outcomes: available, deleted, or temporarily unavailable. Deletion and unavailability are distinct because the first triggers a gone report and a re-notification, while the second renders an error page and retries later.

The poll cursor is opaque to the core, persisted verbatim, and handed back unread.

### Configuration and credentials

Environment variables provide: the encryption key or keys, the public base URL, the data directory, and each silo's client credentials where the silo requires them.

Credentials are encrypted at rest with a versioned key. The configuration may carry several keys at once, exactly one for encryption and the rest accepted for decryption only, so rotation is add-key, re-encrypt in the background, remove-old-key.

Session material is not stored in a form that a database reader can use directly.

Extensions declare their credential flow's shape from a small closed set — a redirect flow, a paste-a-token flow, and a paste-a-bot-token flow — and the core renders a template per kind. The core never learns an application's name to decide how to authenticate it.

### Own sites

A user's identity is a URL, established by signing in through IndieAuth. Additional domains are accepted only when the identity document declares them with a relation of `me`. Acceptance is at the domain level.

`luigi` must therefore run its own authorization and token endpoints and its discovery document, because the external login service verifies a user's identity but does not issue `luigi`'s session.

Target computation refuses any URL that is not on a verified own site. Interactions whose links point only at other people's sites produce no target and send nothing.

### The h-feed crawler

The crawler fills the mapping between the user's own posts and their copies on other applications by reading syndication links from the user's own site. It is full-depth: it fetches the identity page, discovers feeds through `rel="feed"` and alternate links, parses the feed's entries ordered by update and publication time, and reads the syndication link from each entry, falling back to fetching the entry's permalink.

It stores negative results so a page with nothing to tell it is not re-fetched, and it re-checks a page whose syndication links have changed.

Feed parsing is CPU-bound and runs on a worker thread.

### Process and scheduling

One process runs the HTTP server, the poll loop, and delivery. CPU-bound work runs on worker threads, so a parse cannot stall source-page responses.

The extension declares minimum and maximum poll intervals. The core owns the policy between them: a newly connected account polls promptly, a long-quiet account slows down, and a reported rate limit causes a back-off. Intervals are jittered so several accounts do not poll in lockstep. Polls for one account never overlap.

### Injected HTTP

Extensions receive the HTTP client rather than constructing one. That client carries timeouts, a User-Agent identifying the service, per-silo rate limiting, a cache honoring the destination's cache headers, and the network-safety rules: only HTTP and HTTPS, only public addresses, the checked address pinned for the request, redirects re-checked, a POST never following a redirect, and a response size ceiling.

### Repository

All persistence goes through an asynchronous repository interface. The only shipped implementation is SQLite in write-ahead-log mode with writes serialized through a single channel. Schema migrations run on startup.

### Application-surface agreements worth recording

**Bluesky**, when added: identifier is a DID and the handle is separate; the canonicalizer must not follow HEAD redirects because the API does not answer them; AT-URIs contain slashes and must not reach the source URL space, which the opaque identifier already guarantees.

**Mastodon**: the canonicalizer is built per instance, and a URL whose domain is not that instance is not canonicalizable; polls have no server-side cursor, so the stored cursor is a local high-water mark; and the account's own post list must be fetched before the reactions on each post.

**Telegram**: a bot token and a webhook are mutually exclusive, so the extension long-polls; the Bot API has no history method and no reactor-list method, so a bot sees only interactions arriving while it is running; the 24-hour update retention means a longer outage is unrecoverable and is recorded as a visible gap detected from the discontinuity in update identifiers; channel-post reactions are not enumerable by any credential, so that extension declares reaction enumeration unsupported and only direct replies and thread replies become interactions.

## Testing Decisions

A good test asserts externally observable behaviour: what a receiver fetches, what a target's delivery state becomes, what a pure function returns for a given input. It does not assert which internal function was called, how many times, or in what order.

Three seams, only one of them new.

**The extension interface (existing).** The core's entire behaviour is tested against a fake extension, in-process, with no network: connect an account, poll, normalize, compute targets, deliver, and observe the resulting state. This is where domain invariants are locked down — notably that a target row survives an edit that removes its link, and that a re-send reaches it.

**The repository interface (existing), with no tests of its own.** The core does not know which storage implementation it has, and both the real one and an in-memory fake enter here. The SQLite implementation is covered indirectly through the pipeline tests. Writing tests directly against the repository would test SQLite rather than `luigi`.

**The injected HTTP boundary (existing, named here as a seam).** The Webmention transport cannot be tested through a fake extension, because it *is* the thing under test. It is exercised against a local HTTP server: endpoint discovery precedence — an HTTP `Link` header first, then the first `<link>` or `<a>` in document order — POST encoding, the rule that any 2xx is success, unavailable subjects, and the network-safety refusals. Nothing is mocked.

**Fixtures.** Two built-in fake extensions. `reference` is a clean application with a redirect credential flow, reaction enumeration, and single-item fetch. `hostile` deliberately reproduces the prior art's known failure modes: a URL-encoding quirk split between the core and the extension, a fetch path that bypasses shared post-processing, and a declared interaction type outside the closed set. Its purpose is to fail loudly if the seam ever admits them.

**Per-module coverage.** Pipeline state transitions through the first seam. The two shipped extensions' pure functions over recorded API responses, plus their HTTP behaviour against recorded responses to confirm the cursor is respected and errors map correctly. The transport against a local server. Identity against a stub authorization server, asserting that an extra domain is accepted when the identity document declares it and rejected when it does not. Credential encryption as a round-trip plus the assertion that a rotated key still decrypts older records. The crawler against local pages carrying feeds, entries, and syndication links, including the negative-result cache and the re-check on change.

## Out of Scope

- **Publishing.** Sending a user's own content to another application, and the write permissions that requires.
- **Inbound Webmentions.** Accepting mentions from other sites, verifying them, and displaying or moderating them.
- **Additional applications.** Bluesky and GitHub are next but are not in version one. The interface must admit them without change.
- **A hosted service.** One instance, its operator's own users, no multi-tenant provisioning, billing, or per-user resource limits.
- **Application registration automation.** Where a silo requires the operator to register an OAuth application, that is done by hand and supplied through configuration.
- **Public API, mobile clients, notifications by email, analytics dashboards.** The web interface is minimal and operator-facing.
- **Conditional redirects from source pages to the original application page.** The source page always renders microformats2 at its own URL.
- **Backfill through a Telegram user session.** The loss window is accepted and surfaced, not worked around.
- **Moderation of interactions.** Nothing is edited, hidden, or blocked by `luigi`.
- **A durable external job queue.** Delivery durability comes from the repository, not from a broker.

## Further Notes

**Three Telegram behaviours are marked for verification during implementation rather than assumed.** Whether the Bot API populates the thread identifier for a comment inside a linked discussion group; whether the reactor-list method's refusal is scoped to a channel peer specifically or to channel-originated messages reached through any peer; and whether a TDLib bot account may call the history methods that the protocol documentation marks as user-only. Each is recorded at its use site in that extension.

**One risk is recorded as its own ticket rather than settled here.** Taking both direct replies and thread replies on Telegram may cause a single discussion to produce two Webmentions — a reply-type mention and an unclassified one. It is only testable against a real channel, so it belongs to a ticket with a live-environment precondition.

**The reference implementation is CC0-licensed**, so nothing in the design is constrained by reimplementation licensing.

**Two upstream sources are not vendored and are version-conditional.** The prior-art snapshot next to the repository is a frozen copy; its two significant dependencies are unpinned, so claims about the transport and the microformats handling are conditional on the revisions recorded in the research document.
