# luigi

Vocabulary for `luigi`, a service that converts interactions on other applications into outgoing Webmentions. Single context: this file covers the whole repo.

A term appears here once its meaning is settled, not while it is still under discussion.

## Webmention protocol terms

**Webmention**: A notification that one URL links to another. The sender POSTs `source` and `target` to the receiver's endpoint as `application/x-www-form-urlencoded`; any 2xx response is success. Defined by [W3C Webmention](https://www.w3.org/TR/webmention/).
_Avoid_: pingback, mention

**source**: The URL a Webmention is sent *from*. A user's account on another application is a **silo account**.
_Avoid_: origin, sender URL, account

**source page**: The document served at a **source** URL. A receiver GETs it to verify the mention, so it must contain a link that exactly matches the **target**. `luigi` publishes these itself.
_Avoid_: landing page, source document

**target**: The URL a Webmention is sent *to*. Always a URL on a site the **user** has registered as their own.
_Avoid_: destination, endpoint, recipient

**endpoint**: The URL a receiver advertises for accepting Webmentions. Discovered from the target document in this precedence order: an HTTP `Link` header with `rel=webmention`, then the first `<link>` or `<a>` with that relation in document order. `luigi`'s own listening URL is an **inbound endpoint**.
_Avoid_: webmention server, API base URL

**interaction type**: Which of six microformats2 properties a source page uses to describe an interaction: `in-reply-to`, `like-of`, `repost-of`, `bookmark-of`, `mention-of`, `rsvp`. `mention-of` is the fallback for anything unclassified. The table belongs to the core; extensions map into it.
_Avoid_: response type, verb, reaction type

## Application terms

**silo**: A third-party application whose interactions `luigi` converts. Mastodon is a silo.
_Avoid_: platform, provider, network, service

**extension**: The unit of per-silo support. One extension per silo, providing that silo's authentication, fetching, normalization, and write-back. Extensions live in this repo, registered in a table; the interface is designed so they can be split into separate packages later.
_Avoid_: plugin, adapter, driver, connector

**silo account**: One authenticated identity on one silo — a Mastodon account on one instance, a Telegram bot with access to one channel. A silo account is what `luigi` polls.
_Avoid_: source, connection, profile

**channel scope**: The identity under which one channel's **account blocklist** is stored: the extension id plus a stable native channel key supplied by the extension. The canonical spelling is `<extensionId>:<channelKey>`, split at the first colon; the native key may contain further colons. Telegram's key is `channel:<channelChatId>`, so a channel's scope is `telegram:channel:-1001111`. An extension without a channel structure falls back to the authenticated silo account's stable `identity.accountId` as the native key: a Mastodon account on the default extension is `mastodon:mastodon:instance.example:123`, and an extension alias such as `mastodon-work` is a distinct scope. The scope is independent of the current bot connection, so reconnecting or replacing an account preserves its list.
_Avoid_: channel, chat scope, bot account

**user**: The one person a `luigi` instance serves: the person who runs it and who connects its **silo accounts**. A user may have several silo accounts across several silos.
_Avoid_: account, tenant, owner

**own sites**: The domains the user lists in `luigi`'s configuration as theirs. A **target** is accepted only when its domain is an own site.
_Avoid_: verified domains, registered domains, owned domains

**interaction**: One thing someone did on a silo that concerns one of the user's own posts — a reply, a like, a boost, a quote. The unit that becomes at most one Webmention.
_Avoid_: response, activity, reaction, event

**direct comment**: A comment whose immediate parent on its silo is one of the user's **own posts**. A direct comment can become an interaction.
_Avoid_: top-level reply, direct mention

**nested reply**: A comment whose immediate parent on its silo is another comment. It never becomes an interaction and gets no source page.
_Avoid_: sub-comment, child mention

**normalization**: An extension's pure, network-free transformation of one silo-native item into an **interaction**. Pure means the same input always yields the same output, which is what makes it testable in isolation.
_Avoid_: conversion, mapping, adaptation

**author native id**: A silo's stable identifier for one author, supplied by the extension: a Mastodon account's `<instance host>:<account.id>` or a Telegram user's numeric id. It survives changes to the author's handle, display name and avatar.
_Avoid_: username, handle, author identity

**author**: A person or sender identity observed as the author of a recorded **interaction**. `luigi` keeps one author record for each author it has observed, holding the latest **author profile** and refresh bookkeeping; source pages render per-interaction profile snapshots.
_Avoid_: interactor

**author identity**: The comparable key `luigi` uses for the author of one **interaction** in author records, deduplication, **account blocklist** matching and other identity comparisons. It is derived from the author's **author native id**, so a handle change leaves it unchanged. It stays internal; it is never the preferred visible author name.
_Avoid_: username, display name, author profile

