# luigi

Vocabulary for `luigi`, a service that converts interactions on other applications into outgoing Webmentions. Single context: this file covers the whole repo.

A term appears here once its meaning is settled, not while it is still under discussion.

## Webmention protocol terms

**Webmention**: A notification that one URL links to another, sent by HTTP POST with `source` and `target`; any 2xx response is success. Defined by [W3C Webmention](https://www.w3.org/TR/webmention/).
_Avoid_: pingback, mention

**source**: The URL a Webmention is sent *from*. A user's account on another application is a **silo account**.
_Avoid_: origin, sender URL, account

**source page**: The document served at a **source** URL, linked to its **target** by an exact-match link. `luigi` publishes source pages itself. An **interaction** is recorded first; its source page is created when the interaction first has a **target**, and its URL stays permanent from then on.
_Avoid_: landing page, source document

**source page refresh**: A background re-observation of a live **source page**'s **subject** on its **silo**, triggered by a request for the page and not awaited by the response. An available result updates the stored snapshot; a deleted result tombstones the page; temporary unavailability or failure leaves the snapshot in place.
_Avoid_: page reload, re-render, page refresh

**target**: The URL a Webmention is sent *to*. Always a URL on one of the **user**'s **own sites**.
_Avoid_: destination, link destination, endpoint, recipient

**link wrapper**: A silo-published URL whose destination is carried inside it, such as a Telegram Instant View link. `luigi` reads its destination from the URL itself, with no network request. The wrapper is not itself a **target**.
_Avoid_: encoded link, redirect link, unwrapped URL

**link destination**: The URL a **link wrapper** names, before own-site matching. It may be on any site; it becomes a **target** only when it is on one of the **user**'s **own sites**.
_Avoid_: target, resolved target, unwrapped target

**endpoint**: The URL a receiver advertises for accepting Webmentions. `luigi`'s own listening URL is an **inbound endpoint**.
_Avoid_: webmention server, API base URL

**interaction type**: Which of six microformats2 properties a source page uses to describe an interaction: `in-reply-to`, `like-of`, `repost-of`, `bookmark-of`, `mention-of`, `rsvp`. `mention-of` is the fallback for anything unclassified.
_Avoid_: response type, verb, reaction type

## Application terms

**silo**: A third-party application whose interactions `luigi` converts. Mastodon is a silo.
_Avoid_: platform, provider, network, service

**extension**: The unit of per-silo support, providing that silo's authentication, fetching, normalization, and write-back. Extensions live in this repo.
_Avoid_: plugin, adapter, driver, connector

**enabled extension**: An **extension** that a particular start of the service knows. Only enabled extensions take part in that run; every other extension is indistinguishable from absent.
_Avoid_: active extension, loaded extension, turned-on extension

**silo account**: One authenticated identity on one silo, such as a Mastodon account on one instance or a Telegram bot with access to one channel. A silo account is what `luigi` polls.
_Avoid_: source, connection, profile

**connected silo account**: A **silo account** whose stored credential is non-empty and which has neither a disabled mark nor a recorded credential error. This is a fact about the account alone, independent of whether its extension is enabled. Reading it never decrypts the credential or calls the silo.

**usable silo account**: A **connected silo account** whose extension is in the startup registry. Workflows may still require an extension capability or a scheduling condition of their own.

**silo account identity**: The stable comparable key of one **silo account**. When that account can appear as an author on its silo, this key equals the account's canonical **author identity**. It names the account across reconnects and is the account key an extension without channels uses for its **channel scope**.
_Avoid_: username, account id

**channel scope**: The extension id plus a stable native channel key, written `<extensionId>:<channelKey>`. It identifies the channel or account whose per-scope **account blocklist** entries are stored, independently of the current silo account connection. A Telegram broadcast channel has its own scope; its linked discussion group has none. The reserved native channel key `*` belongs to an **extension-wide blocklist entry** and has no channel scope of its own.
_Avoid_: channel, chat scope, bot account

**extension-wide blocklist entry**: An **account blocklist** entry for one author identity that applies in every **channel scope** of one extension. It is stored in the same account blocklist under the reserved native channel key `*` with the ordinary entry shape and creation time. Telegram represents it with the scope `telegram:*`; operators manage it through the existing blocklist page, API and CLI, and Telegram authors can add or remove it for themselves through a private-chat command.
_Avoid_: global blocklist, author preference

**user**: The one person a `luigi` instance serves: the person who runs it and who connects its **silo accounts**. A user may have several silo accounts across several silos.
_Avoid_: account, tenant, owner

**own sites**: The domains the user lists in `luigi`'s configuration as theirs. A **target** is accepted only when its domain is an own site.
_Avoid_: verified domains, registered domains, owned domains

**own-site post**: A post the **user** published on one of their **own sites**.
_Avoid_: original post, home post, site post

**interaction**: One thing someone did on a silo that concerns one of the user's **silo posts**, such as a reply, like, boost, or quote. The unit that becomes at most one Webmention.
_Avoid_: response, activity, reaction, event

**targetless interaction**: A recorded **interaction** that has no **target** yet. It has no source page and waits for a later link or active **syndication mapping** to produce one.
_Avoid_: orphan interaction, pending page

**gone interaction**: A **targetless interaction** whose silo subject was found deleted before any target appeared. It never receives a source page.
_Avoid_: dead interaction, deleted interaction

**tombstone**: A **source page** whose subject was deleted or whose publication the operator ended. It keeps its permanent URL, answers `410`, renders the deletion notice and re-notifies every target it ever had.
_Avoid_: deleted page, revoked page

**automatic tombstone**: A **tombstone** caused by the silo reporting that the **interaction**'s subject was deleted. The interaction keeps ordinary observation rules, so a later observation may still update it or stage target work.
_Avoid_: system tombstone, auto tombstone, soft delete

**operator tombstone**: A **tombstone** an operator applies to one live **source page**. It is terminal for its **interaction**: later observations and edits leave the stored snapshot, page and target set unchanged, while target delivery attempts and manual resends continue under the ordinary rules.
_Avoid_: manual tombstone, manual delete, hide, withdraw

**direct comment**: A comment whose immediate parent on its silo is one of the user's **silo posts**. A direct comment can become an interaction.
_Avoid_: top-level reply, direct mention

**nested reply**: A comment whose immediate parent on its silo is another comment. It never becomes an interaction and gets no source page.
_Avoid_: sub-comment, child mention

**normalization**: An extension's pure, network-free transformation of one silo-native item into the normalized values of an **interaction** or a **silo post**. The same input always yields the same output.
_Avoid_: conversion, mapping, adaptation

**author native id**: A silo's stable identifier for one author, supplied by the extension. Mastodon uses `<instance host>:<account.id>`; Telegram uses `private:<user id>`, `group:<dialog id>`, `supergroup:<dialog id>` or `channel:<dialog id>`. It survives changes to the author's handle, display name and avatar.
_Avoid_: username, handle, author identity

**author**: A person or sender identity observed as the author of a recorded **interaction**. `luigi` keeps one author record per native id, holding the latest **author profile**; each interaction keeps the profile snapshot its source page renders.
_Avoid_: interactor

**author identity**: The comparable key derived from an author's **author native id** for deduplication, **account blocklist** matching, and other identity comparisons. It stays internal and never replaces the visible author name.
_Avoid_: username, display name, author profile

**account blocklist**: The sole author-level admission rule: a public interaction is admitted unless its canonical **author identity** is listed in its **channel scope** or in an **extension-wide blocklist entry** for its extension. Telegram authors add and remove their own entries through private-chat commands, sharing this one list with the operator.
_Avoid_: ban list, denylist, mute list, filter

**Telegram blocklist command**: A newly sent private-chat instruction from a real Telegram user, `/webmention_off` or `/webmention_on`, that adds or removes that author's own Telegram **account blocklist** entries. Each is a complete fixed command token that operators can make clickable by registering it in the managed private-chat command menu; every configured language block supplies `menuDescriptions.webmentionOff` and `menuDescriptions.webmentionOn` for those two entries. Its fixed vocabulary is independent of the language used for menu descriptions, help text and replies. The old two-token `/webmention off` and `/webmention on` forms and bare `/webmention` are no longer commands. `/help` is a read-only **Telegram help command**, never a Telegram blocklist command.
_Avoid_: preference command, settings command

**Telegram help command**: A newly sent private-chat `/help` or `/start` instruction from a real Telegram user that receives the operator-configured localized help text and changes no blocklist state. It is a read-only command, never a **Telegram blocklist command**. Every configured language block supplies the `/help` menu description as `menuDescriptions.help` and the shared reply body as `helpText`. Both fixed tokens are the same in every language. `/help` is registered in the managed menu and accepts only its single token; `/start` is hidden from the menu and ignores any trailing text, such as a deep-link payload.
_Avoid_: help blocklist command, help preference

**Telegram status command**: A newly sent private-chat `/webmention_status` instruction from a real Telegram user that receives the operator-configured localized reply for that author's current **extension-wide blocklist entry**, `telegram:*`. It is read-only: it reads blocklist state and changes no entry, interaction, source page, target or delivery. A per-channel entry alone reports enabled. Every configured language block supplies its menu description as `menuDescriptions.webmentionStatus` and its replies as `replies.webmentionStatusDisabled` and `replies.webmentionStatusEnabled`. Its fixed token is `/webmention_status` in every language. It is never a **Telegram blocklist command** or a **Telegram help command**.
_Avoid_: status preference, check blocklist command

**menuDescriptions**: The required per-language object in the Telegram command-message configuration. It has exactly four verbatim strings, `webmentionOff`, `webmentionOn`, `webmentionStatus` and `help`, each containing at least one non-whitespace character and 3–256 characters long, used as the descriptions of the four managed private-chat menu commands. The old singular `menuDescription` is rejected.

**helpText**: The operator-configured, localized reply body for a **Telegram help command** (`/help` and `/start`) in one language block. It must contain at least one non-whitespace character and fit Telegram's 4096-character message limit, and is sent verbatim as plain text with no interpolation, prefix or suffix.

**configured reply**: An extension-owned reply the core consumes from the ordered fetch stream at its update position and asks the extension to write through its optional write-back method, such as the reply to a **Telegram help command**. The core carries the sender's canonical **author identity**, an extension-owned opaque reply reference and a reply-kind discriminator; it never learns the wording, command syntax or message shape and performs no blocklist operation for it.

**author profile**: The presentation data an extension supplies for an author: optional display name, handle, profile URL and avatar. An author record holds the latest observed profile; each **interaction** keeps the profile snapshot its source page renders.
_Avoid_: silo account, account identity

**author refresh**: Obtaining an author's current **author profile** from the silo by **author native id** and updating the author record and every live interaction snapshot. It changes presentation only.
_Avoid_: page refresh, profile poll

**avatar descriptor**: An extension-owned retry value in an avatar job that identifies the work still needed to obtain an image, such as a public URL or a silo-native user or file identifier. It never carries a bearer credential, bot token or token-bearing URL.
_Avoid_: avatar URL, download link

**avatar job**: A durable unit of pending avatar work for one **author**, either a download named by an **avatar descriptor** or an upload of validated image bytes. It keeps retry state and is removed when it completes or a newer observation supersedes it.
_Avoid_: upload queue entry, thumbnail task

**classification**: The outcome of deciding whether a fetched silo item is a propagatable **interaction**, one of the user's **silo posts**, or neither; also the step that makes that decision. An outcome of neither produces no record.
_Avoid_: filtering, screening, type inference

**silo item id**: An extension's stable identifier for one item on its silo, unchanged across polls, restarts, and edits. It is never a URL or the internal id.
_Avoid_: post id, native id, external id

**cursor**: An extension's native marker for how far it has read, such as a Mastodon `min_id` or a Telegram `update_id`. Opaque to the core, which persists it verbatim and hands it back unread.
_Avoid_: offset, checkpoint, watermark

**silo post**: One of the **user**'s posts on a silo, fetched because **interactions** on it can become Webmentions. It is distinct from an item classified as neither.
_Avoid_: original post, source post, any wording calling a silo post "own"

**silo permalink**: The public address on the silo of the post carrying one **interaction**: the reply post for a reply, the interacted post for a like or boost. The same address identifies a **silo post** when the interaction concerns that post.
_Avoid_: original post, original URL, source URL, silo URL

**boost**: Mastodon's and Bluesky's term for reshaping someone else's post into one's own timeline. It maps to the `repost-of` interaction type.
_Avoid_: retweet, share, reblog

**silo copy**: One of the **user**'s **silo posts** that a **syndication mapping** claims is a copy of one **own-site post**.
_Avoid_: copy post, mirrored post

**syndication mapping**: A persisted pair of a **silo copy** and the **own-site post** it syndicates. A mapping is active while a manual import or a discovery reading claims it.
_Avoid_: link map, alias, original link

**manual claim**: A **syndication mapping** claim asserted by a **manual import**. It survives the retraction of a discovered claim for the same mapping.
_Avoid_: manual entry, override

**manual import**: An operator-supplied batch of **silo copy** and **own-site post** URL pairs that gives each pair a **manual claim**. Re-importing a pair is idempotent, and a manual import leaves any discovered claim in place.
_Avoid_: manual sync, bulk mapping upload

## Admin terms

**extension admin page**: An admin page contributed by one **enabled extension**, reached through its own tab in the admin navigation. The contributing extension owns the page's content, browser behaviour and API; the service owns navigation, layout, authentication and the API contract gate. The page exists while its extension is enabled.
_Avoid_: extension tab, plugin page, custom tab

**extension CLI command**: A CLI command contributed by one **enabled extension** under the extension's id as its top-level command. It runs as a client of the running service's admin JSON API. It exists while its extension is enabled.
_Avoid_: plugin command, extension subcommand

**scheduled task**: One of the service's five recurring background passes: account polling, Webmention delivery, own-site discovery, author refresh, or avatar work.
_Avoid_: cron job, timer, worker

**force full run**: An operator-requested pass of a **scheduled task** that sets aside normal time gates, backoff, remembered negative results and `unavailable` marks. Eligibility rules, terminal delivery states and silo rate limits still apply.
_Avoid_: force sync, hard refresh

**Telegram exporter account**: A Telegram user account used by the separate Telegram history exporter to read a channel and its linked discussion group. It is distinct from the luigi **user** and every **silo account**.
_Avoid_: Telegram account, bot account, user account

**Telegram history exporter**: The operator-run tool outside luigi that reads a channel and its linked discussion group through a Telegram exporter account and produces one Telegram history bundle.
_Avoid_: importer, sync client, bot

**Telegram history bundle**: A versioned `telegram-history-bundle/v2` ZIP metadata snapshot of one Telegram channel, its linked discussion group, and the relevant comment threads, produced by the **Telegram history exporter** for **Telegram history import**. It carries Telegram message facts, the declared range and completeness, and content-addressed avatar files.
_Avoid_: export, backup, dump

**Telegram typed peer id**: A Telegram history bundle reference to one raw MTProto peer: `user:<raw user id>`, `chat:<raw basic group id>`, `channel:megagroup:<raw channel id>` or `channel:broadcast:<raw channel id>`.
_Avoid_: author native id, author identity

**Telegram history import**: An operator-initiated offline import of a Telegram history bundle that creates missing direct comments and updates existing interactions under the same classification and recording rules as live polling. A preview is held in process memory for ten minutes and is confirmed once by a one-shot commit bound to an existing connected Telegram **silo account**. Import preserves observed body, link, profile and available-avatar changes, applies **account blocklist** admission only to new observations, keeps **operator tombstones** terminal, treats absence from a bundle as no information, and never advances the polling cursor or changes loss windows.
_Avoid_: backfill, history sync, Telegram history fetch

## Deployment terms

**deployment secret**: A value the operator supplies so the deployment can run: the management token, the credential-encryption key, an object-storage access key, or a silo's OAuth application client secret. It belongs to the deployment and exists before any **silo account** is connected.
_Avoid_: API key, config credential

**silo credential**: The bearer credential a silo issues for one connected **silo account**, such as a Mastodon access token or a Telegram bot token. It belongs to that account and is stored encrypted at rest.
_Avoid_: token, access key

## Terms pinned against prior-art overload

Each of these was overloaded in the prior art this project draws on. The middle column is the only permitted meaning.

| Term | Pinned meaning | Not |
| --- | --- | --- |
| source | The Webmention `source` URL | A silo account |
| endpoint | A receiver's Webmention endpoint | `luigi`'s inbound endpoint; a silo API base URL |
| domains | A user's configured own-site domains | Display URLs, or any origin list |
| response | Unused — say **interaction** | A persisted record, or a reaction object |
| original (post) | Unused — say **silo post**, **own-site post**, or **target** when a Webmention is sent to it | The prior art's word for both at once |
