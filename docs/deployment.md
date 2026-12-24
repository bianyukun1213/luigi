# Deploying and running `luigi`

`luigi` is a single long-running service for one person. Node.js 24 or later is
the only runtime prerequisite; SQLite is embedded, so no database server is
needed.

This guide covers installation, configuration, deployment, and the operational
details needed to keep an instance running.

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

   `serve` prints `luigi listening on http://127.0.0.1:8731`. Run one process
   per `dataDir`; a second process there exits non-zero. A relative `dataDir`
   resolves against the config file's directory. Configuration, including
   `extensions.<id>.enabled`, is read at startup, so restart after editing the
   file.

5. In another terminal, with the service running, print the management link:

   ```sh
   node src/cli.ts link --config ./luigi.config.json
   ```

   `link` prints a link such as `http://127.0.0.1:8731/admin?token=…`, or
   `http://127.0.0.1:8731/luigi/admin?token=…` when `publicUrl` is
   `https://example.com/luigi`. Use `luigi --help` for the command list and
   `luigi <command> --help` for a command's usage, arguments, and options,
   including the global `--config`/`-c`.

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

`connect` follows the extension's credential flow; `disconnect` deletes the
stored credential and stops polling. The built-in extensions are `mastodon`
and `telegram`.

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

Configure the bot's localized replies and command menu under
`extensions.telegram.commandMessages`; set `extensions.telegram.apiBaseUrl` for
a self-hosted Bot API server. See
[Telegram command messages](#telegram-command-messages).

## Configuration reference

[`luigi.config.example.json`](../luigi.config.example.json) is the starter
hand-written sample; the table below covers optional settings too. All
top-level settings are read once at startup.

| Setting | Required | Purpose and accepted value |
| --- | --- | --- |
| `ownSites` | Yes | Non-empty array of the site owner's own domains, each a bare domain or an `http(s)` URL on it. Matching uses the exact URL hostname, so subdomains stay outside the set. |
| `dataDir` | Yes | Non-empty directory path holding the SQLite database. A relative path resolves against the config file's directory. It is created if absent. |
| `listen` | Yes | `host:port` for the single HTTP listener. Any host name or IP literal is accepted, including loopback, LAN, public addresses, and the wildcard `0.0.0.0` / `::`. Port `0` asks the operating system for a free port. |
| `publicUrl` | Yes | Absolute `http(s)` base used to build permanent source-page URLs: `<publicUrl>/i/<opaqueId>`. It may include a subdirectory, for example `https://example.com/luigi`; the pathname also prefixes the admin root as `<pathname>/admin`. Trailing slashes are removed. Query strings, fragments, and credentials are invalid. |
| `outboundProxy` | No | Absolute `http://` origin of an HTTP proxy, for example `http://proxy:7890` or `http://[::1]:7890`. Omit it or set it to `null` for direct connections. Port defaults to `80`; credentials, a path, query, or fragment are invalid. |
| `extensions` | Yes | JSON object keyed by extension id. `mastodon` and configured `mastodon-<name>` aliases read `instanceUrl` and `clientId`; an enabled `telegram` requires `commandMessages` and reads optional `apiBaseUrl` (default `https://api.telegram.org`). Every known extension block accepts `enabled`, a boolean defaulting to `true`; see [Enabling and disabling extensions](#enabling-and-disabling-extensions). Configuration keys decide which extensions exist; unknown keys stay ignored. |
| `avatarStorage` | No | Optional S3-compatible store for author avatars. `endpoint`, `bucket`, and `publicBaseUrl` are required; `region` defaults to `auto`, `keyPrefix` to `avatars/`, and `forcePathStyle` to `false`. Credentials come from the `AWS_*` environment variables. Omit the block to render profile text without avatars. |
| `logging` | No | Optional object controlling the `serve` log files. Every field is optional; see [Logs and diagnosis](#logs-and-diagnosis). |

Invalid JSON, a missing required setting, or an invalid value fails startup
naming the config file or setting to fix.

### Enabling and disabling extensions

Set `extensions.<id>.enabled` to `false` to start without an extension; the
boolean defaults to `true`. The switch applies to `mastodon`, every configured
`mastodon-*` alias, and `telegram`. Each Mastodon alias is an independent
extension with its own switch, credential, schedule, and secret variable.

The switch is read at startup, so restart after changing it. A disabled
extension needs no deployment secret and its other settings are not validated:
a disabled Telegram needs no `commandMessages`, and a disabled Mastodon id needs
no `LUIGI_<ID>_CLIENT_SECRET`. Its settings stay in the configuration file.
`enabled` only removes a configured extension; it never creates one from an
unknown key.

A disabled extension disappears from the admin UI, its API routes, and the CLI,
and performs no silo-side work such as polling, refreshes, avatar retrieval,
history import, or connect. Disabling deletes nothing and makes no cleanup
request to the silo: stored accounts, interactions, source pages, targets,
avatars, blocklist entries, and external state stay in place. Existing
blocklist entries stay effective, and core work over existing records
continues, including source pages and queued Webmentions. Re-enabling resumes
from the retained state.

## Deployment secrets and environment variables

Secrets are read only from the process environment; the JSON configuration
holds the non-secret structure above. The environment is read at startup, so
changes take effect on the next start.

| Environment variable | Required when | Purpose |
| --- | --- | --- |
| `LUIGI_ADMIN_TOKEN` | Always, for `serve` and every CLI client | Management token for the admin UI and CLI. |
| `LUIGI_ENCRYPTION_KEY` | Always, for `serve` | Exactly 64 hexadecimal characters (32 bytes). Encrypts stored silo-account credentials. |
| `LUIGI_MASTODON_CLIENT_SECRET` | `extensions.mastodon` is enabled | OAuth application client secret for that Mastodon extension. |
| `LUIGI_<EXTENSION_ID>_CLIENT_SECRET` | An enabled alias block such as `extensions.mastodon-work` is present | OAuth application client secret for the alias. The extension id is uppercased and every character outside `A`–`Z` and `0`–`9` becomes `_`, so `mastodon-work` reads `LUIGI_MASTODON_WORK_CLIENT_SECRET`. A disabled alias needs no secret. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `avatarStorage` is present | S3-compatible storage credentials for avatar uploads. |
| `AWS_SESSION_TOKEN` | Optional with avatar storage | Temporary session token for the storage credentials. |

A required variable that is missing or blank fails startup (or the CLI command
that reads it) naming that variable, and values never appear in errors or logs.

Silo account credentials issued by `luigi connect` (a Mastodon access token or
a Telegram bot token) are stored encrypted with `LUIGI_ENCRYPTION_KEY`. Changing
that key makes existing accounts report that their credential must be entered
again and stop polling; re-run `connect` for each affected account. Reconnecting
clears the credential fault and resets the account's poll schedule.

## Telegram command messages

An enabled Telegram requires `extensions.telegram.commandMessages` with a
required `default` block, even when no Telegram account is connected. Add
optional blocks keyed by two-letter lowercase ISO 639-1 codes such as `en`,
`zh`, or `ru`. Each block contains the menu descriptions, help text, and
command replies; the starter sample has complete blocks.

Command names stay `/webmention_off`, `/webmention_on`, `/webmention_status`,
and `/help` in every language. Replies and menus use the block matching the
sender's Telegram language code primary subtag (`zh-hans` uses `zh`), falling
back to `default`. Missing, blank, wrongly typed, unknown, or overlong values
fail startup naming the complete setting path.

luigi registers the commands with Telegram at startup and after connect,
reconnect, or token replacement. Changing text or languages takes effect after
restart. A disabled Telegram needs no `commandMessages`, and its existing
command menus stay in place until it is enabled again.

## Outbound proxy for silo traffic

Set `outboundProxy` when the service must reach Mastodon or Telegram through an
HTTP proxy, such as a proxy sidecar on the same internal Docker network:

```json
{
  "outboundProxy": "http://proxy:7890"
}
```

The value is the proxy's `http://` origin. The proxy must accept CONNECT and be
able to reach the Mastodon instance, `api.telegram.org` (or the configured Bot
API base), and the configured `avatarStorage.endpoint`. Mastodon API calls and
OAuth, Telegram Bot API calls, and avatar uploads use the proxy. Webmention
delivery and own-site discovery connect directly.

The proxy resolves silo hostnames, and HTTPS to the silo stays end to end. Keep
the proxy on a trusted internal network. The user's browser still needs a route
to the Mastodon instance for the authorization page.

## Avatar storage (optional)

Set `avatarStorage` to upload author avatars to an S3-compatible store. Omit
the block to skip avatar work; profile text still renders.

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

- `endpoint` is the absolute HTTP(S) upload endpoint. `bucket` is a non-empty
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
- No connectivity probe runs at startup. A storage outage leaves polling and
  page serving running, while avatar work retries in the background.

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
`https://example.com/luigi/i/<opaqueId>`. With the example `listen`, the admin
root is `http://127.0.0.1:8731/luigi/admin` and the OAuth callback is
`http://127.0.0.1:8731/luigi/admin/oauth/callback`. `luigi link` prints the
correct management address for the bind.

## Admin UI

The link printed by `luigi link` opens the admin web UI on the configured
listener. Its core tabs are Accounts, Interactions, Authors, Blocklist,
Mappings, Tasks, and Own sites; a registered extension can add pages, and
Telegram adds **History import** after Interactions.

Use Accounts to connect or disconnect accounts and see polling and credential
state. Interactions shows recorded interactions and their deliveries, with
resend and source-page tombstone actions. Authors shows profiles, avatars, and
refresh state. Blocklist manages blocked authors. Mappings imports syndication
mappings, Tasks shows the background passes and lets you trigger them, and Own
sites shows the configured domains.

## Account blocklist

Each blocklist entry pairs one **scope** with one exact canonical **author
identity**. A channel scope is `<extensionId>:<channelKey>`; Telegram channel
keys come from the subject channel post's chat id, such as
`telegram:channel:-1001111`. Mastodon uses the account scope
`mastodon:mastodon:<instance host>:<account id>` (aliased extensions use their
own prefix). Telegram also accepts the extension-wide scope `telegram:*`,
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

Changes apply to subsequent observations immediately, with no restart.
Blocking is prospective: existing interactions, source pages, targets, and
deliveries stay as they are, and removing an entry backfills nothing. No entries
are seeded; to suppress your own future self-interactions, add your author
identity before the first poll. Entries survive disconnecting, reconnecting, or
replacing an account. Existing entries for a disabled extension stay effective;
adding a new entry under its scope requires enabling the extension again.

## Logs and diagnosis

`serve` writes logs to both standard error and a rotating file. Credentials and
the management token are sanitized before logging. To ship logs externally,
capture stderr or read the configured log directory; no remote transport is
built in.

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
originals are removed. Invalid logging values fail startup naming the setting
path before any directory or file is created; a directory or file that cannot
be opened fails `serve` naming the resolved path. Settings are read once at
startup.

## Data lifetime

A fresh data directory uses schema version 19. Any database at version 18 or
older, and any newer database, is refused without modification. There is no
upgrade path from pre-19 data: stop the service, delete the data directory,
start again, and reconnect the silo accounts. Keep `LUIGI_ENCRYPTION_KEY` with
any copy of the data directory; the same key is required to read stored account
credentials.
