# Spec: `luigi` single-user — interactions on other applications become Webmentions

Status: done

> Historical record. Later ADRs supersede parts of this build record: ADR-0022 (tabbed admin and browser-side writes), ADR-0023 (account blocklist as the sole author-level refusal) and ADR-0024 (Telegram direct comments propagate regardless of text). Use README, GLOSSARY and accepted ADRs for current behaviour.

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0002](../../docs/adr/0002-extension-interface.md), [ADR-0003](../../docs/adr/0003-listen-only-and-hosted-source-pages.md), [ADR-0004](../../docs/adr/0004-async-repository-sqlite.md), [ADR-0007](../../docs/adr/0007-single-process.md), [ADR-0008](../../docs/adr/0008-extension-contract.md), and [ADR-0009 through ADR-0012](../../docs/adr/). This spec supersedes the multi-user direction of [luigi-v1/spec.md](../luigi-v1/spec.md).

## Problem Statement

Someone publishes on their own site and then syndicates a copy to an application like Mastodon or Telegram. People reply, like, and boost that copy, and from the site owner's point of view all of that conversation happens somewhere they can neither see nor keep. Their own site has no record of it, and their readers have no record of it.

The existing answer is a hosted third-party service that a site owner subscribes to instead of running, and that only handles the applications it supports.

The earlier direction for `luigi` answered with a multi-user service: a user table, an owner on every persisted record, IndieAuth authorization and token endpoints, sessions, `rel="me"` domain verification, and a versioned credential keyring with a background rotation job. The person self-hosting `luigi` is one person, and that machinery serves users who do not exist. The owner wants the same conversion job in a smaller shape: one instance for one person, a hand-edited configuration file, no login, a terminal for credentials, and a local browser page for looking at what happened.

## Solution

A self-hosted, single-instance, single-user service written in TypeScript. It polls the silo accounts the user connects, converts the interactions it finds into Webmentions, and delivers them to the user's own site, where any Webmention-capable setup already knows how to display them.

Support for each silo stays in an extension behind the declared interface of ADR-0002 and ADR-0008, unchanged: `luigi` is the core plus extensions, and a new silo is a new extension.

The person who runs the instance is the only user. There is no user record, no login, no session, and no owner on any record. Own sites are a list in configuration. Non-secret settings live in one hand-written JSON file; the single encryption key comes from one environment variable. One process listens on a configured network address: the deployment provides the reverse proxy and network controls that make only the source-page routes public. A CLI, acting as a client of the running service, starts it, connects and disconnects accounts, and prints a management link. A minimal web UI served on the same listener shows accounts, interactions, deliveries and loss windows, and offers a manual resend. Admin routes are guarded by a management token in the configuration. Silo credentials are encrypted at rest with AES-256-GCM under the single key. One user may still connect several silo accounts.

## User Stories

### Setting up and configuring

1. As a site owner, I want to run one `luigi` instance for myself with no account and no sign-in, so that I can start using it without a registration step.
2. As a self-hoster, I want one hand-written JSON configuration file holding my own sites, the public URL, the data directory, the listen address and the management token, so that all settings are in one place I can edit in a text editor.
3. As a self-hoster, I want the encryption key to come from one environment variable, so that the secret can stay out of the configuration file and any copy of the data directory.
4. As a self-hoster, I want a `--config` flag with a documented default path, so that I can choose where the configuration file lives.
5. As a self-hoster, I want invalid JSON, a missing required setting, or an empty `ownSites` to fail startup with a message naming the setting, so that misconfiguration is caught before anything runs.
6. As a self-hoster, I want the configuration read once at startup, so that the own-site list and listen address cannot change underneath a running poll; a change takes a restart.
7. As a self-hoster, I want startup to accept any host name or IP literal in `listen` while validating the `host:port` syntax, so that the deployment's proxy, firewall, or container network can decide which address the listener binds.
8. As a self-hoster, I want to list my own-site domains directly in configuration, so that I never sign in to prove a domain and never fetch a `rel="me"` document.
9. As a self-hoster, I want a subdomain of a configured domain to stay outside my own sites, so that a third party hosting that subdomain never becomes a target.
10. As a self-hoster, I want a startup failure that names `LUIGI_ENCRYPTION_KEY` when it is missing or malformed, so that I fix the key before the first credential is written.
11. As a self-hoster, I want schema migrations to run automatically on startup, so that upgrading needs no manual migration step.
12. As a self-hoster, I want the service to hold an exclusive lock on its data directory, so that a second service process fails fast with a message saying the directory is in use.
13. As a self-hoster, I want a crash to release the lock, so that the next start works without a stale lock to clear by hand.

