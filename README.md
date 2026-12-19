# luigi

A self-hosted service that polls the applications a user has connected, converts
the interactions it finds into Webmentions, and delivers them to the user's own
site — where any Webmention-capable setup already knows how to display them.

Support for each application lives in an extension behind a declared interface,
so a new application is a new extension rather than a change to the core.
[`docs/extension-author-guide.md`](docs/extension-author-guide.md) walks through
writing one; the `reference` and `hostile` fixtures exercise every step.

Start with [`.scratch/luigi-single-user/spec.md`](.scratch/luigi-single-user/spec.md)
and [`GLOSSARY.md`](GLOSSARY.md). Architectural decisions are in
[`docs/adr/`](docs/adr/). For installation, configuration, the reverse-proxy
boundary, logs, and a local demonstration, see
[`docs/deployment.md`](docs/deployment.md).

## Working on it

Node 24 or later. No build step: Node runs the TypeScript directly, so tests and
type checking are the whole loop.

```sh
npm install
npm test                      # the whole suite
node --test src/core/pipeline.test.ts   # one file
npm run typecheck
```

## Running the service

`luigi serve` starts one process that owns the HTTP listener, polling, and
delivery. Non-secret settings live in one hand-written JSON file passed with
`--config`; the default is `./luigi.config.json` in the working directory.
[`luigi.config.example.json`](luigi.config.example.json) is the starter sample
used by the deployment procedure in [`docs/deployment.md`](docs/deployment.md);
optional settings are described in the table below.

```json
{
  "ownSites": ["example.com"],
  "publicUrl": "https://luigi.example.com",
  "dataDir": "./data",
  "listen": "127.0.0.1:8731",
  "adminToken": "replace-with-a-long-random-token"
}
```