**account blocklist**: The set of canonical **author identity** values denied in one **channel scope**. It is the only author-level admission rule: every public interaction is allowed unless its author is listed in the interaction's channel scope. **own post** classification, non-public refusal and Telegram direct-comment eligibility remain separate gates ahead of it. The connected account's own **author identity** is an ordinary entry managed through the same add and remove forms. The list is empty by default and no entries are seeded on upgrade. Matching is exact and case-sensitive against the extension's canonical author identity; entries are literal data, never patterns. Entries are managed through the core service, the admin web UI, the admin API and the CLI, stored in SQLite with creation timestamps, and take effect for newly observed interactions without a restart. Existing interactions, source pages, targets and deliveries are untouched, and earlier refusals are not backfilled.
_Avoid_: ban list, denylist, mute list, filter

**author profile**: The presentation data an extension supplies for an author: optional display name, handle, profile URL and avatar. An author record holds the latest observed profile; each **interaction** keeps the profile snapshot its source page renders. Missing values fall back in the source page from display name to handle to **author identity**.
_Avoid_: silo account, account identity

**author refresh**: Obtaining an author's current **author profile** from the silo by **author native id**, writing it to the author record and to every live interaction's profile snapshot. It changes presentation only: it never stages Webmention redelivery and never revives a tombstone.
_Avoid_: page refresh, profile poll

**avatar descriptor**: A small extension-owned retry value stored in an avatar job. It identifies the work still needed to obtain an image, such as a public URL or a silo-native user or file identifier, and never carries a bearer credential, bot token or token-bearing URL.
_Avoid_: avatar URL, download link

**avatar job**: A durable unit of pending avatar work for one **author**, either waiting for bytes named by an **avatar descriptor** (download) or holding validated image bytes to upload (upload). It carries attempts, the last error and the next attempt time, survives restarts, and is deleted when it completes or a newer observation supersedes it.
_Avoid_: upload queue entry, thumbnail task

**classification**: The step that decides whether a fetched silo item is a propagatable **interaction**, one of the user's **own posts**, or neither. The outcome that is neither produces no record.
_Avoid_: filtering, screening, type inference

**silo item id**: An extension's stable identifier for one item on its silo. Stable means the same item yields the same value across polls, restarts, and edits. Never a URL, and never the internal id.
_Avoid_: post id, native id, external id

**cursor**: An extension's native marker for how far it has read — a Mastodon `min_id`, a Telegram `update_id`. Opaque to the core, which persists it verbatim and hands it back unread.
_Avoid_: offset, checkpoint, watermark

**own post**: One of the **user**'s own posts on a silo, fetched not because it becomes a Webmention but because **interactions** on it do. Distinct from an item classified as neither, which is discarded.
_Avoid_: original, source post

**silo permalink**: The public address of the silo-native post carrying one **interaction**. The same address can identify an **own post** when other interactions happen on that post.
_Avoid_: original post, original URL, source URL

**boost**: Mastodon's and Bluesky's term for reshaping someone else's post into one's own timeline. Maps to the `repost-of` interaction type.
_Avoid_: retweet, share, reblog

**syndication mapping**: A persisted pair of a copied post URL on a silo and the URL of the user's own-site post it syndicates. Target computation consults active mappings so an interaction on the copy reaches the own-site post. A mapping is active while a manual import or a discovery reading claims it.
_Avoid_: link map, alias, original link

## Admin terms

**scheduled task**: One of the service's five recurring background passes: account polling, Webmention delivery, own-site discovery, author refresh, or avatar work. The admin Tasks tab shows each task's next check, next due time and last pass.
_Avoid_: cron job, timer, worker

**force full run**: An operator-requested pass of a **scheduled task** that sets aside its normal time gates, backoff, remembered negative results and `unavailable` marks so that all work the task's ordinary eligibility rules allow is handled immediately. It is opt-in, and eligibility, terminal delivery states and silo rate limits still apply.
_Avoid_: force sync, hard refresh

## Terms pinned against prior-art overload

Each of these was overloaded in the prior art this project draws on. The middle column is the only permitted meaning.

| Term | Pinned meaning | Not |
| --- | --- | --- |
| source | The Webmention `source` URL | A silo account |
| endpoint | A receiver's Webmention endpoint | `luigi`'s inbound endpoint; a silo API base URL |
| domains | A user's configured own-site domains | Display URLs, or any origin list |
| response | Unused — say **interaction** | A persisted record, or a reaction object |
| original (post) | Unused — say **own post**, or **target** when a Webmention is sent to it | The prior art's word for both at once |