### Connecting and disconnecting accounts

14. As a site owner, I want to connect a silo account with a CLI command, so that credential entry happens in my terminal.
15. As a site owner, I want the CLI to ask for exactly the credential flow my extension declares, so that I am not shown a generic token prompt for an account that needs a redirect grant.
16. As a site owner, I want a redirect flow to print the authorization URL and complete on the admin callback of the running service, so that I approve access in a browser.
17. As a site owner, I want a paste-a-token or paste-a-bot-token flow to show the extension's label, hint and registration URL before prompting, so that I know where the token comes from.
18. As a site owner, I want to connect a Mastodon account through a redirect grant with read-only scopes, so that a bug in `luigi` cannot post, boost or delete as me.
19. As a site owner, I want to connect a Telegram bot to my channel, so that `luigi` reads the comments on my channel's posts.
20. As a site owner, I want to be told which permissions the bot needs and which group it must administer, so that the extension works on the first try.
21. As a site owner, I want to connect several silo accounts, including two accounts on different Mastodon instances, so that one instance covers everywhere I publish.
22. As a site owner, I want re-running the connect command for an account that already exists to replace its credential and reset its schedule, so that reconnecting after a key change or a revoked grant is one command.
23. As a site owner, I want a newly connected account to poll immediately, so that I can confirm the connection works before walking away.
24. As a site owner, I want to disconnect an account from the CLI and have its stored credential deleted, so that revoking access is a single action.
25. As a site owner, I want connecting and disconnecting to be CLI-only, so that credential material never passes through a browser form.

### Keeping the credential safe

26. As a self-hoster, I want each silo credential encrypted at rest with AES-256-GCM under my single key, so that a copied database file is not a usable credential.
27. As a self-hoster, I want ciphertext with no key version and no keyring, so that there is nothing to rotate or migrate.
28. As a self-hoster, I want a credential that fails to decrypt to be an account-level error shown on that account, with its polling stopped and the other accounts untouched, so that one bad credential does not take the instance down.
29. As a self-hoster, I want re-running the connect command to store fresh ciphertext under the current key, so that changing the key recovers without editing the database.
30. As a self-hoster, I want the documentation to say that changing the key means entering credentials again, so that the consequence is clear before I change it.

### Administering from the terminal

31. As a site owner, I want a command that starts the service, so that one command brings up the HTTP listener, polling and delivery.
32. As a site owner, I want the CLI to be a client of the running service over its local admin API, so that there is only one database writer.
33. As a site owner, I want the CLI to read the management token from the same configuration file, so that I never type it on every command.
34. As a site owner, I want the CLI to tell me clearly when the service is not running, so that a failed command is not mysterious.
35. As a site owner, I want a command that prints the management link with the token in its URL, so that opening the web UI is one copy and one paste.
36. As a site owner, I want the CLI to keep working while polling runs, so that reconnecting an account or printing the link does not interrupt the service.

### The local web UI

37. As a site owner, I want a minimal web UI served by the running process on its configured listener, so that I can inspect state in a browser.
38. As a site owner, I want the first visit to the management root with `?token=…` and a valid token to set an `HttpOnly`, `SameSite=Strict` cookie and redirect to the same address without the token, so that the token leaves the address bar.
39. As a site owner, I want every later browser request to authenticate with that cookie, and every admin request without a valid token or cookie to get 401, so that admin routes are closed by default.
40. As a site owner, I want pages after the first visit never to embed the token in links or form actions, so that it does not spread through browser history and page markup.
41. As a site owner, I want a read-only list of connected accounts showing extension, identity, last successful poll, last delivery and current interval, so that I can tell whether each account is working.
42. As a site owner, I want an account that is disabled or needs its credential entered again to be shown with that reason, so that I know to run the connect command again.
43. As a site owner, I want a read-only list of the own sites `luigi` is using, so that I notice one that is missing or should not be there.
44. As a site owner, I want to see, per interaction, which targets it was sent to and what happened at each, so that I can tell a working setup from a broken one.
45. As a site owner, I want to distinguish "no Webmention endpoint was found", "the destination rejected it" and "the destination was temporarily unreachable", so that I know whether to fix my site or wait.
46. As a site owner, I want to see why a particular interaction produced nothing, so that I am not left wondering whether `luigi` saw it.
47. As a site owner, I want a Telegram loss window shown as a visible gap, so that missing comments do not read as "nobody commented".
48. As a site owner, I want to re-send a failed delivery from the delivery view without waiting for the interaction to change, so that I can recover from a mistake on my own site.
49. As a site owner, I want manual resend to be the only write the web UI offers, so that browsing cannot change accounts, credentials, configuration or own sites.
50. As a site owner, I want to see how many syndication mappings exist and when discovery last ran, so that I can tell whether the automatic path is working.
51. As a site owner, I want the web UI served by the same process that polls, so that what I see is the state the running service holds.