| Setting | Meaning |
| --- | --- |
| `ownSites` | Required, non-empty array of the user's own domains. A bare domain or a URL on it both name the domain; matching is exact, so subdomains do not inherit it. |
| `publicUrl` | Required public `http(s)` base source-page URLs are built from: an origin, optionally with a subdirectory such as `https://example.com/luigi`. Trailing slashes are removed; query strings, fragments, credentials, and a raw semicolon in the pathname fail startup naming `publicUrl`. Source pages live at `<publicUrl>/i/<opaqueId>`. |
| `dataDir` | Required data directory. A relative path is resolved against the configuration file's directory. It is created if absent. |
| `listen` | Required `host:port` the HTTP listener binds. Any host name or IP literal is accepted, including loopback, LAN, public addresses, and the wildcard `0.0.0.0` or `::`. Only the `host:port` syntax is validated. With a wildcard bind, local management links and the OAuth callback use `127.0.0.1` or `::1`. Reachability of the listener is controlled by the deployment network or firewall. |
| `adminToken` | Required management token for the admin surface. |
| `extensions` | Optional object keyed by extension id. The built-in `mastodon` extension reads its own `instanceUrl`, `clientId`, and `clientSecret` from this object. The `telegram` extension reads optional `apiBaseUrl` (default `https://api.telegram.org`; set a self-hosted Bot API base if needed). |
| `avatarStorage` | Optional S3-compatible avatar storage: required `endpoint`, `bucket`, `publicBaseUrl`; optional `region` (`auto`), `keyPrefix` (`avatars/`), `forcePathStyle` (`false`). Credentials come from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and optional `AWS_SESSION_TOKEN`, never from this file. Omit the block to show profile text without avatars. See [Avatar storage in the deployment guide](docs/deployment.md#avatar-storage-optional). |
| `outboundProxy` | Optional `http://` proxy origin such as `http://proxy:7890`; omit it or set it to `null` to keep direct connections. When present, extension requests (Mastodon API and token exchange, Telegram Bot API and photo downloads) and configured S3 avatar uploads are tunnelled through it with HTTP CONNECT, and the proxy resolves the target hostname. Webmention delivery and own-site discovery keep using the direct guarded client. Only an unauthenticated HTTP proxy origin is accepted; credentials, paths, queries, fragments, HTTPS proxies, and SOCKS proxies fail startup naming `outboundProxy`. |
| `logging` | Optional `serve` log-file settings, all fields optional: `directory` (default `<dataDir>/logs`; relative paths resolve against the config file's directory), `fileName` (default `luigi-%DATE%.log`, a plain file name containing `%DATE%`), `level` (`debug`, `info`, `warn`, or `error`; default `info`), `maxSize` (default `20m`), `maxFiles` (default `14d`), and `zippedArchive` (default `true`). Omitting `logging` uses all defaults. Invalid values and unknown keys fail startup naming the `logging` setting path. See [Logs and diagnosis in the deployment guide](docs/deployment.md#logs-and-diagnosis). |

The configuration is read once at startup; a change takes effect on the next
restart. Startup validates the configuration and key, takes an exclusive lock on
the data directory, creates or validates the schema, binds the listener, and
starts polling and delivery. An empty data directory becomes a usable database
without a separate setup step. A second process on the same `dataDir` exits
non-zero with a message that the directory is already in use; the operating
system releases the lock when the holding process exits or is killed.

`outboundProxy` is for a deployment that reaches a silo through a proxy, for
example a sidecar container on the same internal Docker network. Each extension
request opens a CONNECT tunnel through the proxy; for HTTPS targets TLS still
runs end to end to the target, which validates its certificate normally. The
proxy resolves the silo hostname, so local DNS cannot block those requests, and
the direct client's address pin does not apply on this path. The configured
proxy endpoint is trusted deployment configuration and is reached directly, so
keep its port on the internal network. Webmention discovery, delivery, and the
own-site crawler remain on the direct client with the public-address guard.
Mastodon's authorization page opens in the user's browser, which needs its own
route to the instance.

The service binds the configured listener. Loopback keeps the admin surface on
the machine running `luigi`. A LAN address such as `192.168.1.10:8731`, a host
name, or a wildcard lets a reverse proxy on another internal host or container
reach the listener. The wildcard forms `0.0.0.0` and `::` bind every interface
the machine has. The public face is a deployment-provided reverse proxy that
forwards only the source-page prefix (`/i/`, or `<subdirectory>/i/` when
`publicUrl` has a path). Every admin route stays under the configured base path
plus `/admin`: `/admin` for a root deployment and `/luigi/admin` when
`publicUrl` is `https://example.com/luigi`.
For example, `"publicUrl": "https://example.com/luigi"` makes the public source
URL `https://example.com/luigi/i/<opaqueId>`; the listener accepts that prefixed
route and the internal `/i/<opaqueId>` route, so the proxy may preserve or strip
the prefix. With the example `listen` of `127.0.0.1:8731`, its management root is
`http://127.0.0.1:8731/luigi/admin`, and the CLI and OAuth callback use that same
prefixed root. With a non-loopback `listen`, the admin routes are reachable
wherever that address is reachable and still require `adminToken`. The reverse
proxy controls only the requests sent through it; clients can connect directly
to the listener unless the firewall, security group, or container network
blocks them. Keep admin routes out of the public proxy, and use a trusted
network. Admin traffic to a non-loopback listener uses plain HTTP, exposing
the management token and cookie to that network. A wildcard bind uses loopback
for local links; every other bind uses its configured host.
[`docs/deployment.md`](docs/deployment.md) gives the full
fresh-machine procedure and samples for Caddy and nginx in
[`docs/reverse-proxy/`](docs/reverse-proxy/).

This is pre-release software with a fresh single-user schema. There is no upgrade
path from any earlier database: delete any existing pre-release data directory
and let `luigi` create a fresh one; connect its accounts again. This fresh-start
policy is temporary: before a stable release, schema migrations return from
the production baseline so released data survives later upgrades.

To connect a real Mastodon account, register an OAuth application by hand on
the account's instance with read-only access and the redirect URI
`http://<listen><publicUrl path>/admin/oauth/callback`: for the root example
above that is `http://127.0.0.1:8731/admin/oauth/callback`, and for
`"publicUrl": "https://example.com/luigi"` it is
`http://127.0.0.1:8731/luigi/admin/oauth/callback`. A LAN listener or host name
uses that configured host and the listener port in the callback; a wildcard
listener uses the loopback address that `luigi link` prints. Put the instance
origin and the registered application's public client id and secret in the
optional `extensions` object:

```json
{
  "extensions": {
    "mastodon": {
      "instanceUrl": "https://mastodon.social",
      "clientId": "your-application-client-id",
      "clientSecret": "your-application-client-secret"
    }
  }
}
```

Then run `luigi connect mastodon --config ./luigi.config.json`. The CLI prints
the instance's authorization URL, requests only `read:accounts` and
`read:statuses`, and completes the grant on the listener's admin callback. The
authorization code is exchanged for an access token before the credential is
encrypted and stored; the account view shows the derived `@user@instance`
identity.

For accounts on additional instances, add entries whose ids begin with
`mastodon-` (for example `mastodon-work`) with their own `instanceUrl`,
`clientId`, and `clientSecret`, then run `luigi connect mastodon-work`. Each
alias is a separate registered extension and keeps its own credential and
schedule.

The Mastodon extension turns only a direct comment into an `in-reply-to`
interaction: the reply's immediate parent (`in_reply_to_id`) must be one of
your tracked own posts. A reply to another comment stays in the poll but is
classified as nothing, so it counts in the poll's `dropped` total and creates
no interaction, source page, target, avatar job or delivery. This rule applies
to polls and single-item page refreshes. Favourites and boosts remain `like-of`
and `repost-of` interactions, and a direct comment that also quotes another
status remains one `in-reply-to` interaction with its quote links. Nested-reply
pages published before this rule keep their permanent URLs, stored profiles,
avatars and pending work unchanged.

Your own public replies, favourites and boosts under your tracked posts are
considered like any other author's public interaction: they propagate and get
source pages unless your stable Mastodon author identity is listed in the
account blocklist. Own top-level posts remain `own-post` subjects and never get
a source page.

### Connecting Telegram

`luigi` also ships a `telegram` extension that reads comments on a channel's
posts. Create a bot with [@BotFather](https://t.me/BotFather), add the bot to
your channel and to the channel's linked discussion group as a member, and make
it an **administrator in both**. It needs channel administrator status to
receive channel posts and discussion-group administrator status to receive the
comments. Then run:

```sh
node src/cli.ts connect telegram --config ./luigi.config.json
```

The command prints the bot-token label, the membership and administrator
instructions, and the BotFather registration link before reading the token
from standard input. The derived identity is stored on the silo account; the
token is encrypted like every other silo credential.

The extension long-polls the Bot API and persists the update offset, so a
restart resumes from the last confirmed offset. With avatar storage configured
it calls `getUserProfilePhotos`, `getChat` (for a `sender_chat`'s ChatFullInfo
photo), and `getFile`, then downloads the returned file path from the configured
Bot API base; without avatar storage it makes only the `getMe` and `getUpdates`
calls and performs no photo lookup or download. The Bot API has no history or back-fill call
for a bot and no channel-post reaction list, so the extension declares both
capabilities unsupported. Only comments whose immediate native reply target is
the channel post itself, its automatic-forward copy in the linked discussion
group, or an external reply whose channel origin is that post become
`in-reply-to` Webmentions. Replies to other discussion-group messages at any
depth are nested replies and become nothing; a supplied immediate parent that
is unknown, non-channel, or another comment never qualifies. A message carrying
only `message_thread_id` membership is also classified as nothing, even when
that thread resolves to the channel post: thread membership locates the
discussion for routing, and cannot establish directness. Content plays no part
in classification: a direct comment carrying only an image, sticker, document
or video and no text or caption is still an `in-reply-to` interaction, with an
empty body, matching Mastodon's treatment of media-only direct replies. A
captioned media comment keeps the caption as its body; the image or other
attachment is not archived or displayed. Body selection uses `text` when the
field is present, otherwise `caption`, otherwise an empty string, preserving
the selected field's content. Every comment still registers in the extension's
routing state, so nested and thread-only replies under a contentless direct
comment continue to resolve to the channel's own post. Comments classified as
nothing count in the poll's `dropped` total and are recorded
by the existing `item classified as nothing` log entry; they create no
interaction, source page, target, avatar job, or delivery. A direct comment
authored by the bot itself is an ordinary `in-reply-to` candidate and
propagates unless the bot's author identity is listed in that channel's
blocklist; a nested reply authored by the bot is classified as nothing by the
extension. Channel post URLs are recognized in both
`t.me/<channel>/<id>` and private
`t.me/c/<channel>/<id>` form, so a
syndication mapping can point either at the post's own-site link or at the
channel post itself.

Comments carry the commenter's first and last name, `@username`, and
`https://t.me/<username>` profile link when Telegram supplies them; a
`sender_chat` attribution uses the chat title, username, and the chat photo from
`getChat`'s ChatFullInfo. The bot token stays in the Bot API URL and configured credential only:
it is redacted from errors and never appears in source pages, avatar
descriptors, jobs, or logs. With avatar storage configured, the extension lists
the commenter's current photo, tries its sizes from largest to smallest, and
hands the first valid image of at most 1 MiB to the core. A transient photo lookup
or download failure leaves the comment recorded and delivered while a durable
job retries with the account's current credential; a missing or permanently
invalid photo leaves only the avatar absent. To use a local Bot API server, set
the optional base:

```json
{
  "extensions": {
    "telegram": { "apiBaseUrl": "http://127.0.0.1:8081" }
  }
}
```

The Bot API keeps undelivered updates for at most 24 hours and exposes no way
to retrieve an expired update. When a successful poll sees an update-id
discontinuity after a gap longer than that, the extension records a loss window
from the previous successful poll to the retention cutoff of the recovery poll;
updates Telegram still retained are delivered and lie outside that window. The
account page says interactions may have been lost in that period, and the
window survives restarts. A missing reply parent that expired before the bot
started is not recoverable; there is no history or back-fill request to hide
the gap.

Source pages are served from the configured listener at `/i/<opaqueId>` and, when
`publicUrl` has a subdirectory, at `<subdirectory>/i/<opaqueId>` with no token.
The URL rendered in each page is built from `publicUrl`. The URL is minted even
when an interaction has no targets and never changes or redirects.
A served page carries a strong `ETag`; a conditional request with a matching
validator gets `304`. Editing an interaction updates the page and
re-notifies every target row it ever had, including a target the edit stopped
linking. Deleting the subject tombstones the page at the same URL (`410`) and
re-notifies those rows with freshly discovered endpoints. A subject the silo
reports temporarily unavailable renders a `503` error page and notifies nobody.

The management link printed by `luigi link` opens the admin web UI on
the configured listener. Call its management root `<admin root>`: that is
`/admin` when `publicUrl` has no subdirectory and `/luigi/admin` when
`publicUrl` is `https://example.com/luigi`. The first visit to
`<admin root>?token=…` sets an `HttpOnly`, `SameSite=Strict` cookie whose path
is `<admin root>` and redirects to `<admin root>` with the token removed from
the address. The accounts view at `<admin root>` shows each silo account's
extension, identity, last successful poll, last delivery, current interval, and
any disabled or credential-re-entry state with its reason. The own-sites view
at `<admin root>/own-sites` lists the configured `ownSites`. Accounts and own
sites are read-only in the browser; connect and disconnect accounts from the
CLI. The Blocklist tab at `<admin root>/blocklist` manages the account blocklist
through server-rendered add, remove and filter forms.

`<admin root>/interactions` lists what `luigi` examined and delivered, and each
interaction's view shows every target with its delivery state, attempts, last
reason or error, status code, and endpoint. The view distinguishes a missing
Webmention endpoint, a rejection by the receiver, and temporary unreachability,
and explains interactions that produced no Webmention. Interactions refused
before a record is made are shown in a recent, process-local explanation window
that is kept in memory and cleared on restart. A failed or errored target has a
`Resend` form that posts to `<admin root>/targets/…/resend`, makes the target
due immediately, and attempts it without an edit or a wait for its retry time.
Resend authenticates with the same browser cookie; its form action carries no
token.

```sh
LUIGI_ENCRYPTION_KEY=<64 hex characters> node src/cli.ts serve --config ./luigi.config.json
```

While the service is running, the other commands are clients of it over the
local admin API. They read `listen` and `adminToken` from the same
configuration file and send the token in the `Authorization` header:

```sh
node src/cli.ts link --config ./luigi.config.json
node src/cli.ts connect <extension> --config ./luigi.config.json
node src/cli.ts disconnect <account-id-or-identity> --config ./luigi.config.json
node src/cli.ts import-mappings ./mappings.json --config ./luigi.config.json
node src/cli.ts blocklist add <scope> <authorIdentity> --config ./luigi.config.json
node src/cli.ts blocklist list [<scope>] --config ./luigi.config.json
node src/cli.ts blocklist remove <scope> <authorIdentity> --config ./luigi.config.json
node src/cli.ts authors list [--extension <id>] --config ./luigi.config.json
node src/cli.ts authors refresh <extension> <author> --config ./luigi.config.json
```

`connect` follows the extension's declared credential flow. A redirect flow
prints the authorization URL and completes on the admin callback of the
running service; a paste-token or paste-bot-token flow prints the flow's
label, hint, and registration URL before reading the token from standard
input. `disconnect` deletes the stored credential and stops polling that
account. With the service stopped, these commands exit non-zero and say the
service is not running.

`blocklist add`, `blocklist remove` and `blocklist list` manage the
per-channel account blocklist through the running service's authenticated admin
API. A scope is `<extensionId>:<channelKey>` (for example
`telegram:channel:-1001111` or `mastodon:mastodon:instance.example:123`) and an author
identity is the extension's canonical value (for example `telegram:520334623`).
`list` prints one `<scope> <authorIdentity>` line per entry in deterministic
order and says so when empty; add and remove print confirmations. Invalid input
or an API error exits non-zero with the problem named. Writes take effect for
the next poll without a restart and survive a service restart; see
[`docs/deployment.md`](docs/deployment.md#account-blocklist).

The account blocklist is the only author-level admission rule. Every public
interaction is allowed unless its author is listed in the interaction's channel
scope. Own posts remain subjects and never become source pages; non-public
refusal and Telegram direct-comment eligibility stay separate gates ahead of
the blocklist. The connected account's own author identity is an ordinary entry
managed through the same CLI, admin API and Blocklist tab forms. These commands
add or remove it:

```sh
# Mastodon: your own public replies, favourites and boosts on the default extension
node src/cli.ts blocklist add 'mastodon:mastodon:instance.example:123' 'mastodon:instance.example:123' --config ./luigi.config.json
# Telegram: the bot's own comments in one channel
node src/cli.ts blocklist add 'telegram:channel:-1001111' 'telegram:<bot user id>' --config ./luigi.config.json
# Telegram: your personal account's comments in that channel
node src/cli.ts blocklist add 'telegram:channel:-1001111' 'telegram:<personal user id>' --config ./luigi.config.json
```

Mastodon's stable author identity is `mastodon:<instance host>:<account.id>`.
The default extension's account-scoped channel scope is
`mastodon:mastodon:<instance host>:<account.id>`; an alias such as
`mastodon-work` uses its own extension id as the scope prefix
(`mastodon-work:mastodon:<instance host>:<account.id>`) with the same author
identity. One Mastodon entry covers the account's public self-interactions. On
Telegram the scope is per channel, `telegram:channel:<channelChatId>`, and the
connected identity is the bot (`telegram:<bot user id>`), a different author
from your personal account (`telegram:<personal user id>`). Add one entry per
channel for whichever identity you want to suppress.

No entries are seeded on upgrade, so own-authored public interactions propagate
by default until you add them. The blocklist is prospective: entries intended
to suppress future self-interactions should be added before the first poll,
because a later entry leaves already recorded interactions, source pages,
targets and deliveries untouched. Interactions refused in the past are not
backfilled, and Telegram updates already consumed are not replayed.

`authors list` reads the authors recorded for interactions that carry
an extension-supplied author native id, optionally filtered to one extension.
It prints one line per author in deterministic extension id then native id
order: `<extensionId> <authorNativeId> <authorIdentity>` followed by
`displayName="…"`, `handle="…"` and `profileUrl="…"` for whichever current
values exist. An empty list prints `no authors` (or
`no authors for <extension>` when filtered). It is a read-only client of the
running service's authenticated admin API.

Both author routes use the existing admin token or browser-cookie
authentication and return JSON. Missing or invalid authentication answers
`401` with `{"error":"unauthorized"}`. `GET <admin root>/api/authors` accepts
an optional `?extension=<id>` filter (the `extensionId` query name is also
accepted) and returns `{"count":N,"authors":[…]}` sorted by extension id and
author native id. Each entry contains the stable `id`, `extensionId`,
`authorNativeId` and `authorIdentity`; the current `displayName`, `handle`,
`profileUrl`, `avatarUrl` (each a string or `null`), `avatarVersion`;
`refresh`; and ISO-8601 `createdAt` and `updatedAt`. The `refresh` object is:

```json
{
  "state": "scheduled",
  "lastAttemptAt": null,
  "lastSuccessAt": null,
  "nextDueAt": "2026-01-02T00:00:00.000Z",
  "consecutiveFailures": 0,
  "lastError": null,
  "unavailableAt": null
}
```

Timestamps and absent failures are `null` as shown. `refresh.state` is
`unavailable` when the author is marked unavailable, otherwise `retrying`
while consecutive failures are recorded, `never` when it has neither a next
due time nor a successful refresh, and `scheduled` otherwise. `nextDueAt` is
the persisted next automatic refresh time; a cooling silo account can delay
the effective wake time beyond it.

`POST <admin root>/api/authors/refresh` takes the JSON body
`{"extensionId":"…","author":"…"}` with two non-empty strings. It runs one
manual refresh through the running service. Within that extension, `author`
matches the current stored name in this order: author native id, canonical
author identity, then the current stored handle. A stale handle matches
nothing. Unknown extension or author references answer `404` with
`{"error":"…"}`. A handle shared by several authors answers `409` with
`{"error":"…","candidates":[…]}`; candidates use the full author-entry shape
above and no lookup runs. Malformed JSON, missing or blank fields and other
invalid input answer `400` with `{"error":"…"}`. Only `POST` is accepted for
this route (`GET`, `HEAD`, `PUT` and `DELETE` answer `405`), and only `GET` and
`HEAD` are accepted for the listing.

Every resolved manual refresh answers `200` with
`ok`, `outcome`, `trigger` (`manual`), `extensionId`, `authorId`,
`authorNativeId`, `authorIdentity`, `updatedPages`, `profileChanged`,
`avatar`, `reason` (a string or `null`) and the refreshed `author` entry.
`updatedPages` counts live interaction snapshots whose profile text was
rewritten. `avatar` reports `outcome` (`enqueued`, `kept`, `cancelled`,
`discarded`, `none` or `skipped`) and, when relevant, `mode`, `jobId`,
`version` and `reason`. `outcome` is `updated` or `unchanged` with `ok:true`;
it is `unavailable`, `failed` or `rejected` with `ok:false` and a `reason`.
Domain failures therefore use the same `200` summary shape. Text profile
changes and a new avatar version reach every live page of the author without
staging Webmention redelivery; tombstoned pages keep their snapshots. A
successful refresh writes profile text and durably enqueues author-level
avatar work before returning; avatar download and upload continue in the
background.

`authors refresh <extension> <author> [--config <path>]` is a client of that
route. It prints one summary line. On `ok:true` the prefix is `refreshed` and
the exit status is `0`; on `ok:false` the prefix is `refresh failed`, the
summary includes `reason="…"`, and the exit status is `1`. A line has this
shape, with the optional avatar `mode` and `version` appended when reported:

```text
refreshed <extensionId> <authorNativeId> (<authorIdentity>) outcome=<outcome> updatedPages=<N> profileChanged=<true|false> avatar=outcome=<outcome>[:mode=<mode>][:version=<N>][ reason="<reason>"]
```

Resolution errors such as an unknown extension, unknown author or ambiguous
handle are written to stderr with no stdout summary and exit `1`; no silo
lookup is made. Invalid usage, a wrong admin token and an unreachable service
also exit `1` with the error on stderr. [`docs/deployment.md`](docs/deployment.md#authors)
has the operator-facing reference for these routes and commands.

### Local demonstration and logs

`npm run demo` runs the whole journey offline against fake applications: it
writes a temporary config and key, starts the real service, connects a fake
silo account through the CLI, publishes a fake interaction, polls it, serves
its permanent source page, delivers the Webmention through the real transport
to a fake own site, and checks the result in the local admin UI. It needs no
real credentials and no external network. Use
`npm run demo -- --keep-open` to leave the instance running for the printed
management link; `Ctrl+C` stops it and removes the temporary workspace.

`serve` writes every structured lifecycle log line to both stderr and a rotating
file under the data directory (`<dataDir>/logs/luigi-%DATE%.log` by default),
with one UTC ISO-8601 timestamped format:
`<timestamp> [<level>] <message> <json fields>`. Both destinations receive the
same line at the configured
`logging.level` (`info` by default; `debug` is available when selected). The
defaults rotate by calendar day and at 20 MiB per file, retain files for 14
days, and gzip rotated archives; the optional `logging` block overrides the
directory, file name, level, size ceiling, retention, and compression. Invalid
settings fail startup before listening, and an unusable log path fails startup
naming the resolved path. Startup reconciles older rotated files with
retention; live rotation and retention are handled by the logging transport.
Graceful shutdown flushes and closes the log transports. Other CLI commands
write only to the terminal and create no log files.

Each successful poll logs `poll finished` with its counts and delivery summary;
each delivery attempt logs its outcome, endpoint, status code, reason, error,
and retry time; source pages, targets, accounts, and interaction edits log their
state transitions and causes. Items that produce no Webmention or no targets
log their account, extension, silo item id, and reason.
[`docs/deployment.md`](docs/deployment.md#logs-and-diagnosis) documents all
logging settings, the file layout and rotation/retention behavior, failure
handling, and the operational events and fields operators use to diagnose
missing interactions.

### Syndication mappings

A syndication mapping pairs a copied post on a silo (`siloUrl`) with the
own-site post it syndicates (`ownSiteUrl`). Target computation uses the active
mappings, so a like or boost on a mapped copy becomes a Webmention to the
mapped own-site post even when the interaction itself links nowhere on your own
sites. A mapping whose `ownSiteUrl` is not on a configured own site is stored
but never becomes a target.

A manual import is a local JSON file, either an object with a `mappings` array
or a bare array of `{ "siloUrl": "...", "ownSiteUrl": "..." }` entries; both
URLs must be absolute `http(s)` URLs:

```json
{
  "mappings": [
    {
      "siloUrl": "https://mastodon.example/@you/123",
      "ownSiteUrl": "https://example.com/posts/hello/"
    }
  ]
}
```

`luigi import-mappings <file>` is a client of the running service: it sends the
batch over the authenticated local admin API, and the service writes the
mappings (and retargets existing interactions) in its one process. A malformed
file or entry is reported naming its position and field, and imports nothing.
Duplicate pairs within a batch or across repeated imports collapse to one
mapping per pair. A manually imported mapping and a discovered mapping for the
same pair are one record; when discovery stops seeing its link the discovered
claim is retracted and stops being used, while manual claims stay active and
existing records are kept.

### Discovery

The running service also fills the mapping store from the user's own sites. It
runs a discovery pass at startup and then every 15 minutes, in the same process.
For each configured own-site domain it fetches the identity page at
`https://<domain>/`, follows `rel="feed"` and feed-like `rel="alternate"` links
(HTML h-feeds, Atom, and RSS), and follows `rel="next"` entries or an HTTP
`Link` header to paginate a large feed. Each feed page is parsed on a worker
thread and processed before the next page is fetched.

Entries are ordered by update time, then publication time. A syndication link
on the feed copy (`u-syndication` or `<link rel="syndication">`) is used without
fetching the permalink; when the feed copy has none, the crawler fetches the
permalink and reads both its `rel="syndication"` links and its h-entry
`u-syndication` links. Examined permalinks and their readings are persisted: a
page found to have no syndication link is not fetched again while its feed entry
is unchanged, and a changed feed update stamp re-checks it. A removed link
retracts its discovered claim, a post that disappears from the feed is
re-checked, and existing mapping, interaction, source-page, and target rows
survive.

The admin home page reports the mapping count and the time of the last
discovery run. `<admin root>/mappings` lists the mapping rows and their manual
and discovered claims, and `GET <admin root>/api/mappings` exposes the same
state to an authenticated client.

## Credentials

`LUIGI_ENCRYPTION_KEY` is the single key silo credentials are encrypted with at
rest: 32 bytes written as 64 hexadecimal characters. Ciphertext is AES-256-GCM
with no key version; there is no keyring, second decryption key, or rotation
command.

A missing, malformed, or wrong-length key fails startup with a message naming
`LUIGI_ENCRYPTION_KEY`. Changing the key makes existing stored credentials
undecryptable: the affected accounts stop polling and report that their
credential must be entered again. Re-running the connect command for an account
stores fresh ciphertext under the current key.

## Where things live

| Path | What it is |
| --- | --- |
| `src/extension/` | The extension contract and its registry: what a silo implements |
| `src/repository/` | The asynchronous persistence interface, and the in-memory implementation |
| `src/core/` | The pipeline: interaction types, own sites, targets, source pages, delivery policy, credential encryption |
| `src/crawler/` | The h-feed/Atom/RSS discovery crawler, its worker-thread parser, and negative-result handling |
| `src/delivery/` | The transport contract, the delivery state machine, the no-op transport |
| `src/scheduling/` | The poll cadence: the interval policy, and when each account is next asked |
| `src/config/` | The hand-written JSON configuration validator and loader |
| `src/service/` | The single running process: lock, store, listener, poll loop, and delivery loop |
| `src/http/` | The HTTP listener and source-page/admin routes |
| `src/cli.ts` | The `luigi` command, starting with `serve` |
| `src/fixtures/` | The fake, reference, and hostile extensions, the walkthrough harness, and test doubles |
| `src/demo/local-demo.ts` | The repeatable offline journey behind `npm run demo` |
| `luigi.config.example.json` | The complete hand-written configuration sample |
| `docs/deployment.md` | Fresh-machine setup, proxy boundary, logs, demo, and upgrade notes |
| `docs/reverse-proxy/` | Caddy and nginx samples for root and subdirectory hosting that forward only the source-page prefix to the configured listener |
| `docs/extension-author-guide.md` | How to add an application through the extension interface |
