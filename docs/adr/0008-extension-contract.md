# ADR-0008: The extension contract is pure functions over declared capabilities

## Status

Accepted.

Amended by ADR-0013: a refused interaction still gets no stored record, and a
process-local explanation window may show it in the admin UI.

Amended by ADR-0018: extension traffic may be tunnelled through an
operator-configured outbound HTTP proxy, where the proxy resolves the target
address.

Amended by ADR-0019: normalized interactions may carry an optional author
profile, and an extension may implement an optional deferred-avatar
operation.

Amended by the per-channel account blocklist feature: normalized interactions
may carry an optional native channel key, and the core owns blocklist policy.

Amended by ADR-0021: normalized interactions may carry a stable author native
id, and an extension may implement an optional author-profile lookup.

Amended by ADR-0023: the account blocklist is the sole author-level refusal and
the own-action check is removed. Non-public refusal remains a separate gate
ahead of the blocklist.

Amended by ADR-0027: an extension may report ordered Telegram blocklist
control events and send their configured confirmations. The core still owns
the blocklist and computes every transition and outcome; the extension gains
no capability to read or change blocklist state.

Amended by ADR-0027 for clickable private-chat commands and `/help`: the fetch
stream may carry a generic extension-owned configured reply beside ordinary
items and account-control events, and an extension may implement the optional
`writeConfiguredReply` operation. The core supplies the originating request and
never learns the wording, command syntax or message shape.

Amended by ADR-0031: the fetch stream may carry a read-only account-status
request. The core reads the exact extension-wide blocklist entry for the
requesting author and asks the extension's optional `writeAccountStatusReply`
to write the reply for the computed `enabled` or `disabled` status; the
extension still never reads or writes blocklist state and never learns more
than that computed status.

Amended by ADR-0032: a live source page is served from its stored snapshot,
and `fetchItem` runs later as a background source page refresh. An
`unavailable` result leaves the snapshot in place and is retried by a later
refresh instead of rendering an error page.

Amended for long-poll extensions: an extension may declare
`pollingMode: 'long-poll'`. The core then re-arms every successful poll at the
floor of the declared bounds, including a quiet poll, while failures and rate
limits still use the ordinary backoff.

Amended by ADR-0040: when the connected silo account can appear as an author,
its account identity equals that account's canonical author identity.

Amended by ADR-0047: the Telegram extension recognizes the hidden `/start`
command and reports it through the existing configured-reply stream entry with
`replyKind` `help`; the contract shape is unchanged.

## Context

ADR-0002 fixed the split — the extension normalizes, the core interprets and delivers. This records the contract's actual shape, which was settled by five follow-on decisions about where individual judgements live.

The recurring tension is the same one ADR-0002 names: a silo's vocabulary is its own, and every place the core learns that vocabulary is a leak. The contract had to place each judgement on the side that can answer it without knowing which silo it is.

## Decision

### Normalization is a pair of pure synchronous functions

`classify(item, identity)` returns one of the six interaction types, `own-post`, or null. `normalize(item, identity)` returns the content, publication time, author identity, links, and a public flag. Neither may perform I/O.

The cost is that everything a judgement needs must already be on the item. Thread expansion, quoted-post resolution, and reaction enumeration therefore belong to `fetchItems`, which makes the fetch heavier and the judgements testable without a network. The core also distinguishes `own-post` from null explicitly, because the two mean different things — one is a post fetched so interactions on it can be found, the other is fetched and discarded.

### The extension answers "is this public"; the core decides what public implies

`normalize` returns a boolean. The core does not know what `unlisted`, `private`, or a GitHub repository's visibility is called. Keeping the reading silo-side and the policy core-side means a new silo's visibility dialect is never a core change, and the "non-public produces no Webmention" rule is enforced in exactly one place.

### Silent drop of non-propagatable items

An item classified as null gets no record and no debug-level audit trail beyond a log line. Persisting every unclassifiable item would grow the store without bound, and nothing downstream reads them. The one question a user asks — why did this interaction not send — is answerable from the log.

### Single-item fetch reports a three-way availability

`fetchItem` returns `ok`, `deleted`, or `unavailable`. Deletion triggers a 410 and a re-send to every previously sent target; unavailability renders an error page and retries. Collapsing these into a nullable result would mean either a spurious re-send during a silo outage or a missing required re-send after a real deletion.

### The cursor is opaque to the core

The extension returns a `nextCursor` string the core persists verbatim and hands back on the next poll. It carries the silo's native cursor. Refetching recent items each poll instead would multiply quota consumption on every silo with a reaction-enumeration call, and a timestamp cursor would drop interactions that share a second. The same native cursor is what makes the Telegram loss window detectable.

### A redirect flow may exchange its authorization code

Some silos issue a one-time authorization code on a redirect that is useless as a credential until it is exchanged at the silo's token URL. The extension declares the optional `exchangeAuthorizationCode(ctx, authorization)` method; the core hands it the callback's code, state, and redirect URI and stores the credential it returns. The extension then authenticates its identity and fetch calls with that stored credential, so it still holds no state between calls. An extension that omits the method keeps the original behavior: the callback's code is the credential. Core never learns the silo's token URL or client parameters.

### Poll cadence is a core policy between extension-declared bounds

The extension declares `minMs` and `maxMs`. The core owns the policy inside them: faster for a newly added account, slower after a long silence, backed off when the silo reports a rate limit. The prior art's cadence rules are silo-independent, so putting the whole policy in the extension would make each one rewrite it; putting no bounds in the extension would make the core unable to back off a silo whose limits differ by three orders of magnitude.