### Mapping posts to syndicated copies

52. As a site owner, I want `luigi` to discover the relationship between my own posts and their copies on other applications by reading the syndication links on my own site, so that a like on a copy becomes a Webmention to the post it belongs to.
53. As a site owner, I want that discovery to run without me doing anything, so that publishing a new post and syndicating it is enough.
54. As a site owner, I want to import a batch of mappings by hand as well, so that I can cover posts whose relationship automatic discovery cannot work out.
55. As a site owner, I want `luigi` to remember that it looked at one of my posts and found no syndication link, so that it does not repeatedly re-fetch a page that has nothing to tell it.
56. As a site owner, I want `luigi` to re-check a post when its syndication links change, so that editing a post to point at a new copy is picked up.

### Receiving Webmentions on my site

57. As a site owner, I want a reply on Mastodon to become a Webmention on the post it replies to, so that my site shows the reply alongside the post.
58. As a site owner, I want a like on Mastodon to become a Webmention, so that my site can show who liked it.
59. As a site owner, I want a boost to become a Webmention, so that my site can show the reshare.
60. As a site owner, I want a comment on my Telegram channel's post to become a Webmention, so that my site shows the discussion that happened on Telegram.
61. As a site owner, I want every interaction type to arrive as the right kind of Webmention, so that my site renders a like as a like rather than as an unclassified mention.
62. As a site owner, I want an interaction that produces no Webmention to produce no record either, so that the store does not fill with things I will never look at.
63. As a site owner, I want the Webmention's source URL to stay the same for the lifetime of the interaction, so that editing it or re-sending it does not create a second, duplicate mention on my site.
64. As a site owner, I want editing my post to trigger a re-send to everything that interaction was previously sent to, including where the link is gone, so that receivers see the update.
65. As a site owner, I want deleting an interaction's subject to make its source page report gone and to notify everything previously notified, so that my site does not keep displaying a mention whose subject no longer exists.
66. As a site owner, I want a link to a URL outside my configured own sites to produce no target, so that `luigi` never sends a Webmention to a stranger.

### Reliability over time

67. As a site owner, I want pending deliveries to survive a restart, so that restarting the service does not silently drop notifications.
68. As a site owner, I want polling to resume correctly after a restart without re-sending everything, so that a restart is invisible to the sites I notify.
69. As a site owner, I want each poll to continue from where the last one stopped, so that a gap in uptime does not mean a permanent gap in interactions.
70. As a site owner, I want the service to back off when an application reports that I am being rate limited, so that `luigi` does not get my account throttled or banned.
71. As a site owner, I want each application's poll interval to stay within bounds that suit that application, so that a slow application does not get hammered and a fast one does not get neglected.
72. As a site owner, I want polling to slow down when an account has been quiet for a long time, so that an idle installation does not keep spending quota.
73. As a site owner, I want polls for one account never to overlap, so that one slow poll cannot race the next.
74. As a site owner, I want poll intervals jittered, so that several accounts do not poll in lockstep.

### Writing an extension

75. As an extension author, I want to add support for a new application by implementing one interface, so that I do not need to understand or modify the delivery pipeline.
76. As an extension author, I want to write my normalization as pure functions over recorded API responses, so that I can test my application's rules without a network or a live account.
77. As an extension author, I want the HTTP client handed to me rather than constructing my own, so that my extension inherits rate limiting, timeouts, and the network-safety rules without reimplementing them.
78. As an extension author, I want to declare which credential flow my application uses, from the closed set of redirect, paste-a-token and paste-a-bot-token, so that the core prompts me correctly without knowing my application's name.
79. As an extension author, I want to declare what my application can and cannot do, so that the core does not attempt a reaction enumeration my application does not support.
80. As an extension author, I want to declare my poll interval bounds, so that the core's cadence policy respects my application's limits.
81. As an extension author, I want to declare how my application's HTTP errors map onto retry, back-off, and disablement, so that a revoked credential is handled the same way everywhere.
82. As an extension author, I want my extension to hold no state between calls, so that I do not need to reason about restarts or concurrency.
83. As an extension author, I want my extension never to construct a URL that `luigi` serves, so that I cannot accidentally make an interaction's permanent URL depend on my application's identifier format.
84. As an extension author, I want the extension contract to be the same as before the single-user change, so that my extension needs no adaptation.

### Running it

