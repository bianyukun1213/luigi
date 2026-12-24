# Deploying and running `luigi`

`luigi` runs as one long-running process for one person. It owns the HTTP
listener, the SQLite store, account polling, discovery, and Webmention
delivery. There is no signup, login, or user record. Node.js 24 or later is the
only runtime prerequisite; SQLite is embedded, so no database server is needed.

This guide covers installation, configuration, deployment, and day-to-day
operation. Field-level Admin API shapes are in the generated
[Admin JSON API reference](../contracts/admin-json-api/generated/reference.md).

## From an empty directory to a running instance

The procedure uses the repository as the working directory and the documented
default config path.

1. Install the runtime dependencies from the checked-out source tree:

   ```sh
   npm ci
   ```

2. Create the configuration file from the starter sample:

   ```sh
   cp luigi.config.example.json luigi.config.json
   ```

   Set the real public base (origin and optional subdirectory), own-site
   domains, data directory, listener address, and the extension blocks you
   use; the [configuration reference](#configuration-reference) explains every
   setting. The file holds no secrets. If you do not run an extension, set its
   `enabled` field to `false` and keep its block; see
   [Enabling and disabling extensions](#enabling-and-disabling-extensions).
   The default config path is `./luigi.config.json`; pass `--config <path>` (or
   `-c <path>`) to `serve` and to every client command to use another file.

3. Generate the two `luigi` secrets separately. This prints 32 random bytes as
   64 hex characters for `LUIGI_ENCRYPTION_KEY`, and a 48-character token for
   `LUIGI_ADMIN_TOKEN`:

   ```sh
   node -p "require('node:crypto').randomBytes(32).toString('hex')"
   node -p "require('node:crypto').randomBytes(24).toString('hex')"
   ```

   Put both in the process environment of `serve` and every CLI client command.
   In a POSIX shell:
   `export LUIGI_ENCRYPTION_KEY=<64 hex characters>` and
   `export LUIGI_ADMIN_TOKEN=<48-character token>`. In PowerShell:
   `$env:LUIGI_ENCRYPTION_KEY = "<64 hex characters>"` and
   `$env:LUIGI_ADMIN_TOKEN = "<48-character token>"`. Extension credentials and
   avatar storage keys are covered under
   [Deployment secrets and environment variables](#deployment-secrets-and-environment-variables).

4. Start the single service process:

   ```sh
   node src/cli.ts serve --config ./luigi.config.json
   ```

   `serve` validates the configuration, takes an exclusive lock on `dataDir`,
   and prints `luigi listening on http://127.0.0.1:8731`. A relative `dataDir`
   resolves against the config file's directory. A second process on the same
   `dataDir` exits non-zero. Configuration, including
   `extensions.<id>.enabled`, is read once at startup; changes take effect on
   the next start.

5. In another terminal, with the service running, print the management link:

   ```sh
   node src/cli.ts link --config ./luigi.config.json
   ```

   `link` reads `listen` and `LUIGI_ADMIN_TOKEN`, confirms the service is
   reachable, and prints a link such as
   `http://127.0.0.1:8731/admin?token=…` (or
   `http://127.0.0.1:8731/luigi/admin?token=…` when `publicUrl` is
   `https://example.com/luigi`). A wildcard bind prints the loopback address a
   local client can use. Client commands exit non-zero and name the service
   when it is stopped.

   `luigi --help` lists the core commands plus those contributed by enabled
   extensions, and `luigi <command> --help` (also `help <command>` or
   `<command> help [subcommand]`) shows a command's usage, arguments, and
   options, including the global `--config`/`-c`. Help reads the configuration
   named by `--config`. When that configuration is invalid, help aimed at a
   core command still prints that command's own help. `--help`/`-h` for a
   hidden extension command or an unknown top-level token, and `help`,
   `help <extension>` or `<extension> help [subcommand]` aimed at an extension
   command, print the core root help with a note and exit 0. `help <unknown
   target>` follows Commander's existing error path. Executing a concrete
   built-in extension command with an invalid configuration reports the
   configuration error; an unknown command, including a configured alias whose
   id cannot be read, exits non-zero as an unknown command. Executing a command
   with invalid usage exits non-zero.

6. Connect an account from the terminal while the service is running; see
   [Connecting accounts](#connecting-accounts).

7. Put the reverse proxy in front of the configured listener using a sample
   under [`docs/reverse-proxy/`](reverse-proxy/); see
   [Reverse proxy and admin boundary](#reverse-proxy-and-admin-boundary).

## Connecting accounts

```sh
node src/cli.ts connect <extension> --config ./luigi.config.json
node src/cli.ts disconnect <account-id-or-identity> --config ./luigi.config.json
```

`disconnect` deletes the stored credential and stops polling. The built-in
extensions are `mastodon` and `telegram`. A redirect extension prints an
authorization URL and completes on the admin callback; a paste-token or
paste-bot-token extension prints its label, hint, and registration URL before
reading the credential from standard input.

### Mastodon

Register an OAuth application by hand on the account's instance with read-only
scopes and the redirect URI
`http://<management host><publicUrl path>/admin/oauth/callback`. Use the LAN
address from `listen` as the management host, or loopback for a wildcard
listen. For the default loopback listener on a root deployment, that is
`http://127.0.0.1:8731/admin/oauth/callback`. Put the instance origin and
client id under `extensions.mastodon`, set `LUIGI_MASTODON_CLIENT_SECRET`, and
run `node src/cli.ts connect mastodon --config ./luigi.config.json`.

Additional Mastodon instances use alias ids beginning with `mastodon-`, such
as `mastodon-work`. Each alias has its own credential, schedule, switch, and
derived secret variable, for example `LUIGI_MASTODON_WORK_CLIENT_SECRET`.

### Telegram

Create a bot with [@BotFather](https://t.me/BotFather), add it to the broadcast
channel and its linked discussion group, and make it an **administrator in
both**. Then run:

```sh
node src/cli.ts connect telegram --config ./luigi.config.json
```

The flow prints the bot's group membership and administrator requirements
before prompting for the bot token. Configure the bot's localized replies and
command menu under `extensions.telegram.commandMessages`; set
`extensions.telegram.apiBaseUrl` for a self-hosted Bot API server. See
[Telegram private-chat commands](#telegram-private-chat-commands).

## Configuration reference

[`luigi.config.example.json`](../luigi.config.example.json) is the starter
hand-written sample; the table below covers optional settings too. All
top-level settings are read once at startup.

| Setting | Required | Purpose and accepted value |
| --- | --- | --- |
| `ownSites` | Yes | Non-empty array of the site owner's own domains. A bare domain or an `http(s)` URL on it both name the domain. Entries are lowercased with a trailing dot removed; matching is exact at the URL hostname, so subdomains stay outside the set. Own sites come from this list. |
| `dataDir` | Yes | Non-empty directory path holding the SQLite database. A relative path resolves against the config file's directory. It is created if absent. One process at a time may hold this directory. |
| `listen` | Yes | `host:port` for the single HTTP listener. Any host name or IP literal is accepted, including loopback, LAN, public addresses, and the wildcard `0.0.0.0` / `::`. Port `0` asks the operating system for a free port. |
| `publicUrl` | Yes | Absolute `http(s)` base used to build permanent source-page URLs: `<publicUrl>/i/<opaqueId>`. It may include a subdirectory, for example `https://example.com/luigi`. Trailing slashes are removed; the pathname also prefixes the admin root as `<pathname>/admin`. Query strings, fragments, credentials, or a raw semicolon in the pathname fail startup naming `publicUrl`; write a semicolon as `%3B`. |
| `outboundProxy` | No | Absolute `http://` origin of an HTTP proxy, for example `http://proxy:7890` or `http://[::1]:7890`. Omit it or set it to `null` for direct connections. Port defaults to `80`. Credentials, a path, query, fragment, another scheme, and port `0` fail startup naming `outboundProxy`. |
| `extensions` | Yes | JSON object keyed by extension id. Every known extension block accepts `enabled`, a real boolean defaulting to `true`; see [Enabling and disabling extensions](#enabling-and-disabling-extensions). `mastodon` and configured `mastodon-<name>` aliases read `instanceUrl` and `clientId`; the application client secret comes from the environment only while the extension is enabled. An enabled `telegram` requires `commandMessages` with the required `default` block and any optional two-letter language blocks, even when no Telegram account is connected, and also reads optional `apiBaseUrl` (default `https://api.telegram.org`). A disabled Telegram needs no `commandMessages`. Configuration keys decide which extensions exist; unknown keys stay ignored. |
| `avatarStorage` | No | Optional S3-compatible store for immutable, content-addressed avatars. `endpoint`, `bucket`, and `publicBaseUrl` are required; `region` defaults to `auto`, `keyPrefix` to `avatars/`, and `forcePathStyle` to `false`. Credentials come from `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, with optional `AWS_SESSION_TOKEN`. Omit the block to disable avatar work while profile text still renders. |
| `logging` | No | Optional object controlling the `serve` log files. Every field is optional; see [Logs and diagnosis](#logs-and-diagnosis). |

Invalid JSON, a missing required setting, an empty `ownSites`, malformed
`listen` syntax, or an invalid `publicUrl`, `dataDir`, `outboundProxy`, or
`logging` field fails startup with an error naming the config file or the
setting path to fix. A config change takes effect on the next start.

### Enabling and disabling extensions

`extensions.<id>.enabled` is a real boolean that defaults to `true`. It applies
uniformly to `mastodon`, every configured `mastodon-*` alias and `telegram`.
Each Mastodon alias is an independent extension with its own switch,
credential, schedule and `LUIGI_<ID>_CLIENT_SECRET` variable. An invalid
`enabled` value fails startup naming `extensions.<id>.enabled`.

Enablement is read once at startup. There is no runtime toggle, admin API
field, or persisted setting; changing the switch takes effect on the next
start. Configuration keys still decide which extensions exist: `enabled` only
removes an extension from the startup registry and never creates one from an
unknown key. Unknown extension keys and their fields stay ignored. `enabled`
belongs to configuration and the registry factory and never reaches an
extension's own options.

Validation and deployment secrets apply to enabled extensions only. A disabled
Telegram needs no `commandMessages`, and a disabled Mastodon id needs no
`LUIGI_<ID>_CLIENT_SECRET`. Its other settings stay in the configuration file
unchanged.

A disabled extension is absent from `/api/extensions`; its connect and OAuth
entry points, lookups, admin tab, page, JSON routes and browser modules answer
as unknown (404), and its CLI command and help entry are absent. It performs no
silo-side work: polling, source-page and author refresh, avatar retrieval,
extension-owned external registrations, history import, connect, OAuth, and
manual extension-backed actions are skipped or refused. A request already in
flight may finish; nothing new starts.

Disabling makes no cleanup request to the silo, so external state such as
Telegram command menus stays in place and reconciles on the next enabled
start. Stored records are retained: accounts, encrypted credentials, cursors,
authors, interactions, source pages, targets, registration ledger rows, avatar
jobs, and blocklist entries. Core-owned work continues: stored source pages
stay served, recorded Webmentions stay queued and are delivered, own-site
discovery runs, and the core admin pages keep showing the extension's existing
records. Existing blocklist entries for a disabled extension stay listed,
removable and effective for existing data; adding a new entry under its scope
is refused. On a later enabled start, overdue `nextPollAt` values are
immediately due, the extension records loss windows by its own rules,
registrations reconcile from the retained ledger and retained avatar jobs
resume.

## Deployment secrets and environment variables

Secrets are read only from the process environment; the JSON configuration
holds the non-secret structure above.

| Environment variable | Required when | Purpose |
| --- | --- | --- |
| `LUIGI_ADMIN_TOKEN` | Always, for `serve` and every CLI client | Management token. The CLI sends it as `Authorization: Bearer`; the browser exchanges `<admin root>?token=…` for an `HttpOnly`, `SameSite=Strict` admin cookie scoped to the admin root. |
| `LUIGI_ENCRYPTION_KEY` | Always, for `serve` | The single AES-256-GCM key, exactly 64 hexadecimal characters (32 bytes), that encrypts stored silo-account credentials. |
| `LUIGI_MASTODON_CLIENT_SECRET` | `serve` with the `extensions.mastodon` block present and enabled | OAuth application client secret for that Mastodon extension. Not required when `enabled` is `false`. |
| `LUIGI_<EXTENSION_ID>_CLIENT_SECRET` | `serve` with an enabled alias block such as `extensions.mastodon-work` present | OAuth application client secret for the alias. The extension id is uppercased and every character outside `A`–`Z` and `0`–`9` becomes `_`, so `mastodon-work` reads `LUIGI_MASTODON_WORK_CLIENT_SECRET`. A disabled alias needs no secret. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `avatarStorage` is present | S3-compatible storage credentials for avatar uploads. |
| `AWS_SESSION_TOKEN` | Optional with avatar storage | Temporary session token for the storage credentials. |

The environment is read at startup together with the configuration file; a
change takes effect on the next start. A required variable that is missing or
blank fails startup (or the CLI command that reads it) naming that variable,
and values never appear in errors or logs. A JSON `adminToken` or
`clientSecret` field is ignored like any other unknown field.

Silo account credentials issued by `luigi connect` (a Mastodon access token or
a Telegram bot token) are stored encrypted in SQLite under
`LUIGI_ENCRYPTION_KEY`. Changing that key makes existing accounts report that
their credential must be entered again and stop polling; re-run `connect` for
each affected account to store fresh ciphertext under the new key. Reconnecting
clears the credential fault and resets the account's schedule so it polls
promptly.

## Telegram command messages

Every configuration with an enabled Telegram carries
`extensions.telegram.commandMessages` with a required `default` block, even when
no Telegram account is connected. A disabled Telegram needs no
`commandMessages`. Add
optional dedicated blocks keyed by two-letter lowercase ISO 639-1 codes such as
`en`, `zh`, or `ru`. Each block contains four `menuDescriptions`
(`webmentionOff`, `webmentionOn`, `webmentionStatus`, `help`), `helpText`, and
six `replies` (`webmentionDisabled`, `webmentionAlreadyDisabled`,
`webmentionEnabled`, `webmentionAlreadyEnabled`, `webmentionStatusDisabled`,
`webmentionStatusEnabled`). The starter sample has complete blocks.

Commands stay `/webmention_off`, `/webmention_on`, `/webmention_status`, and
`/help` in every language. Replies and menus use the block matching the
sender's Telegram `from.language_code` primary subtag (`zh-hans` uses `zh`),
falling back to `default`. The old singular `menuDescription` field is
rejected. Missing, partial, blank, wrongly typed, unknown, or overlong values
fail startup naming the complete setting path, for example
`extensions.telegram.commandMessages.zh.menuDescriptions.webmentionOn`.

Telegram clients send `/start` when a user first opens the bot. Luigi
recognizes `/start` as a hidden command and keeps it out of the menu: it
replies with the same selected block's `helpText` as `/help` and ignores any
trailing text, such as a deep-link payload. The menu still lists the four
commands above, `/start` adds no configuration field, and `/help` still
requires a single command token.

For each connected bot, luigi registers the private-chat commands through
`setMyCommands` at startup and after connect, reconnect, or token replacement.
Changing text or adding or removing a language takes effect after restart.
While Telegram is disabled, no registration or cleanup request is made:
existing Telegram command menus stay in place and reconcile on the next
enabled start.

## Outbound proxy for silo traffic

Set `outboundProxy` when the service must reach Mastodon or Telegram through an
HTTP proxy, such as a proxy sidecar on the same internal Docker network:

```json
{
  "outboundProxy": "http://proxy:7890"
}
```

The value is the proxy's `http://` origin (port defaults to 80). The service
opens one CONNECT tunnel per extension request, so the proxy must accept CONNECT
to the silo host and port. Mastodon API calls, OAuth code exchange, Telegram Bot
API calls, and configured avatar uploads use the proxy. Webmention endpoint
discovery and delivery, and the own-site discovery crawler, use direct
connections.

The proxy resolves silo hostnames, and HTTPS to the silo stays end to end.
Proxies are trusted operator infrastructure, so restrict them to the internal
network. The proxy must reach the Mastodon instance, `api.telegram.org` (or the
configured Bot API base), and the configured `avatarStorage.endpoint`. The
user's browser also needs a route to the Mastodon instance for the
authorization page.

## Avatar storage (optional)

Set `avatarStorage` to upload author avatars to an S3-compatible store. Omit
the block to skip all avatar work; profile text still renders.

```json
{
  "avatarStorage": {
    "endpoint": "https://<accountid>.r2.cloudflarestorage.com",
    "bucket": "luigi-avatars",
    "region": "auto",
    "keyPrefix": "avatars/",
    "forcePathStyle": false,
    "publicBaseUrl": "https://cdn.example.com"
  }
}
```

- `endpoint` is the absolute HTTP(S) upload endpoint; `bucket` is a non-empty
  bucket name without whitespace, slashes, or `..`. Set `forcePathStyle` to
  `true` for endpoints such as MinIO that expect `/bucket/key` paths.
- `publicBaseUrl` is the public origin and optional path used in rendered
  avatar URLs. Uploads go to `endpoint` while pages use `publicBaseUrl`, so the
  public cache host can differ from the upload host.
- The bucket must be publicly readable, or fronted by a cache configured to
  fetch from the bucket origin. luigi only sends single-object `PUT` requests:
  it does not create buckets, list objects, delete old avatars, or manage cache
  rules. Objects are content-addressed and immutable, so old avatars can stay
  in place.
- JPEG, PNG, WebP, and GIF files of at most 1 MiB are accepted. Other content
  is discarded for that observation.
- No connectivity probe runs at startup. A storage outage leaves polling and
  page serving running; avatar work retries in the background from five seconds
  up to thirty minutes.

## Reverse proxy and admin boundary

The service binds the configured listener. The deployment's firewall, security
group, or container network must restrict the port to the networks that should
reach it.

The intended public face is a deployment-provided reverse proxy that forwards
**only** the source-page prefix to the listener: `/i/` for a root deployment and
`<subdirectory>/i/` when `publicUrl` has a path. Source pages are public because
a Webmention receiver fetches `<publicUrl>/i/<opaqueId>` to verify a mention.
Every admin route, including the browser UI and JSON API, lives under the
configured base path plus `/admin`: `/admin` for a root deployment or
`/luigi/admin` for `publicUrl = https://example.com/luigi`.

The reverse proxy controls only requests sent to it. A loopback `listen` keeps
the admin surface on the machine running `luigi`. Any other listener also
serves the admin routes wherever that address is reachable, guarded by
`LUIGI_ADMIN_TOKEN`; keep admin paths out of the public proxy and limit who can
reach the listener port. The admin token and cookie cross a non-loopback
network over plain HTTP, so restrict that traffic to a trusted or isolated
network.

Samples live in [`docs/reverse-proxy/`](reverse-proxy/):

- [`Caddyfile.example`](reverse-proxy/Caddyfile.example) and
  [`nginx.conf.example`](reverse-proxy/nginx.conf.example) forward only `/i/`
  to `127.0.0.1:8731` and answer everything else with `404`.
- [`Caddyfile.subpath.example`](reverse-proxy/Caddyfile.subpath.example) and
  [`nginx.conf.subpath.example`](reverse-proxy/nginx.conf.subpath.example) are
  the matching layouts for `publicUrl = https://example.com/luigi`, forwarding
  only `/luigi/i/*`.

Keep the boundary when adapting a proxy. When the public host already serves a
site, keep its existing routes and add only the source-page location for
`luigi`.

When the reverse proxy runs on another internal host or container, bind a LAN
address or wildcard and point only the source location at it:

```json
{
  "listen": "192.168.1.10:8731",
  "publicUrl": "https://example.com/luigi"
}
```

Change the sample's upstream to the listener address, for example
`reverse_proxy 192.168.1.10:8731` in Caddy or
`proxy_pass http://192.168.1.10:8731;` in nginx. Both keep matching only
`/luigi/i/*`. With `listen` set to `0.0.0.0:8731` or `[::]:8731` inside an
isolated container network, keep that port off the public interface.

### Hosting under a subdirectory

Set `publicUrl` to the subdirectory's public URL, with the same scheme, host,
port, and path the reverse proxy serves:

```json
{
  "listen": "127.0.0.1:8731",
  "publicUrl": "https://example.com/luigi"
}
```

Source pages are then generated and delivered as
`https://example.com/luigi/i/<opaqueId>`. The service accepts source requests
at `/luigi/i/<opaqueId>` and at the internal `/i/<opaqueId>` route, so a proxy
may preserve the prefix or strip it before forwarding.

With the example `listen`, the admin root is
`http://127.0.0.1:8731/luigi/admin` and the OAuth callback is
`http://127.0.0.1:8731/luigi/admin/oauth/callback`. `luigi link` prints the
correct management address for the bind. Admin pages, client modules,
redirects, and the JSON API keep the `/luigi` prefix; the unprefixed `/admin`
answers `404`. The admin cookie uses `Path=/luigi/admin`.

## Admin UI and day-to-day operations

The link printed by `luigi link` opens the admin web UI on the configured
listener. Its core tabs are Accounts, Interactions, Authors, Blocklist,
Mappings, Tasks, and Own sites. A registered extension can contribute its own
admin pages; Telegram contributes **History import** after Interactions.

- **Accounts** shows each silo account's identity, poll and delivery facts,
  current interval, and disabled, credential, or loss-window state. Connect
  pasted credentials and redirect flows there. Disconnect deletes the stored
  credential and stops polling while history and loss-window data stay.
- **Interactions** lists recorded interactions and targets, the
  examined-without-a-Webmention window, and resend controls. A detail view
  offers `Resend` for `failed` and `error` targets and `Re-send anyway` for
  `sent` targets whose receiver failed verification; `skipped` and `unsent`
  targets cannot be resent. It also offers the
  [operator tombstone](#source-pages-and-operator-tombstone).
- **Authors** lists recorded authors with their profile, avatar, and refresh
  state, and offers Refresh on every row.
- **Blocklist** lists, filters, adds, and removes channel and extension-wide
  entries.
- **Mappings** lists mappings and imports pasted or locally chosen JSON.
- **Tasks** shows enabled, running, or queued state, next check, last times,
  results, and errors. `Run now` triggers a pass; `Force full run` is offered
  only where the task supports it.
- **Own sites** is read-only. Change `ownSites` in the configuration file and
  restart.
- **History import** previews a Telegram history bundle for a connected
  Telegram account and commits it after explicit confirmation. It exists while
  Telegram is enabled; see [Telegram history import](#telegram-history-import).

Browser pages call the same RESTful Admin JSON API under `<admin root>/api/*`
as the CLI. Each extension owns its admin JSON routes under
`<admin root>/api/<extensionId>/*`; Telegram's history import operations live
at `/api/telegram/imports`. The core applies the same admin authentication,
request validation, and response serialization to core and extension routes.
A `401` shows a session-expired notice pointing to `luigi link`; browser
modules never read or store the management token. The generated
[Admin JSON API reference](../contracts/admin-json-api/generated/reference.md)
documents every route.

## Account blocklist

Each blocklist entry pairs one **scope** with one exact canonical **author
identity**. A channel scope is `<extensionId>:<channelKey>`; Telegram channel
keys come from the subject channel post's chat id, such as
`telegram:channel:-1001111`. Mastodon has no channels and uses the account
scope `mastodon:mastodon:<instance host>:<account id>` (aliased extensions use
their own prefix). Telegram also accepts the extension-wide scope `telegram:*`,
which covers every tracked Telegram channel including ones added later.
Wildcard scopes for other extensions are rejected.

Author identities are exact and case-sensitive:

- Telegram: `telegram:private:<user id>`, `telegram:group:<dialog id>`,
  `telegram:supergroup:<dialog id>`, or `telegram:channel:<dialog id>`.
- Mastodon: `mastodon:<instance host>:<account id>`.

Manage entries on the Blocklist page or with the CLI while the service runs:

```sh
node src/cli.ts blocklist add 'telegram:channel:-1001111' 'telegram:private:520334623' --config ./luigi.config.json
node src/cli.ts blocklist add 'telegram:*' 'telegram:private:520334623' --config ./luigi.config.json
node src/cli.ts blocklist list [scope] --config ./luigi.config.json
node src/cli.ts blocklist remove 'telegram:*' 'telegram:private:520334623' --config ./luigi.config.json
```

Changes apply to subsequent observations immediately, with no restart. Blocking
is prospective: existing interactions, source pages, targets, and deliveries
stay as they are. Removing an entry admits later observations and backfills
nothing. No entries are seeded; to suppress your own future self-interactions,
add your author identity before the first poll. Entries survive disconnecting,
reconnecting, or replacing an account. Existing entries for a disabled
extension stay listed, removable and effective for existing data; adding a new
entry under its scope is refused until the extension is enabled again.

## Telegram private-chat commands

An author can send `/webmention_off` or tap its menu entry in a newly sent,
non-forwarded private message to turn off Webmentions for their own future
Telegram comments. `/webmention_on` restores them. `/webmention_off` adds the
extension-wide `telegram:*` entry; `/webmention_on` removes that entry together
with the same author's per-channel Telegram entries. `/webmention_status` and
`/help` only read state. The hidden `/start` command replies with the same
help text as `/help` and ignores any trailing text, such as a deep-link
payload. Other private text, forwarded messages, group messages, and the old
two-token `/webmention` forms are ignored by these commands.

Commands stay English in every language; menu descriptions, help, and replies
come from the configured language block selected by the sender's Telegram
language tag, falling back to `default`.

## Scheduled tasks

The service runs five recurring passes: account polling, Webmention delivery,
own-site discovery, author refresh, and avatar work. The Tasks page shows each
pass's state and result. A `Run now` pass returns before it finishes, and the
page polls while any task is running or queued.

## Syndication mappings

A syndication mapping pairs a silo copy (`siloCopyUrl`) with the own-site post
it syndicates (`ownSiteUrl`). Active mappings let likes, boosts, or comments on
a mapped copy become Webmentions to the mapped own-site post even when the
interaction links nowhere on your own sites. A mapping whose `ownSiteUrl` is
outside the configured own sites is stored but never becomes a target.

Import mappings on the Mappings page or with the CLI:

```sh
luigi mappings import ./mappings.json --config ./luigi.config.json
```

The file is JSON: either an object with a `mappings` array or a bare array of
mapping entries, both URLs absolute `http(s)` URLs. Validation names the
position and field of a bad entry, and the whole batch imports only when valid.
Duplicate pairs collapse to one mapping. See the
[generated API reference](../contracts/admin-json-api/generated/reference.md).

Discovery fills the mapping store automatically from the configured own sites.
It runs at startup and every 15 minutes, reads the site's feeds (HTML h-feed,
Atom, RSS), and follows `u-syndication` or `rel="syndication"` links. A
removed link retracts the discovered claim; manual mappings stay active.

## Telegram history import

luigi can import direct comments from before the bot was polling from a
versioned `telegram-history-bundle/v2` ZIP produced by the separate
[telegram-history-exporter](../tools/telegram-history-exporter/README.md).
That README covers building the exporter, its Telegram application credentials,
login and sessions, and exporting a chosen channel. The exporter account is
separate from the connected Telegram bot; luigi never performs an MTProto user
login. Telegram Desktop JSON exports are unsupported input.

The luigi-side workflow is:

1. Connect the Telegram bot that polls the channel and its linked discussion
   group. Import binds to an existing connected Telegram account.
2. Export a complete snapshot of the channel's history with the exporter, for
   example `telegram-history-exporter export --channel @username --output bundle.zip`.
3. Preview and confirm the bundle from the **History import** admin page, or
   from the CLI:

   ```sh
   luigi telegram import bundle.zip --account <siloAccountId> --config ./luigi.config.json
   luigi telegram import bundle.zip --yes --config ./luigi.config.json
   ```

   The `telegram` command belongs to the Telegram extension and is available
   only while it is enabled. With one connected Telegram account, that account
   is selected by default; with several, the admin page requires a selection
   and the CLI requires `--account`. The CLI prints the preview and asks
   `Commit this Telegram history import? [y/N]`; `--yes` skips the prompt.
   Cancelling prints `telegram history import cancelled` and exits 0.

The preview lives in process memory for ten minutes and is one-shot. It runs
the import decisions without writing and reports the outcomes for the state at
creation time. Commit re-runs those same decisions against current state:
missing interactions are created, existing interactions can be updated, and an
unchanged repeated import does nothing. Edits update the stored body, links and
presentation, add targets for new own-site links and re-notify existing targets;
profile fields follow the import preservation rules. Import leaves the polling
cursor, last-polled time, and loss windows unchanged; absence from a bundle
never means deletion or a tombstone, and an operator tombstone is never
resurrected. The blocklist applies to new observations; existing interactions
bypass it under the ordinary observation rules. The preview and commit share
one summary shape: `outcomes` reports new, updated, unchanged, ignored,
not-public and blocklisted refusals, silo posts, source pages, targets and
requeued targets; `bundle` reports snapshot facts that can overlap those counts.

The bundle must be a complete visible snapshot of its declared range and pass
all validation. Limits are 64 MiB compressed request, 64 MiB uncompressed
manifest, 64 MiB total avatar bytes, 1 MiB per avatar, and 10,000 entries.
Malformed, incomplete, inconsistent, or unsafe bundles are rejected without a
write.

## Source pages and operator tombstone

Source pages are served from the configured listener at `/i/<opaqueId>` and at
`<subdirectory>/i/<opaqueId>` without a token. An interaction gets its page
when its first own-site target is created; the URL is permanent. Pages are
answered from the stored snapshot, and a GET or HEAD may enqueue a background
refresh when none is pending. At most two refreshes run at once. Edits update
the page and re-notify its targets; a silo deletion turns the page into a `410`
tombstone and re-notifies them.

An interaction detail page with a live source page offers
`Tombstone source page`. Its inline confirmation names the public `410`
response and the number of historical targets that will be re-notified.
Confirming queues every historical target with endpoint rediscovery and
triggers normal delivery; repeating it changes nothing.
An operator tombstone is terminal for later poll observations, edits, history
imports, refreshes, and target recalculations: those skip the interaction and
leave its page and targets alone. Target retries and manual resends still
follow ordinary delivery rules while the page stays `410`. There is no tombstone
CLI command, restore, or bulk action.

## Logs and diagnosis

`serve` writes every operational log line to both standard error and a rotating
file, in the form
`<UTC ISO-8601 timestamp> [<level>] <message> <json fields>` (the structured
object appears only when the event carries data). Credentials and the management
token are sanitized before logging. To ship logs externally, capture stderr or
read the configured log directory; no remote transport is built in.

`logging` is optional and every field is optional:

| Field | Default | Accepted value |
| --- | --- | --- |
| `directory` | `<dataDir>/logs` | Non-empty path. Relative values resolve against the config file's directory. |
| `fileName` | `luigi-%DATE%.log` | Plain file name containing `%DATE%`, which expands to the local date `YYYY-MM-DD`. |
| `level` | `info` | `debug`, `info`, `warn`, or `error`. |
| `maxSize` | `20m` | Positive size with a `k`, `m`, or `g` suffix, such as `20m`. |
| `maxFiles` | `14d` | Positive count such as `5`, or day count such as `14d`. |
| `zippedArchive` | `true` | Boolean. `true` gzips rotated archives; `false` keeps them plain. |

The active log file is plain text and appended to on restart. With
`zippedArchive: true`, rotated archives become `.gz` files and the plain
originals are removed; older matching rotated files left by an earlier run are
reconciled with the same retention policy at startup. Invalid logging values
fail startup naming the setting path (for example `logging.maxSize`) before
any directory or file is created; a directory or file that cannot be opened
fails `serve` naming the resolved path. Settings are read once at startup.

## Local demonstration

The full journey runs offline against fake applications on loopback with no
real credentials:

```sh
npm run demo
```

The demo creates a temporary workspace and config, starts the real service,
connects a fake silo account, publishes a like, serves its source page,
delivers the Webmention to a local fake own site, confirms the result in the
admin UI, then stops the service and removes the workspace. To inspect it in a
browser, leave it running:

```sh
npm run demo -- --keep-open
```

Open the printed loopback management link. Press `Ctrl+C` to stop.

## Data lifetime

Schema version 19 is the current schema baseline. A fresh data directory is
initialized directly at version 19. Any database at version 18 or older, and
any newer database, is refused without modification. There is no upgrade path
from pre-19 data: stop the service, delete the data directory, start again, and
reconnect the silo accounts. Keep `LUIGI_ENCRYPTION_KEY` if you keep a copy of
the data directory; the same key is required to read stored account
credentials.

From version 19 onward, every schema change increments the version and ships
an explicit forward migration, applied inside a transaction at startup. See the
[ADR-0040](adr/0040-silo-account-identity-and-schema-baseline-19.md).