An extension may also declare `pollingMode: 'long-poll'` when its fetch holds a request open for new work. A successful poll, quiet or not, then re-arms at `minMs` so the next request stays close to continuously open. The floor limits a server that returns immediately to one request per short interval. Failures, permanent refusals and rate-limit hints keep the interval cadence and retry backoff above.

### Services are injected, never constructed

The extension receives `fetch`, an abort signal, a logger, and an optional `avatarsEnabled` flag that is true only when the core has avatar storage configured. The instrumented `fetch` is where rate limiting, timeouts, and the safe-transport rules live — including the Webmention specification's requirement that a sender not be usable to reach internal addresses. An extension that held its own HTTP client would have a way around all of it.

### Author profiles and deferred avatars are optional

`normalize` may include an optional `authorProfile` on the normalized
interaction: trimmed display name, handle, an absolute HTTP(S) profile URL, and
an optional avatar. The avatar is either candidate image bytes already
downloaded during `fetchItems` or `fetchItem` through the injected `fetch`, or a
small extension-owned retry descriptor. Normalization stays pure and
synchronous; network work to obtain profile text or image bytes belongs to the
fetch methods, which carry the result on the item. Avatar network work happens
only while `ctx.avatarsEnabled` is true; when the flag is absent or false the
extension skips candidate downloads and photo, chat or file lookups while still
supplying the text profile. Every profile value is untrusted silo text that the
core escapes when rendering, and an absent or empty value falls back to the
next source-page rule.

An extension may implement the optional
`fetchAvatar(ctx, identity, authorIdentity, descriptor, credential)` method.
The core calls it later with a stored descriptor and the account's current
decrypted credential; the extension fetches through the injected client and
returns candidate bytes or a permanent `unavailable` result. A thrown error is
transient and retried with backoff. A descriptor is extension-owned and small:
it may name a public URL or a silo-native user or file identifier, and must
never contain a bearer credential, bot token or token-bearing URL. The core,
never the extension, validates the media magic bytes and the 1 MiB ceiling (an
image of at most 1 MiB is accepted), hashes
the bytes, uploads them, forms the public avatar URL and stores snapshots and
durable jobs. An extension that supplies no profile, no avatar, or no
deferred-avatar operation remains valid; the source page renders the author
identity fallback.

### Normalized interactions may carry an optional native channel key

`normalize` may include an optional `channelKey`: an extension-owned, opaque,
stable, non-empty native key for the channel the interaction belongs to. An
extension whose silo has a channel structure supplies it and keeps it the same
across polls, restarts and edits. An extension without channels omits it, and
the core falls back to the authenticated silo account's stable
`identity.accountId`. A supplied key is used verbatim; only an omitted key gets
the account fallback, and a supplied blank key is rejected. The extension still
supplies the canonical author identity and its public flag.

The core owns blocklist policy. Extensions do not inspect blocklists, do not
filter their own items, and receive no blocklist capability. The core refuses a
blocked author's newly observed interaction after the existing non-public and
own-action checks and before any record, source page or target exists; an
already-recorded interaction stays untouched by a later block.

### Author profile lookup is an optional operation

An extension may implement `fetchAuthorProfile(ctx, identity, authorNativeId, credential)`. The core hands it the stable author native id an earlier normalized interaction supplied and the account's current decrypted credential, and the extension returns either `{ kind: 'ok', profile }` carrying the existing `AuthorProfile` shape or `{ kind: 'unavailable' }` for a permanently missing or disabled author. A thrown error is a retryable failure, not a permanent answer. The lookup uses only the injected client, so the guarded transport, proxy, timeout and error classification apply unchanged, and `ctx.avatarsEnabled` gates every avatar network request exactly as it does for the fetch methods. The handle is never the lookup key. Extensions without the operation remain valid: their authors are recorded and listed but not refreshable.

### Configured replies are extension-owned and optional

An extension may report an ordered configured-reply fetch-stream entry, carrying the authenticated sender's canonical author identity, an extension-owned opaque reply reference and an extension-owned `replyKind` discriminator the core may log. The core consumes the entry at its stream position, never counts it as a fetched item and never performs a blocklist operation for it. The core hands the unchanged request to the extension's optional `writeConfiguredReply(ctx, identity, request, credential)`; the extension selects any configured text, performs its own API call and owns redaction of its diagnostics. An extension without the method is warned and the entry is consumed; a thrown write-back is caught and logged with metadata only so later stream elements and the poll continue. Extensions that never emit configured replies remain valid.

### Account status is a read-only core-computed reply

An extension may report an ordered account-status entry carrying the authenticated sender's canonical author identity and an extension-owned opaque reply reference. The core consumes it at its stream position, never counts it as a fetched item and never writes blocklist state for it. The core reads only the exact extension-wide `*` entry for that author and the polled account's extension, computes `enabled` or `disabled`, and hands the unchanged request and computed status to the extension's optional `writeAccountStatusReply(ctx, identity, request, status, credential)`. The extension owns configured text selection, the silo API call and redaction of its diagnostics. A read failure propagates before cursor save so the batch retries with no reply written; a missing or thrown write-back is warned or caught with metadata only so later elements continue. The extension receives no general blocklist-reading capability.

## Consequences

An extension is a data object plus async methods (some optional) and three pure functions. It holds no state between calls; everything persistent is the core's. That makes an extension reloadable and testable in isolation, and it means the core can never be surprised by silo-specific state it did not know about.

## Open at implementation

Three Telegram behaviours could not be settled from documentation and are marked in that extension's implementation rather than assumed: whether the Bot API populates `message_thread_id` for a comment in a linked discussion group; whether the `403 BROADCAST_FORBIDDEN` on the reactor-list method is scoped to channel peers or to channel-originated messages through any peer; and whether a TDLib bot account may call the history methods that MTProto marks user-only.