85. As a self-hoster, I want one process to run the HTTP server, the poll loop, and delivery, so that deployment is a single unit rather than an orchestration problem.
86. As a self-hoster, I want the HTTP listener bound to the configured address, with the deployment's network or firewall restricting who can reach it, so that the bind address follows my infrastructure.
87. As a self-hoster, I want a documented reverse-proxy setup that forwards only the source-page routes to the configured listener, so that receivers can fetch source pages while admin routes stay out of the public proxy.
88. As a self-hoster, I want source page URLs built from `publicUrl`, so that the URL a receiver fetches matches the origin my proxy serves.
89. As a self-hoster, I want the default storage to need no separate database server, so that installing is one process plus a data directory.
90. As a self-hoster, I want to know what environment variables are required and what each does, so that I can configure it without reading the source.
91. As a self-hoster, I want to run a local demonstration with fake applications and no real credentials, so that I can see the whole pipeline work before registering an OAuth application anywhere.
92. As a self-hoster, I want `luigi` never to post to an address on my own network, so that a hostile endpoint advertised by someone else's page cannot be used to probe my infrastructure.

### Keeping the architecture intact

93. As a maintainer, I want the core to contain no application names, so that adding an application never means editing the pipeline.
94. As a maintainer, I want a test fixture extension that reproduces the known failure modes of the prior art, so that a regression that reintroduces them fails the suite.
95. As a maintainer, I want a fixture extension exercising a credential flow, a capability, an error mapping, and a poll cadence that differ from any real application's, so that the interface is validated against more than the two applications shipped.
96. As a maintainer, I want to replace the storage implementation with an in-memory one in tests, so that pipeline behaviour can be tested without a database.
97. As a maintainer, I want the interaction-type vocabulary to be closed, so that an extension cannot introduce a type the core cannot render.

## Implementation Decisions

### Scope

Version one converts interactions on other applications into outgoing Webmentions. Applications supported in version one: **Mastodon** and **Telegram**. The extension interface admits Bluesky and GitHub next without changing the core.

### Single user, no ownership on records

The instance serves exactly one user: the person who runs it. `user` keeps its glossary meaning — that person — and stays distinct from `silo account`; one user may connect several silo accounts on one silo or across silos.

- There is no user entity, no login, no session, no signup, no role, and no ownership. No record carries a user id.
- `UserRecord`, `OwnSiteRecord`, `NewUser`, the `users` and `own_sites` tables, and every `user_id` column with its foreign key are removed.
- `SiloAccountRecord`, `InteractionRecord`, `SourcePageRecord`, and `TargetRecord` lose `userId`.
- The repository interface loses `createUser`, `getUser`, `addOwnSite`, `listOwnSites`, and `removeOwnSite`. `listSiloAccounts()` takes no filter. `connectAccount` takes the extension id and the credential only.
- Uniqueness is global: a silo account is unique on `(extension id, identity account id)`; an interaction is unique on `(silo account, silo item id)`; one source page per interaction; a source page's opaque id is unique; a target is unique on `(source page, target URL)`.
- The in-memory and SQLite repositories keep enforcing the same constraints (ADR-0004).
- The pre-release schema is rewritten from scratch as a fresh initial migration. There is no upgrade path from a multi-user database; old development databases are discarded and recreated. The tables are `silo_accounts`, `interactions`, `source_pages`, `targets`, with the indexes the queries need.

### Own sites from configuration

Own sites are the domains the user lists under `ownSites` in the configuration file. It is a non-empty array of domains (a bare domain or a URL on it both name the domain), canonicalized once at startup: lowercased, with a trailing dot removed.

Target computation accepts a URL only when its hostname equals a configured domain exactly. Subdomains are not inherited. There is no verification fetch, no `verifiedAt`, no `rel="me"` check, and no IndieAuth. The own-site value is read from configuration and handed to the pipeline; the repository is not consulted. The web UI shows the configured list read-only.

### Configuration

One JSON configuration file holds the non-secret settings and the management token. Its settings:

- `ownSites` — the non-empty own-site domain list.
- `publicUrl` — the public origin and optional subdirectory that source page URLs are built from; its normalized pathname also prefixes the admin root.
- `dataDir` — the data directory.
- `listen` — any `host:port` the HTTP listener binds; only the syntax and port range are validated.
- `adminToken` — the management token for admin routes.

The file path comes from a `--config` flag with a documented default. The file is hand-written; there is no `init` command and no configuration-writing API. Reading happens once at startup. Invalid JSON, a missing required setting, an empty `ownSites`, or malformed `listen` syntax fails startup with a message naming the offending setting. A configuration change takes effect on the next restart. The only environment variable is `LUIGI_ENCRYPTION_KEY`, which carries the encryption key.

### Credentials at rest

Each silo account's credential is stored encrypted with AES-256-GCM under a single key read from `LUIGI_ENCRYPTION_KEY` (the 32-byte key in hex). Ciphertext carries no key version. There is no keyring, no decryption-only second key, and no background re-encryption or rotation command.

The key is validated at startup. A missing, malformed, or wrong-length key fails immediately with a message naming `LUIGI_ENCRYPTION_KEY`.

The stored value is ciphertext. The service decrypts it only to hand the plaintext credential to the extension calls that talk to the silo: `fetchItems` and `fetchItem` receive it from the core alongside the injected context and identity (`deriveIdentity` already takes it). This is the one addition to the extension contract, and it lets an extension authenticate without holding state between calls. A stored credential that cannot be decrypted is an account-level fault: the account is marked as needing its credential entered again, shows that error, and stops polling; the other accounts keep working. Re-running the connect command for that account replaces its credential with fresh ciphertext under the current key and clears the fault.

Changing the key makes existing credentials undecryptable. Recovery is entering the credentials again. The documentation says so.

### Process, listener, and routes

One process runs the HTTP server, the poll loop, and delivery; CPU-bound work (microformats2 parsing, bulk crawl processing) runs on worker threads (ADR-0007).

At startup the service validates configuration and the encryption key, takes an exclusive operating-system lock on its data directory, runs migrations, and then starts serving and polling. A second service process on the same data directory fails fast with a message saying the directory is in use. The lock is the operating system's hold on the directory, so a crash releases it.

The single HTTP listener binds the address from configuration. It serves:

- **Source pages** at `/i/<opaqueId>` — the public face. They require no token.
- **Admin routes** under the configured admin root (`/admin`, or `<publicUrl pathname>/admin` when `publicUrl` includes a subdirectory) — the server-rendered minimal web UI and the JSON admin API the CLI uses. They require the management token.

A reverse proxy in front of the service is deployment-provided; the service does not terminate public TLS. The documented proxy setup forwards only the source-page route prefix to the configured listener, so admin routes stay out of the public proxy. The proxy controls only requests sent to it; direct connections to the listener follow the deployment's firewall, security group, or container network. A loopback listener keeps admin local to the service host. Any other listener also serves admin wherever that address is reachable, behind the token; admin traffic crosses a non-loopback network over plain HTTP. Keep admin routes out of the public proxy and restrict the listener port to trusted networks.

### Admin authentication

- The CLI sends the management token in the `Authorization` header on every admin request.
- The browser enters through the management link the CLI prints: `<admin root>?token=<token>`. A valid first visit sets an `HttpOnly`, `SameSite=Strict` cookie whose path is the admin root and redirects to the same address without the token query parameter. Every later browser request authenticates with that cookie. The cookie carries the management token; there is no separate session store and no expiry bookkeeping.
- A request to an admin route with neither a valid token nor a valid cookie gets 401.
- After the first visit, pages never put the token in links or form actions.
- There is no login page.

### CLI

The CLI is a client of the running service. It reads the same configuration file for the admin base and the management token, sends every request over the admin routes, and lets the service process do the work. A wildcard bind uses its loopback address for local clients. When the service is not running it reports that clearly and exits non-zero. It has commands to:

- **start the service** (the one long-running process);
- **connect a silo account**, naming the extension. The interaction follows the extension's declared `CredentialFlow` kind: `redirect` prints the authorization URL and completes on an admin callback route of the listener; `pasteToken` and `pasteBotToken` show the extension's `label`, `hint`, and (for a bot token) `registrationUrl`, then prompt for the token. The derived identity is remembered on the silo account; an existing `(extension, identity account)` account is reconnected with the new credential and its schedule reset; a new one polls immediately;
- **disconnect a silo account**, deleting its stored credential so it stops polling and the credential is gone from the store;
- **import a batch of syndication mappings by hand** from a local file, writing the same mapping table discovery writes and resolving duplicates to one mapping per pair;
- **print the management link** with the token in its URL.

Connecting, disconnecting, mapping import, and configuration editing are CLI-only; the web UI offers none of them.

### The local web UI

Server-rendered HTML served by the same process, one page set under the admin root. Read-only views of:

- connected silo accounts: extension, identity, last successful poll, last delivery, current interval, and any disabled or credential-re-entry state with its reason;
- the configured own sites;
- interactions and their targets: target URL, delivery state, attempts, last reason/error, status code, endpoint, and the explanation of why a non-propagated or refused interaction produced nothing;
- loss windows recorded by an extension, such as Telegram's;
- syndication mappings: how many exist and when discovery last ran.

The one write is **manual resend**: from the delivery view the user can make a failed or errored target due for delivery again without waiting for a retry time or an edit to the interaction; a POST form performs it. The web UI never accepts credentials, never disconnects accounts, and never edits configuration or own sites.

### Extension boundary and contract

Unchanged from ADR-0002 and ADR-0008, with one addition carried by the real extensions: the core passes the decrypted credential to the extension's silo-fetching calls (`fetchItems` and `fetchItem`). `deriveIdentity` already takes it. An extension authenticates from that argument, so it still holds no state between calls.

The extension owns authentication, fetching, and pure normalization. The core owns the interaction-type table, visibility policy, edit detection, target computation, the source page, and the whole delivery pipeline. An extension never constructs a URL that `luigi` serves.

An extension provides: authentication and identity derivation; fetching own posts and interactions on them, including thread expansion, quoted-post resolution, and reaction enumeration; a pure `classify`; a pure `normalize`; silo-URL canonicalization; a declared credential flow (`redirect`, `pasteToken`, or `pasteBotToken`); declared capabilities; declared poll bounds; and an HTTP-error mapping.

`classify` answers whether a fetched item is a propagatable interaction, one of the user's own posts, or neither. The outcome that is neither produces no record. `normalize` returns the author's comparable identity, the body to render, the publication time, a public flag, and a list of links each annotated with how the silo attributes it. Because both functions are pure and synchronous, everything they need must already be present on the item.

The extension answers whether its silo considers an interaction public; the core decides that a non-public interaction produces no Webmention.

The extension is a data object plus five async methods and pure functions. It holds no state between calls; everything persistent is the core's.

### Source pages

The core renders and serves a source page for every propagatable interaction, at a permanent URL it owns: `/i/<opaqueId>`, with the opaque identifier minted once and stored, never derived from the silo's own identifier format.

The page is microformats2 HTML containing a link that exactly matches each target. It renders the current links: a target that is no longer linked is not rendered, but its record survives so that a re-send still reaches it.

The page always renders at the same URL and never issues an HTTP redirect.

When the subject of an interaction is gone, the page reports gone (410) and every previously notified target is re-notified. When the subject is temporarily unavailable, the page renders an error and later retries. Re-fetching one interaction reports `ok`, `deleted`, or `unavailable`.

An endpoint cache is kept per target domain with a time to live, because a receiver advertises one endpoint for its site.

### State and delivery

Three records carry the pipeline:

- **Interaction** — one thing someone did. Keyed by silo account plus the silo's stable item identifier. Carries the interaction type, the author's comparable identity, the rendered body, the publication time, the links, and a content hash used for edit detection.
- **Source page** — one per propagatable interaction, carrying the permanent opaque identifier and a state of live or tombstone.
- **Target** — one row per source page and target URL pair, whose pair is unique. Carries the delivery state, attempt count, last attempt time, and the endpoint last used.

The load-bearing invariant: **a target row is never removed while its source page lives.** It is the record of what was previously notified, which is what makes re-sending after an edit reach targets that are no longer linked.

Delivery states are `unsent`, `sent`, `skipped`, `failed`, and `error`. A 2xx is success. A missing endpoint and a malformed URL are skipped. A client error or a DNS failure is failed. A server error, a timeout, or a rate limit is error and is retried with back-off.

The poll cursor is opaque to the core, persisted verbatim, and handed back unread.

### The h-feed crawler

The crawler fills the mapping between the user's own posts and their copies on other applications by reading syndication links from the user's own site. It is full-depth: it fetches the identity page, discovers feeds through `rel="feed"` and alternate links, parses the feed's entries ordered by update and publication time, and reads the syndication link from each entry, falling back to fetching the entry's permalink when the feed copy carries none.

It stores negative results so a page with nothing to tell it is not re-fetched, and it re-checks a page whose syndication links have changed. Feed parsing is CPU-bound and runs on a worker thread.

### Scheduling

The extension declares minimum and maximum poll intervals. The core owns the policy between them: a newly connected account polls promptly, a long-quiet account slows down, and a reported rate limit causes a back-off. Intervals are jittered so several accounts do not poll in lockstep. Polls for one account never overlap. The next-run time and interval survive a restart.

### Injected HTTP

Extensions receive the HTTP client rather than constructing one. That client carries timeouts, a User-Agent identifying the service, per-silo rate limiting, a cache honoring the destination's cache headers, and the network-safety rules: only HTTP and HTTPS, only public addresses, the checked address pinned for the request, redirects re-checked, a POST never following a redirect, and a response size ceiling.

### Repository and schema

All persistence goes through an asynchronous repository interface with a SQLite implementation (write-ahead-log mode, writes serialized through a single channel, migrations on startup) and an in-memory implementation for tests. Both enforce the same uniqueness constraints.

The rewritten initial schema has `silo_accounts`, `interactions`, `source_pages`, and `targets`. `silo_accounts` carries the extension id, the identity's account id and JSON, the credential ciphertext, the cursor, last-polled time, schedule fields, disabled/credential-error state, and creation time. `interactions`, `source_pages`, and `targets` carry the same fields as before minus `user_id`. `targets` keeps the unique pair and the due-delivery index; `interactions` keeps its account/item unique index.

### Application-surface agreements worth recording

**Bluesky**, when added: identifier is a DID and the handle is separate; the canonicalizer must not follow HEAD redirects because the API does not answer them; AT-URIs contain slashes and must not reach the source URL space, which the opaque identifier already guarantees.

**Mastodon**: the canonicalizer is built per instance, and a URL whose domain is not that instance is not canonicalizable; polls have no server-side cursor, so the stored cursor is a local high-water mark; the account's own post list must be fetched before the reactions on each post.

**Telegram**: a bot token and a webhook are mutually exclusive, so the extension long-polls; the Bot API has no history method and no reactor-list method, so a bot sees only interactions arriving while it is running; the 24-hour update retention makes a longer outage unrecoverable and is recorded as a visible gap detected from the discontinuity in update identifiers; channel-post reactions are not enumerable by any credential, so that extension declares reaction enumeration unsupported and only direct replies and thread replies become interactions.

## Testing Decisions

A good test asserts externally observable behaviour: what a receiver fetches, what a target's delivery state becomes, what a pure function returns for a given input, what the CLI prints, what an HTTP request to the loopback listener returns. It does not assert which internal function was called, how many times, or in what order.

### Existing seams, kept and adapted

**The extension interface with the in-process pipeline.** The highest seam for everything the core decides: connect an account, poll, normalize, compute targets, deliver, and observe the resulting state against a fake extension, a scripted transport, and the in-memory repository. Now with no user id anywhere and with own sites supplied as configuration. This is where the domain invariants are locked down — notably that a target row survives an edit that removes its link and that a re-send reaches it, and that a link outside the configured own sites produces no target. Prior art: the existing pipeline tests and walkthrough harness.

**The SQLite repository behind the same interface.** Covered indirectly through pipeline and durability tests. The durability test restarts a real process and checks persisted state survives. The rewritten schema, its uniqueness constraints, and the ciphertext-at-rest property are observed through the repository's public behaviour and by reading the stored bytes. Prior art: the existing durability and SQLite tests.

**The injected HTTP boundary.** The Webmention transport is exercised against a local HTTP server: endpoint discovery precedence, POST encoding, any 2xx as success, unavailable subjects, network-safety refusals. Prior art: the existing transport tests and local server fixture.

### New seams, at the highest point available

**Configuration loading.** A pure seam from file content / missing file / environment to a validated configuration value or a descriptive error. Tests cover valid configuration, loopback, LAN, public, wildcard and host-name listen addresses, malformed listen syntax, invalid JSON, a missing required setting, an empty `ownSites`, and a missing/malformed/wrong-length `LUIGI_ENCRYPTION_KEY`, asserting the reported setting name. No filesystem or process needed beyond reading the test input.

**The loopback HTTP surface.** Exercise the real server on an ephemeral loopback port with ordinary HTTP requests: a source page is served without any token; an admin route without token returns 401; `/admin?token=…` sets an `HttpOnly`, `SameSite=Strict` cookie and redirects to the address without the token; the cookie alone opens the views; a wrong token or wrong cookie is 401; resend POST changes the target's observable state; pages never contain the token in links or form actions. The reverse-proxy rule is tested as route separation (admin routes demand credentials on every path the proxy is told to forward).

**The CLI as a client.** Start the service, run the CLI against it with a test configuration, and assert observable effects: connect creates a silo account and the extension's declared prompt/flow shape appears; reconnect replaces the credential; disconnect removes it; printed management link contains the token; commands fail with a clear message when the service is not running. A stub authorization server over the local server fixture completes a redirect flow. Prior art: the local HTTP server fixture pattern.

**Credential encryption through the pipeline.** Through the repository/pipeline seam, assert that the stored bytes are ciphertext and the plaintext credential is not present; that a key change makes the account report the credential-re-entry error and stop polling while another account keeps working; that reconnecting writes fresh ciphertext under the current key and clears the error.

**The data-directory lock.** Spawn a second service process against the same data directory and assert it exits non-zero with the "in use" message while the first keeps serving; after the first is killed, a new one starts. This is process-level, observed through exit status and output.

### Fixtures and per-module expectations

Two built-in fake extensions. `reference` is a clean application with a redirect credential flow, reaction enumeration, and single-item fetch. `hostile` deliberately reproduces the prior art's known failure modes — a URL-encoding quirk split between core and extension, a fetch path that bypasses shared post-processing, and a declared interaction type outside the closed set. Its purpose is to fail loudly if the seam ever admits them.

Per-module expectations: the core pipeline for interaction types, visibility, edit detection, targets against configured own sites, source pages, and delivery; the two shipped extensions for pure functions over recorded API responses and HTTP behaviour with cursors and error mapping; the transport against a local server; the scheduling policy, the delivery state machine, and the crawler against local pages carrying feeds, entries, and syndication links; the config validator, admin HTTP surface, CLI, credential encryption, and directory lock as above.

## Out of Scope

- **Multi-user anything**: user records, login, signup, sessions, roles, owner columns, per-user isolation, hosted multi-tenant provisioning, billing, per-user limits.
- **IndieAuth** authorization and token endpoints, discovery, sessions, `rel="me"` verification, and domain-ownership verification of any kind. Own sites come from configuration.
- **Credential key management**: multiple keys, key versions on ciphertext, decryption-only keys, background re-encryption, rotation commands, envelope encryption, or recovery from a lost key. Changing the key means re-entering credentials.
- **An init wizard or configuration editor**. The configuration file is written by hand and read once at startup.
- **Administration on the public interface**: admin routes reachable through the reverse proxy, a login page, a session store, HTTP Basic, a web form that accepts the token, credential entry or account connect/disconnect in the browser, editing own sites or any configuration from the browser.
- **An offline CLI** that writes the database directly, or a second writer of any kind.
- **Publishing** one's own content to another application and the write permissions that requires. All extensions request read-only credentials.
- **Inbound Webmentions**, verifying them, displaying or moderating them.
- **Additional applications** beyond Mastodon and Telegram in version one; the interface admits Bluesky and GitHub next.
- **Application registration automation**; where a silo requires the operator to register an OAuth application, that is done by hand.
- **Public API, mobile clients, email notifications, analytics dashboards.** The web UI is minimal and local.
- **Conditional redirects from source pages to the original application page.** The source page always renders microformats2 at its own URL.
- **Backfill through a Telegram user session.** The loss window is accepted and surfaced.
- **Moderation of interactions.**
- **A durable external job queue.** Delivery durability comes from the repository.

## Further Notes

**Relation to the earlier spec and tickets.** This spec supersedes the multi-user direction recorded in `luigi-v1/spec.md`, which is kept for history. The completed tickets 01–04 remain the record of how the pipeline, SQLite repository, delivery transport, and poll scheduler were built; this spec revises their user-ownership parts. Tickets 06 (`indieauth-login`) and 07 (`credential-encryption`) describe the superseded direction and are replaced by this spec's tickets. The other old tickets remain inputs, subject to re-ticketing against this spec.

**No upgrade path.** The schema is rewritten before release. A database created by the multi-user direction is not migrated and can be deleted and recreated.

**Extension contract stability.** ADR-0002 and ADR-0008 stand as accepted, including the three `CredentialFlow` kinds. The single-user change touches where credentials enter (CLI only), how they are stored (single-key encryption), and how own sites reach the pipeline (configuration). The extension seam gains one credential-passing addition: the core hands the decrypted credential to `fetchItems` and `fetchItem`. The Mastodon ticket introduces it; the Telegram ticket reuses it.

**Three Telegram behaviours are marked for verification during implementation rather than assumed**: whether the Bot API populates the thread identifier for a comment inside a linked discussion group; whether the reactor-list method's refusal is scoped to a channel peer specifically or to channel-originated messages reached through any peer; and whether a TDLib bot account may call the history methods that the protocol documentation marks as user-only. Each is recorded at its use site in that extension.

**One risk is recorded as its own ticket rather than settled here.** Taking both direct replies and thread replies on Telegram may cause a single discussion to produce two Webmentions — a reply-type mention and an unclassified one. It is only testable against a real channel, so it belongs to a ticket with a live-environment precondition.

**The reference implementation is CC0-licensed**, so nothing in the design is constrained by reimplementation licensing.

**Two upstream sources are not vendored and are version-conditional.** The prior-art snapshot next to the repository is a frozen copy; its two significant dependencies are unpinned, so claims about the transport and the microformats handling are conditional on the revisions recorded in the research document.
