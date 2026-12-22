# Deploying and running `luigi`

`luigi` is one long-running process for one person. It owns the HTTP listener,
the SQLite store, account polling, discovery, and Webmention delivery.
There is no signup, login, session, or user record. Node.js 24 or later is the
only runtime prerequisite; SQLite is embedded, so there is no database server.

## From an empty directory to a running instance

The procedure below uses the repository as the working directory and the
documented default config path. The automated deployment check follows the same
configuration and fresh-directory process, using an ephemeral port and a
temporary directory.

1. Install the runtime dependencies from the checked-out source tree:

   ```sh
   npm ci
   ```

2. Create the configuration file from the starter sample:

   ```sh
   cp luigi.config.example.json luigi.config.json
   ```

   Edit `luigi.config.json` for the real public base (origin and optional
   subdirectory), own-site domains, data directory, and listener address.
   The `extensions.mastodon` block carries the instance origin and the
   registered OAuth application's public `clientId`; point it at your instance
   and application. The configuration file holds no secrets (ADR-0028). Keep
   the required
   `extensions.telegram.commandMessages.default` block and replace its sample
   wording with the menu descriptions, help text and confirmation text you
   approve; the starter also carries `en`, `zh` and `ru` translations, and you
   can add optional two-letter language blocks such as those when you want
   dedicated translations. The
   default config path is `./luigi.config.json`; pass `--config <path>` (or
   `-c <path>`) to `serve` and to every client command to use another file.

3. Generate the two `luigi` secrets separately. This prints 32 random bytes as
   64 hex characters for `LUIGI_ENCRYPTION_KEY`, and a 48-character token for
   `LUIGI_ADMIN_TOKEN`:

   ```sh
   node -p "require('node:crypto').randomBytes(32).toString('hex')"
   node -p "require('node:crypto').randomBytes(24).toString('hex')"
   ```

   Put both in the process environment. For example, in a POSIX shell use
   `export LUIGI_ENCRYPTION_KEY=<64 hex characters>` and
   `export LUIGI_ADMIN_TOKEN=<48-character token>`; in PowerShell use
   `$env:LUIGI_ENCRYPTION_KEY = "<64 hex characters>"` and
   `$env:LUIGI_ADMIN_TOKEN = "<48-character token>"`. The service and every CLI
   client command read `LUIGI_ADMIN_TOKEN` from their environment. Set
   `LUIGI_MASTODON_CLIENT_SECRET` for the Mastodon OAuth application when its
   extension is configured, and the `AWS_*` variables when `avatarStorage` is
   configured; see [Deployment secrets and environment variables](#deployment-secrets-and-environment-variables).

4. Start the single service process:

   ```sh
   node src/cli.ts serve --config ./luigi.config.json
   ```

   `serve` prints `luigi listening on http://127.0.0.1:8731`. Startup reads the
   configuration once, validates the key, takes an exclusive lock on `dataDir`,
   creates the schema on an empty database or validates the current one, binds
   the configured listener, and starts polling, delivery, and discovery in that
   process. A relative `dataDir` is resolved against the config file's
   directory. An empty data directory becomes a usable database without a
   separate setup command. Editing the config takes effect on the next start.

   A second process started against the same `dataDir` exits non-zero with a
   message that the directory is in use. The operating system holds the lock, so
   killing or crashing the first process releases it for the next start.

5. In another terminal, with the service still running, print the management
   link:

   ```sh
   node src/cli.ts link --config ./luigi.config.json
   ```

   The command reads `listen` from the same config file and the management
   token from `LUIGI_ADMIN_TOKEN` in its environment, and confirms the service
   is reachable before printing the management link. For
   the example loopback listener it prints
   `http://127.0.0.1:8731/admin?token=…` for a root deployment, or
   `http://127.0.0.1:8731/luigi/admin?token=…` for
   `publicUrl = https://example.com/luigi`. The admin root follows the
   normalized path of `publicUrl` plus `/admin`. The CLI is a client of the
   running service over that admin root; it opens the database only
   for `serve`. When the service is stopped, client commands exit non-zero and
   name the service as unreachable. A `listen` of `192.168.1.10:8731` prints
   that LAN address; a wildcard bind prints the loopback address a local client
   can use.

6. Connect an account from the terminal. The command follows the extension's
   declared flow: a redirect extension prints an authorization URL and completes
   on the admin callback; a paste-token or paste-bot-token extension prints
   its label, hint, and registration URL before reading the credential from
   standard input.

   ```sh
   node src/cli.ts connect <extension> --config ./luigi.config.json
   node src/cli.ts disconnect <account-id-or-identity> --config ./luigi.config.json
   ```

   The built-in extensions are `mastodon` and `telegram`. The Mastodon OAuth
   application has to be registered by hand with read-only scopes and the
   redirect URI `http://<management host><publicUrl path>/admin/oauth/callback`,
   where the management host is the LAN address from `listen`, or loopback for
   a wildcard listen. For the loopback listener a root deployment registers
   `http://127.0.0.1:8731/admin/oauth/callback`, and a
   `publicUrl = https://example.com/luigi` deployment registers
   `http://127.0.0.1:8731/luigi/admin/oauth/callback`. Put its instance origin,
   client id under `extensions.mastodon`, and set the application client secret
   in the environment as `LUIGI_MASTODON_CLIENT_SECRET`. Additional Mastodon
   instances use ids such as `mastodon-work` under `extensions` and read their
   secrets from their own derived variables. The Telegram
   flow prints the bot's group membership and administrator requirements before
   prompting for the bot token. See the [README](../README.md#connecting-telegram)
   for those account-specific instructions.

7. Put the reverse proxy in front of the configured listener, using the sample for
   Caddy or nginx below. `publicUrl` must be the proxy's public base: its origin,
   optionally with a subdirectory such as `https://example.com/luigi`. The admin
   root is on the configured listener under that same path prefix. Keep admin
   routes out of the public proxy. With a loopback listener a headless host's
   admin pages stay local; reach them through an SSH forward such as
   `ssh -L 8731:127.0.0.1:8731 host` and open the printed loopback link. With a
   LAN listener the management link uses that LAN address, and the network
   around the listener must restrict admin access.

## Configuration reference

[`luigi.config.example.json`](../luigi.config.example.json) is the starter
hand-written sample; the table below also covers optional settings. All
top-level settings are read once at startup.

| Setting | Required | Purpose and accepted value |
| --- | --- | --- |
| `ownSites` | Yes | Non-empty array of the site owner's own domains. A bare domain or an `http(s)` URL on it both name the domain. Each entry is lowercased with a trailing dot removed. Matching is exact at the URL hostname, so a subdomain stays outside the own-site set. Own sites come from this list; no verification fetch or login exists. |
| `dataDir` | Yes | Non-empty directory path holding the SQLite database. A relative path is resolved against the config file's directory. It is created if absent. One process at a time may hold this directory. |
| `listen` | Yes | `host:port` for the single HTTP listener. Any host name or IP literal is accepted, including loopback, LAN, public addresses, and the unspecified wildcard `0.0.0.0` / `::`. Only the `host:port` syntax and port range are validated. Port `0` asks the operating system for a free port and is useful in tests. A wildcard bind accepts loopback connections; local management links and the OAuth callback use `127.0.0.1` or `::1`. The deployment's firewall, security group, or container network controls which networks can reach the listener. |
| `publicUrl` | Yes | Absolute `http(s)` base used to build permanent source-page URLs: `<publicUrl>/i/<opaqueId>`. It may include a subdirectory, for example `https://example.com/luigi` or `https://luigi.example.com`; trailing slashes are removed. The same normalized pathname prefixes the admin root as `<pathname>/admin`. A query string, fragment, credentials, or a raw semicolon in the pathname fail startup naming `publicUrl`; write a semicolon as `%3B`. |
| `outboundProxy` | No | Absolute `http://` origin of an HTTP proxy, for example `http://proxy:7890` or `http://[::1]:7890`; omit it or set it to `null` to keep direct connections, as the starter sample does. Port defaults to `80`. Credentials, a path, query, fragment, any other scheme, and port `0` fail startup naming `outboundProxy`. It carries extension traffic and configured avatar uploads; see [Outbound proxy for silo traffic](#outbound-proxy-for-silo-traffic). |
| `extensions` | Yes | JSON object keyed by registered extension id. `mastodon` and `mastodon-<name>` read `instanceUrl` and `clientId`; the matching OAuth application client secret comes from the environment, as described under [Deployment secrets and environment variables](#deployment-secrets-and-environment-variables). It must contain `telegram.commandMessages` with the required `default` block and any optional two-letter language blocks, even when no Telegram account is connected; see [Telegram command messages](#telegram-command-messages). `telegram` also reads optional `apiBaseUrl` (default `https://api.telegram.org`; point it at a self-hosted Bot API server to avoid the public endpoint). |
| `avatarStorage` | No | Optional S3-compatible store for immutable, content-addressed avatars. `endpoint` is the upload endpoint, `bucket` is the bucket name, `region` defaults to `auto`, `keyPrefix` to `avatars/`, `forcePathStyle` to `false`, and `publicBaseUrl` is the public origin for rendered avatar URLs; `endpoint`, `bucket`, and `publicBaseUrl` are required. Credentials come only from `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, with optional `AWS_SESSION_TOKEN`. Omit the block to disable avatar work while profile text still renders. See [Avatar storage](#avatar-storage-optional). |
| `logging` | No | Optional object controlling the `serve` log files. Every field is optional: `directory` defaults to `<dataDir>/logs` (relative values resolve against the config file's directory, absolute paths are kept), `fileName` to `luigi-%DATE%.log` (a plain file name containing `%DATE%`), `level` to `info` (`debug`, `info`, `warn`, or `error`), `maxSize` to `20m`, `maxFiles` to `14d`, and `zippedArchive` to `true`. Omitting `logging` uses all defaults. See [Logs and diagnosis](#logs-and-diagnosis). |

Invalid JSON, a missing required setting, an empty `ownSites`, malformed
`listen` syntax, and an invalid `publicUrl` or `dataDir` each fail startup with
an error naming the config file or setting to fix; an invalid
`outboundProxy` does the same, and an invalid `logging` field names its setting
path (for example `logging.maxSize`). An invalid Telegram command message names
its complete setting path, for example
`extensions.telegram.commandMessages.zh.menuDescriptions.webmentionOn` or
`extensions.telegram.commandMessages.zh.helpText`. A
config change affects the next start.

### Deployment secrets and environment variables

Deployment secrets are read only from the process environment (ADR-0028); the
JSON configuration file holds the non-secret structure above.

| Environment variable | Required when | Purpose |
| --- | --- | --- |
| `LUIGI_ADMIN_TOKEN` | Always, for `serve` and every CLI client command | Management token. The CLI sends it in `Authorization: Bearer`; the browser enters with `<admin root>?token=…` (`/admin` or `/luigi/admin`), receives an `HttpOnly`, `SameSite=Strict` cookie whose path is the admin root, and is redirected to the token-free URL. Every registered protected admin route without a valid header or cookie gets `401`; an unknown path or unsupported method gets `404`. |
| `LUIGI_ENCRYPTION_KEY` | Always, for `serve` | The single AES-256-GCM key as exactly 64 hexadecimal characters (32 bytes) that encrypts stored silo-account credentials. |
| `LUIGI_MASTODON_CLIENT_SECRET` | `serve` with the `extensions.mastodon` block present | OAuth application client secret for that Mastodon extension. |
| `LUIGI_<EXTENSION_ID>_CLIENT_SECRET` | `serve` with an alias block such as `extensions.mastodon-work` present | OAuth application client secret for the alias. The variable name is the extension id uppercased with every character outside `A`–`Z` and `0`–`9` replaced by `_`, so `mastodon-work` reads `LUIGI_MASTODON_WORK_CLIENT_SECRET`. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `avatarStorage` is present | S3-compatible storage credentials for avatar uploads. |
| `AWS_SESSION_TOKEN` | Optional with avatar storage | Temporary session token for the storage credentials. |

The environment is read at startup together with the configuration file; a
change takes effect on the next start. A required variable that is missing or
blank fails startup (or the CLI command that reads it) with an error naming
that variable, and values are never written to errors or logs. `adminToken`
and extension `clientSecret` are not configuration settings; if a JSON file
contains them they are ignored like any other unknown field, and the
environment value is used. `LUIGI_ADMIN_TOKEN` is read by `serve` and every
CLI client command. Extension client secrets and `LUIGI_ENCRYPTION_KEY` are
read only by `serve`. The `AWS_*` variables are read whenever `avatarStorage`
is configured, including by CLI client commands that load that configuration.

Silo account credentials are separate: those issued by `luigi connect` (a
Mastodon access token or a Telegram bot token) are stored encrypted in SQLite
under `LUIGI_ENCRYPTION_KEY`; no environment variable holds them.

### Telegram command messages

Every parsed configuration carries an `extensions` object with a
`telegram.commandMessages` object. It must contain the `default` language
block. Beside `default`, you may add any dedicated block keyed by a two-letter
lowercase ISO 639-1 language code such as `en`, `zh` or `ru`. Every block, including
each optional one, has a `menuDescriptions` object with the four command
descriptions, a top-level `helpText` string, and a `replies` object with all
six reply keys:

```json
{
  "extensions": {
    "telegram": {
      "commandMessages": {
        "default": {
          "menuDescriptions": {
            "webmentionOff": "Stop sending Webmentions for your comments.",
            "webmentionOn": "Start sending Webmentions for your comments again.",
            "webmentionStatus": "Check whether Webmentions are on or off for your comments.",
            "help": "Show the available commands."
          },
          "helpText": "Use /webmention_off to stop sending Webmentions for your comments.\nUse /webmention_on to start sending them again.\nUse /webmention_status to check whether they are on or off.\nUse /help to show this message.",
          "replies": {
            "webmentionDisabled": "Webmentions are now off for your comments.",
            "webmentionAlreadyDisabled": "Webmentions are already off for your comments.",
            "webmentionEnabled": "Webmentions are now on for your comments.",
            "webmentionAlreadyEnabled": "Webmentions are already on for your comments.",
            "webmentionStatusDisabled": "Webmentions are off for your comments.",
            "webmentionStatusEnabled": "Webmentions are on for your comments."
          }
        },
        "en": {
          "menuDescriptions": {
            "webmentionOff": "Stop sending Webmentions for your comments.",
            "webmentionOn": "Start sending Webmentions for your comments again.",
            "webmentionStatus": "Check whether Webmentions are on or off for your comments.",
            "help": "Show the available commands."
          },
          "helpText": "Use /webmention_off to stop sending Webmentions for your comments.\nUse /webmention_on to start sending them again.\nUse /webmention_status to check whether they are on or off.\nUse /help to show this message.",
          "replies": {
            "webmentionDisabled": "Webmentions are now off for your comments.",
            "webmentionAlreadyDisabled": "Webmentions are already off for your comments.",
            "webmentionEnabled": "Webmentions are now on for your comments.",
            "webmentionAlreadyEnabled": "Webmentions are already on for your comments.",
            "webmentionStatusDisabled": "Webmentions are off for your comments.",
            "webmentionStatusEnabled": "Webmentions are on for your comments."
          }
        },
        "zh": {
          "menuDescriptions": {
            "webmentionOff": "停止为你的评论发送 Webmention。",
            "webmentionOn": "重新为你的评论开启 Webmention。",
            "webmentionStatus": "查询你的评论是否开启 Webmention。",
            "help": "查看可用的命令。"
          },
          "helpText": "使用 /webmention_off 停止为你的评论发送 Webmention。\n使用 /webmention_on 重新开启。\n使用 /webmention_status 查询当前状态。\n使用 /help 显示这条说明。",
          "replies": {
            "webmentionDisabled": "现在开始，你的评论不会发送 Webmention。",
            "webmentionAlreadyDisabled": "你的评论已经停止发送 Webmention。",
            "webmentionEnabled": "现在开始，你的评论会恢复发送 Webmention。",
            "webmentionAlreadyEnabled": "你的评论已经开启 Webmention。",
            "webmentionStatusDisabled": "你的评论目前不会发送 Webmention。",
            "webmentionStatusEnabled": "你的评论目前会发送 Webmention。"
          }
        },
        "ru": {
          "menuDescriptions": {
            "webmentionOff": "Прекратите отправлять веб-упоминания для ваших комментариев.",
            "webmentionOn": "Снова начните отправлять веб-упоминания для ваших комментариев.",
            "webmentionStatus": "Проверьте, включены или выключены веб-упоминания для ваших комментариев.",
            "help": "Показать доступные команды."
          },
          "helpText": "Используйте /webmention_off, чтобы прекратить отправку Webmention для ваших комментариев.\nИспользуйте /webmention_on, чтобы начать отправку их снова.\nИспользуйте /webmention_status, чтобы проверить, включены они или нет.\nИспользуйте /help, чтобы показать это сообщение.",
          "replies": {
            "webmentionDisabled": "Веб-упоминания для ваших комментариев теперь отключены.",
            "webmentionAlreadyDisabled": "Веб-упоминания для ваших комментариев уже отключены.",
            "webmentionEnabled": "Ваши комментарии теперь включены в веб-упоминания.",
            "webmentionAlreadyEnabled": "Веб-упоминания для ваших комментариев уже включены.",
            "webmentionStatusDisabled": "Веб-упоминания для ваших комментариев отключены.",
            "webmentionStatusEnabled": "Ваши комментарии включены в веб-упоминания."
          }
        }
      }
    }
  }
}
```

`default` is required and is the named fallback block; it need not be English.
Every other key must be a two-letter lowercase ISO 639-1 code. Unknown keys,
malformed codes such as `english`, `ZH`, `z` or `zh-hans`, and an unknown
two-letter code such as `xx` fail startup. Each configured language block is
all-or-nothing: missing, partial, blank, wrong-typed, unknown or overlong
fields fail startup with a `ConfigurationError` naming the complete path,
including the language code and field (for example
`extensions.telegram.commandMessages.zh.menuDescriptions.webmentionOn`). Fields in one
language block never fall back independently to another block.

`menuDescriptions` is a required object with exactly the four keys
`webmentionOff` (for `/webmention_off`), `webmentionOn` (for `/webmention_on`),
`webmentionStatus` (for `/webmention_status`) and `help` (for `/help`). Each
description must contain at least one
non-whitespace character and be 3–256 characters long, and is stored and sent
verbatim. Missing, blank, wrong-typed, unknown or overlong description fields
name the complete path, such as
`extensions.telegram.commandMessages.zh.menuDescriptions.webmentionOff`,
`extensions.telegram.commandMessages.zh.menuDescriptions.help` or
`extensions.telegram.commandMessages.default.menuDescriptions.extra`. Upgrade
every language block from the old singular `menuDescription` to
`menuDescriptions`; the old field is rejected as an unknown setting naming its
complete path, such as `extensions.telegram.commandMessages.default.menuDescription`.

`helpText` is a required top-level string in every language block. It must
contain at least one non-whitespace character and fit Telegram's 4096-character
message limit, and is stored and sent verbatim as plain text: newlines and
surrounding characters are preserved, while markup is not interpreted,
placeholders are not interpolated, and no generated prefix or suffix is added.
It is the entire reply body for `/help` in that language. A missing, blank,
wrong-typed or overlong value fails startup naming the complete path, such as
`extensions.telegram.commandMessages.zh.helpText`. Each reply must contain at
least one non-whitespace character and fit Telegram's 4096-character message
limit.
`webmentionDisabled`, `webmentionAlreadyDisabled`, `webmentionEnabled` and
`webmentionAlreadyEnabled` mean: this command added `telegram:*`; `telegram:*`
already existed; this command removed at least one Telegram entry; and this
author had no Telegram entries to remove. `webmentionStatusDisabled` and
`webmentionStatusEnabled` are the read-only replies to `/webmention_status`:
the sender's exact `telegram:*` entry exists, or it does not. All six replies
are used.
Existing configurations must add `menuDescriptions.webmentionStatus`,
`replies.webmentionStatusDisabled` and `replies.webmentionStatusEnabled` to
every language block before starting this version; otherwise startup fails
naming the first missing setting path, for example
`extensions.telegram.commandMessages.zh.replies.webmentionStatusDisabled`.
No default wording exists in code: configured strings are stored and sent
verbatim.

#### Language selection and menus

For a confirmation, status or help reply, luigi reads `from.language_code` on the
incoming private message, lowercases it and takes its primary subtag before `-`
or `_`, so `zh-hans` uses the configured `zh` block and `en-GB` uses `en`. A
missing, unconfigured or unrecognized value uses `default`, including when
`default` is not English. Language is read fresh for every command and never
stored for an author. The selected language block supplies that command's menu
description, help text, status reply and confirmation reply together. The syntax
stays fixed in every language: `/webmention_off`, `/webmention_on`,
`/webmention_status` and `/help` accept no translated aliases or hyphen
spellings.

For every connected Telegram bot account, luigi registers exactly four
`all_private_chats` commands in one `setMyCommands` call per language: first
`webmention_off` with that block's `menuDescriptions.webmentionOff`, then
`webmention_on` with its `menuDescriptions.webmentionOn`, then
`webmention_status` with its `menuDescriptions.webmentionStatus`, then `help`
with its `menuDescriptions.help`. The call for
`default` omits `language_code`; each configured dedicated code is sent with
its own `language_code`. Each call sets a complete four-entry command list.
This **replaces operator-configured private-chat command lists, including an
old `/webmention` menu, in those managed languages and scopes**; there is no
read-and-merge of existing commands. Group scopes, other scopes and dedicated
operator lists for languages luigi has never managed stay untouched. Telegram
itself falls back to the `default` menu for unconfigured languages.

Registration runs at service startup for every connected account and after a
successful connect, reconnect or token replacement, using the account's
current credential. Startup and connect always reassert every configured
language, overwriting retained descriptions with current text. A successful
registration is remembered in-process and is not sent again on every poll. A
transient or rate-limited per-account, per-language failure is logged and
retried on later polls for that failed language only; successful sibling
languages are not resent. A permanent failure (including a 401/403 response)
is logged with token-redacted diagnostics for operator action and is not
retried on every poll; it is attempted again after restart or reconnect. Menu
failures never disable the account or block comments, blocklist changes or
Webmention delivery.

luigi keeps a durable per-bot ledger in the repository of the dedicated
two-letter language codes it has actually registered. The ledger is keyed by
the bot's stable Telegram identity (for example `telegram:private:900`), independent of
the account row's polling cursor and credential, so it survives restart,
disconnect, reconnect and token replacement. A language is recorded only after
its `setMyCommands` call succeeds. `default` is always reasserted by the
language-less call and is never recorded or deleted.

When a previously registered language is removed from `commandMessages`,
restart makes luigi call `deleteMyCommands` for that bot,
`scope={"type":"all_private_chats"}` and that `language_code` until the call
succeeds. The ledger record is removed only after a successful delete; Telegram
then falls back to luigi's current `default` menu for that language. A further
restart does not repeat the deletion, and adding the language back registers it
again. Transient or rate-limited delete failures retry on later polls for that
bot and language only; successful sibling languages are not resent and the
pending cleanup does not affect polling, comments, blocklist commands or
Webmention delivery. A permanent delete failure stays recorded and logged for
operator action and is attempted again after restart or reconnect without a
tight retry loop.

If the bot is disconnected while a cleanup is pending, its ledger rows are
retained; the next reconnect or token replacement finishes the pending
deletions with the current credential. A process failure between a Bot API
call and the ledger write is safe to replay: setting and deleting are
idempotent, a repeated set re-records the language, and a successful delete
with a stale ledger row converges to no row after the replayed delete. A
failed ledger write after a successful Bot API call keeps the work pending so
a later poll repeats the call and records or prunes the row. Cleanup only
targets languages luigi recorded; unmanaged dedicated languages, group scopes
and other scopes are never deleted or modified. Text, language or
menu-description changes take effect after restart.

`LUIGI_ENCRYPTION_KEY` is always required. It holds the single
AES-256-GCM key as exactly 64 hexadecimal characters (32 bytes). A
missing, malformed, or wrong-length value fails startup immediately with a
message naming `LUIGI_ENCRYPTION_KEY`. Silo credentials are stored as ciphertext
with no key version, keyring, or rotation job. Changing the key makes existing
accounts report that their credential must be entered again and stop polling;
re-running `connect` for each affected account stores fresh ciphertext under the
current key. Reconnecting clears the credential fault and resets the account's
schedule so it polls promptly.

## Outbound proxy for silo traffic

Set `outboundProxy` when the service must reach Mastodon or Telegram through an
HTTP proxy, for example a proxy sidecar on the same internal Docker network:

```json
{
  "outboundProxy": "http://proxy:7890"
}
```

The value is the proxy's `http://` origin. The service opens one CONNECT tunnel
per extension request, so the proxy must accept CONNECT to the silo host and
port. Mastodon API calls and OAuth code exchange and Telegram Bot API calls use
this path. The proxy resolves the silo hostname; for HTTPS targets, TLS runs end
to end between `luigi` and the silo with the silo hostname as SNI, and the
normal certificate check still applies. A plain-HTTP silo request is tunnelled
in the clear between the proxy and its target.

This path changes where the network-safety boundary sits. Direct requests
resolve the target locally, require every answer to pass `isAddressAllowed`, and
pin the checked address for the connection. A proxied request skips that local
resolution and pin because the proxy chooses the destination address. The
configured proxy origin is trusted operator configuration and is reached
directly, so it may be a container name or private address; restrict it to the
internal network, especially since proxy credentials are not supported. Scheme
validation and the per-hop redirect check still run before every tunnel is
opened.

Extension traffic and operator-configured avatar storage uploads use the proxy.
Webmention endpoint discovery and delivery, and the own-site discovery crawler,
keep using the direct guarded client. The proxy must be able to reach the
Mastodon instance, `api.telegram.org` (or the configured Bot API base), and the
configured `avatarStorage.endpoint` when avatars are enabled.
Mastodon's authorization page is opened by the user's browser, so that browser
also needs a route to the instance; the server-side token exchange uses the
configured proxy.

## Avatar storage (optional)

Author profiles carry display names, handles, profile links and, when
`avatarStorage` is configured, avatars. The block is optional: when it is
omitted or `null`, no avatar download, photo lookup, or upload is attempted, and
source pages show profile text without an image. Extensions receive only an
`avatarsEnabled` flag in their call context and perform no avatar network work
while it is absent or false.

The motivating deployment uploads to Cloudflare R2's S3 endpoint and publishes
through an EdgeOne cache in front of the bucket:

```json
{
  "avatarStorage": {
    "endpoint": "https://<accountid>.r2.cloudflarestorage.com",
    "bucket": "luigi-avatars",
    "region": "auto",
    "keyPrefix": "avatars/",
    "forcePathStyle": false,
    "publicBaseUrl": "https://bucket-eo.hollisdevhub.com"
  }
}
```

- `endpoint` is the absolute HTTP(S) upload endpoint; a trailing slash is
  removed. `bucket` is a non-empty bucket name without whitespace, slashes, or
  `..`.
- `region` defaults to `auto` (the R2 setting), `keyPrefix` defaults to
  `avatars/`, and `forcePathStyle` defaults to `false` (virtual-host style).
  Set `forcePathStyle` to `true` for endpoints such as a local MinIO that
  expect `/bucket/key` paths.
- `publicBaseUrl` is the absolute public origin and optional path that
  rendered `img.u-photo` URLs use; it rejects credentials, query strings and
  fragments. Uploads go to the S3 endpoint while page URLs use `publicBaseUrl`,
  so the cache/origin host can differ from the upload host.
- Put the S3 credentials in the environment, never in the JSON file:
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are required when the block is
  present; `AWS_SESSION_TOKEN` is optional. A missing required variable fails
  startup with a message naming it. A malformed `avatarStorage` setting fails
  startup naming that setting.
- No connectivity probe runs at startup. A storage outage does not stop the
  service from serving existing pages or polling; avatar work is retried by the
  background loop from five seconds up to thirty minutes, with no attempt cap.
- `luigi` issues single-object `PUT` requests through the official S3 SDK; it
  never creates buckets, lists objects, deletes old avatars, or manages cache
  rules. The bucket must be readable by the public (or fronted by EdgeOne
  configured to fetch from that bucket origin) for `publicBaseUrl` URLs to
  resolve. Each object is stored with the validated `Content-Type` and
  `Cache-Control: public, max-age=31536000, immutable`.
- Object keys are `<keyPrefix><sha256>.<extension>`, with the extension derived
  from the magic bytes. Identical avatars share one object; a changed image is a
  new immutable URL. Old objects stay in place, and content-addressed URLs need
  no cache purge.
- Only JPEG, PNG, WebP and GIF bytes of at most 1 MiB are accepted (exactly
  1,048,576 bytes is allowed); HTML, SVG, mislabeled content and larger images
  are discarded permanently for that observation.

Telegram uses the Bot API to list a commenter's profile photos, resolves the
file path with `getFile`, and downloads the bytes from the configured
`extensions.telegram.apiBaseUrl` (including a local Bot API server). The bot
token is never written to a source page, avatar descriptor, job, or log entry;
transient photo lookup or download failures leave the comment recorded and
delivered, with a durable retry job that later uses the account's current
credential.

## HTTP contract

One Fastify application serves the public source pages, the Eta Admin page
shells and the RESTful Admin JSON API. Management clients share this HTTP
boundary:

- **Routing and HEAD.** Unknown paths and an unsupported method on a known path
  answer Fastify's standard JSON `404`, with no `Allow` header. Every
  successful `GET` route also answers `HEAD` with the same status and headers
  and an empty body. A request for a path with no registered route under the
  admin root answers `404`, with or without credentials. Every registered
  protected admin route authenticates in `onRequest`, before body parsing,
  schema validation or the handler; a missing or invalid credential gets `401`
  even when the body is malformed, has an unsupported media type or exceeds
  the body limit.
- **Authentication, Cookie and OAuth.** The management token is compared in
  constant time. The CLI and API clients send it as `Authorization: Bearer`;
  the browser enters through `<admin root>?token=…`, which sets the
  `HttpOnly`, `SameSite=Strict` cookie scoped to the configured admin root and
  answers `302` to the token-free address. A bad query token leaves a valid
  cookie or bearer token in effect. The public OAuth callback at
  `<admin root>/oauth/callback` stays outside the credential hook and is
  guarded by its unguessable flow state. The Admin page URLs remain HTML
  entry points; their native browser clients call the JSON API with the
  `HttpOnly`, `SameSite=Strict` cookie and never read or store the management
  token. HTML form action routes are removed.
- **Errors and logging.** Every failure uses Fastify's standard error envelope
  `{"statusCode":N,"error":"<status label>","message":"…"}`. Framework and
  plugin errors may add `code`; schema validation failures add a `validation`
  array; Luigi-originated 4xx failures keep their public message in `message`.
  Any unexpected failure logs the complete error once through the existing
  Winston logger and answers only the generic envelope
  `{"statusCode":500,"error":"Internal Server Error","message":"internal server error"}`;
  internal messages never reach the client. Fastify's Pino request logger stays
  disabled. HTTP failures use the same Winston formatter, rotation and
  redaction as the rest of the service described under
  [Logs and diagnosis](#logs-and-diagnosis).
- **Request bodies and media types.** JSON uses Fastify's built-in parser and
  its body limit is `1,048,576` bytes (1 MiB); one byte above answers `413`.
  The Telegram history-import collection also accepts a raw
  `application/zip` bundle under its own 64 MiB request limit. No management
  route accepts URL-encoded form bodies. `Content-Type` selects the parser;
  an unsupported non-empty media type answers `415`, and an explicitly
  JSON-typed zero-byte body answers `400`. A request with neither body nor
  content type still reaches its handler with no body; the task run
  subresource treats that as an empty input object.
- **Schemas and validation.** JSON API request schemas enforce closed object
  shapes, required fields, primitive types and enums with Ajv type coercion
  disabled, so booleans, numbers and strings are never converted into one
  another. Unknown fields, unknown or repeated query keys, blank required
  strings and wrong-typed values answer Fastify's standard `400` error with
  `code` and `validation`. Trimming and other domain normalization stay in
  application code, as do existence, state-conflict, account-binding,
  registered-extension, blocklist and archive checks. The generated
  [Admin JSON API reference](reference/admin-json-api.md) is the field-level
  lookup; behavior rules live in [`docs/admin-json-api.md`](admin-json-api.md).
  Browser clients show the API `message` on a rejected request and keep the
  submitted form input; there are no server-rendered Admin data forms to
  re-render.
- **Repeated fields and query values.** Every management query key is
  single-valued: a repeated query key, an unknown query key or an array-shaped
  value answers `400` with the standard validation envelope. Absent and
  present-but-empty stay distinct at the query parser; an empty or
  whitespace-only value for a required non-blank string fails the schema. The
  interactions list accepts exactly `scope=default` or `scope=all`, with an
  absent `scope` meaning `default`.

The source-page `ETag`, `304`, `410`, Cookie, OAuth and redirect semantics are
unchanged by this boundary; see
[Source pages and admin views](#source-pages-and-admin-views).

## Admin JSON API

All management resources live under `<admin root>/api` and use the cookie or
bearer authentication and the standard error envelope above. The Admin pages'
native ES module clients and the CLI call the same resources. Single
resources are returned directly and collections are `{"items": [...]}` with
the metadata listed in the generated
[Admin JSON API reference](reference/admin-json-api.md); behavior rules live in
[`docs/admin-json-api.md`](admin-json-api.md). Resource ids are server-issued
ids; blocklist entries use their encoded composite key. There is no
pagination. Standard statuses are `200` for reads and soft deletes, `201`
plus `Location` for creation, `202` for async acceptance, `204` for
no-content deletion, `400` for invalid input, `401` for missing or invalid
authentication, `404` for unknown resources, `409` for state conflicts and
`413` for oversized input; an unsupported upload media type answers `415`.
Legacy Admin RPC paths, HTML form actions and compatibility aliases are
removed.

The resources are:

| Resource | Operations |
| --- | --- |
| `/api/health` | `GET` |
| `/api/extensions`, `/api/extensions/{extensionId}` | `GET` collection and item |
| `/api/silo-accounts`, `/api/silo-accounts/{accountId}` | `GET` collection and item; `POST /api/silo-accounts` creates (`201`, `Location`) or reconnects (`200`); `DELETE /api/silo-accounts/{accountId}/credential` removes the credential (`204`) and keeps the account record |
| `/api/authorization-flows`, `/api/authorization-flows/{flowId}` | `POST` starts a redirect flow (`201`, `Location`); `GET` reads its `pending`, `completed` or `failed` status |
| `/api/authors`, `/api/authors/{authorId}` | `GET` collection (optional `extensionId` filter) and item |
| `/api/authors/{authorId}/refreshes` | `POST` runs one refresh and returns `200` with the refresh result |
| `/api/interactions`, `/api/interactions/{interactionId}` | `GET` list (`scope=default` or `all`) and detail embedding `sourcePage` and `targets` |
| `/api/examined-interactions` | `GET` the examined-without-a-Webmention window |
| `/api/source-pages/{pageId}` | `DELETE` performs the operator tombstone and returns `200` with the updated source page |
| `/api/targets/{targetId}/resends` | `POST` attempts one resend and returns `200` with the target; unknown `404`, non-resendable `409` |
| `/api/blocklist-entries`, `/api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}` | `GET` and `POST` the collection; `DELETE` the encoded composite-key item (`204`, or `404` when absent) |
| `/api/syndication-mappings` | `GET` collection with `activeCount` and `lastDiscoveryAt` |
| `/api/syndication-mappings/imports` | `POST` an idempotent batch upsert returning `200` with `imported` and `items` |
| `/api/own-sites` | `GET` the read-only configured domains |
| `/api/tasks`, `/api/tasks/{taskId}` | `GET` collection and item |
| `/api/tasks/{taskId}/runs` | `POST` with optional `force` returns `202` with `{"task": ...}`; unknown `404`, disabled `409`, unsupported `force` `400` |
| `/api/telegram-imports`, `/api/telegram-imports/{importId}`, `/api/telegram-imports/{importId}/commits` | `POST` a bundle ZIP preview (`201`, `Location`), `GET` the preview or committed resource, and `POST` the one-shot commit (`200`) |

The [Authors](#authors), [Account blocklist](#account-blocklist),
[Syndication mappings](#syndication-mappings), [Scheduled
tasks](#scheduled-tasks) and [Telegram history
import](#telegram-history-import) sections describe the behaviour behind
these resources. [Admin pages and browser
clients](#admin-pages-and-browser-clients) describes the native modules that
call them.

## Authors

One durable author record is kept per `(extensionId, author native id)` when a
recorded interaction carries an extension-supplied native id. Every silo
account of the extension shares the record, and the record remains after all of
its source pages are tombstoned. It holds the latest display name, handle and
profile URL (absent when the latest observation omitted them), the latest
uploaded `avatarUrl` and `avatarVersion`, and refresh bookkeeping; no alias
history is stored. Silo posts, refused observations and extensions without a
native id create no author record. Interactions keep rendering their own
profile snapshot. Polls, source page refreshes and author refreshes fan changed
profile text out to every live interaction snapshot of that author; tombstoned
pages keep their snapshots, and presentation changes never stage Webmention
redelivery. An author with no live source page is skipped by automatic refresh,
manual refresh and avatar work.

The Admin Authors page is at `<admin root>/authors`, after Interactions in the
navigation. It lists recorded authors in deterministic
`(extensionId, authorNativeId)` order, with an extension filter built from the
recorded extension values plus All, no pagination and no search; the selected
filter is kept in the query string across refresh. Each row shows the
extension, native id, identity, display name, handle, profile URL, avatar URL
and version, refresh state, last success, next due and last error, with
localized times. Every row has a Refresh button, including unavailable and
page-less authors; the result notice reports `ok` or the failure outcome,
`updatedPages`, `profileChanged`, the avatar outcome/mode/version, `reason`
and the updated author.

The JSON API resources are:

- `GET <admin root>/api/authors[?extensionId=<id>]` lists recorded authors in
  `{"items": [Author, ...]}`; filtering uses `extensionId` (the old
  `extension` query alias is removed). The selected value is trimmed by the
  application; a blank or whitespace-only filter fails the non-blank query
  schema with the standard Fastify validation error envelope. Each entry has
  this shape:

  ```json
  {
    "id": "…",
    "extensionId": "mastodon",
    "authorNativeId": "instance.example:123",
    "authorIdentity": "mastodon:instance.example:123",
    "displayName": "Bob",
    "handle": "@bob@instance.example",
    "profileUrl": "https://instance.example/@bob",
    "avatarUrl": "https://avatars.example/avatars/….jpg",
    "avatarVersion": 1,
    "refresh": {
      "state": "scheduled",
      "lastAttemptAt": "2026-01-01T00:00:00.000Z",
      "lastSuccessAt": "2026-01-01T00:00:00.000Z",
      "nextDueAt": "2026-01-02T00:00:00.000Z",
      "consecutiveFailures": 0,
      "lastError": null,
      "unavailableAt": null
    },
    "createdAt": "2026-01-01T00:00:00.000Z",
    "updatedAt": "2026-01-01T00:00:00.000Z"
  }
  ```

  Optional strings and timestamps are `null` when absent. `avatarUrl` is the
  last successfully uploaded public URL and stays in place when a later
  observation omits an avatar candidate; `avatarVersion` advances only for new
  avatar work. `refresh.nextDueAt` is the persisted next automatic refresh
  time, and the other refresh fields are the last attempt, last success,
  consecutive temporary-failure count, scrubbed last error and permanent
  unavailable mark. `refresh.state` is `unavailable` when `unavailableAt` is
  set, otherwise `retrying` while `consecutiveFailures` is positive, `never`
  when both `nextDueAt` and `lastSuccessAt` are absent, and `scheduled`
  otherwise. An account-wide retry-after cooldown can make the effective wake
  time later than `nextDueAt`.

- `GET <admin root>/api/authors/{authorId}` reads one author by its
  server-issued resource id; an unknown id answers `404`.
- `POST <admin root>/api/authors/{authorId}/refreshes` with an empty body
  asks the silo for that author's current profile and answers `200` with the
  refresh summary, including domain failures. Authors are addressed only by
  resource id: the old reference lookup by native id, canonical identity or
  handle is removed. An unknown author id answers `404`.

  The summary has these fields:

  ```json
  {
    "ok": true,
    "outcome": "updated",
    "trigger": "manual",
    "extensionId": "mastodon",
    "authorId": "…",
    "authorNativeId": "instance.example:123",
    "authorIdentity": "mastodon:instance.example:123",
    "updatedPages": 2,
    "profileChanged": true,
    "avatar": {
      "outcome": "enqueued",
      "mode": "upload",
      "jobId": "…",
      "version": 1
    },
    "reason": null,
    "author": {"id": "…", "…": "the full author resource shape"}
  }
  ```

  `updatedPages` is the number of live interaction snapshots rewritten by text
  profile fan-out; `profileChanged` reports whether the author's stored text
  profile or a live snapshot needed that write. `avatar` is the author-level
  avatar observation with `outcome` one of `enqueued`, `kept`, `cancelled`,
  `discarded`, `none` or `skipped`, plus optional `mode`, `jobId`, `version`
  and `reason`. `reason` is a string or `null`. `outcome` is `updated` or
  `unchanged` with `ok:true`. An unavailable author, a temporary failure and a
  rejected request (for example, an author with no live source page, no usable
  silo account or no `fetchAuthorProfile` capability) return `200` with
  `ok:false`, `outcome` respectively `unavailable`, `failed` or `rejected`,
  and a `reason`. The request returns after profile text is written and author
  avatar work is durably enqueued; avatar download and upload continue in the
  background. Successful refreshes do not stage Webmention redelivery.

The `luigi authors list` and `luigi authors refresh` commands are removed with
no migration hint. `luigi help` names only current commands, and Authors
management lives on the Admin page and the RESTful author resources.

## Accounts and authorization flows

The Accounts page at `<admin root>` lists silo accounts from
`GET <admin root>/api/silo-accounts`, showing extension, identity, last
successful poll, last delivery, current poll interval, and any disabled,
credential or loss-window state with its reason. It offers a connect control
for each registered extension from `GET <admin root>/api/extensions`:
paste-credential and paste-bot-token flows submit to
`POST <admin root>/api/silo-accounts`, and redirect flows create a flow with
`POST <admin root>/api/authorization-flows` and navigate the browser to the
flow's `authorizationUrl`. Each row has a Disconnect control that calls
`DELETE <admin root>/api/silo-accounts/{accountId}/credential`, which stores
the disconnect (`204`) while keeping the account record, its history and its
loss-window data. Reconnecting an existing account answers `200`; creating a
new account answers `201` with `Location`.

The OAuth callback at `<admin root>/oauth/callback` remains a server-rendered
Eta result page. The browser client polls the flow resource at
`GET <admin root>/api/authorization-flows/{flowId}` for its `pending`,
`completed` or `failed` status; the CLI `luigi connect` does the same while
waiting for a redirect flow. The CLI `luigi connect <extension>` and
`luigi disconnect <account-id-or-identity>` keep their syntax, output and
exit codes and call these RESTful resources. Credential values are stored
encrypted at rest; the browser client never reads or stores the management
token.

## Account blocklist

Each **channel scope** can carry an account blocklist of exact canonical
**author identity** values. An extension can also accept an **extension-wide
blocklist entry**, stored in the same `account_blocklist` table under the
reserved native channel key `*` and written `<extensionId>:*`. The account
blocklist is the only author-level admission rule: every public interaction is
allowed unless its author is listed in the interaction's channel scope or in an
extension-wide entry for the interaction's extension. Silo posts remain subjects
and never become source pages; non-public refusal and Telegram direct-comment
eligibility (a verified immediate parent) remain separate gates ahead of the
blocklist. The blocklist is empty by default, and no entries are
seeded on upgrade, so public interactions authored by the connected account
propagate unless its author identity is listed. There are no JSON configuration
keys for it. SQLite is the single source of truth, and the fresh schema
includes the `account_blocklist` table.

A scope is spelled `<extensionId>:<channelKey>`. The extension id is fixed and
keeps configured aliases apart; the native channel key is the stable key the
extension supplies for its channel. Telegram derives the key from the subject
channel post's channel chat id, so comments in a linked discussion group and
nested replies share `telegram:channel:-1001111`. Mastodon has no channels and
omits the key, so the core falls back to the silo account's stable identity:
`mastodon:mastodon:instance.example:123`, or `mastodon-work:mastodon:instance.example:123` for an alias.
Only an omitted key falls back to the account identity; a supplied key must be
a non-empty string, and a supplied blank key is rejected.
Scopes are independent of the current bot connection; disconnecting,
reconnecting or replacing the account preserves every entry.

### Extension-wide entries

Telegram accepts the canonical extension-wide scope `telegram:*` for add,
remove, filter and list management. Its row has the ordinary blocklist shape:
extension id `telegram`, native channel key `*`, the canonical author identity
and a creation time. Adding it immediately refuses that author identity's newly
observed direct comments in every Telegram broadcast channel tracked by the
instance, including channels tracked later. The author identity match remains
exact and case-sensitive: for example `telegram:private:520334623` matches only that
numeric user id. A per-channel Telegram entry such as
`telegram:channel:-1001111` remains supported and keeps covering only its own
channel, independently of the extension-wide entry.

Telegram operator entries use the four canonical author identities:
`telegram:private:<user id>` for users and bots,
`telegram:group:<dialog id>` for basic groups,
`telegram:supergroup:<dialog id>` for supergroups, and
`telegram:channel:<dialog id>` for broadcast channels. Older bare numeric
identities such as `telegram:520334623` are not aliases and match nothing.

Telegram is the only built-in extension that accepts wildcard management input.
Wildcard scopes for Mastodon and every other extension (`mastodon:*`, a
configured alias such as `mastodon-work:*`, or any other `<extensionId>:*`) are
rejected with the ordinary validation error (`400` through the admin API and
CLI; the Blocklist page shows the API message and keeps the submitted values)
and store nothing. Mastodon's
account-scoped entries continue to work unchanged. Admission consults an
extension-wide entry only for the interaction's own extension: an entry under
one extension never matches another extension's identically named author, and
another author is never affected.

Extension-wide blocking is prospective, exactly like a per-channel entry.
Adding or removing `telegram:*` never modifies an already-recorded interaction,
its source page, ETag, targets or delivery state and triggers no resend. Those
records keep updating, retrying and delivering through their ordinary
lifecycle. A refused new observation creates no interaction record, source
page, target, author record, avatar job or Webmention. Removing the entry lets
later observations propagate; it does not backfill comments refused while the
entry existed.

Entries match the extension's canonical author identity exactly and
case-sensitively: for example `telegram:private:520334623` or
`mastodon:instance.example:123`. A display name, username, differently-cased
value or pattern never matches.
Management input trims the author identity; blank author identities, empty or
whitespace channel keys and malformed scopes are rejected with `400` naming the
problem.

### Telegram private-chat commands

A real Telegram user can send the bot a newly sent, non-forwarded private
message containing `/webmention_off`, `/webmention_on`, `/webmention_status`
or `/help`, or tap the matching private-chat menu entry. The two blocklist
commands use the sender's own canonical author
identity (`telegram:private:<numeric user id>`), matching that user's comment
author identity, and operate the same account blocklist
as the admin page, API and CLI; no separate author preference is stored. An
operator can use the commands for their own Telegram author identity.
`/webmention_off` adds the extension-wide `telegram:*` entry when it is absent
and leaves existing per-channel entries in place; when only per-channel entries
exist it still adds the wildcard and reports newly disabled. `/webmention_on`
removes the author's `telegram:*` row and every per-channel Telegram row with
the same exact author identity in one atomic transition. Operator-added entries
are ordinary rows with no origin or provenance, so `/webmention_on` removes
them exactly like command-added ones. Other authors, other extensions such as
Mastodon, and the sender's other or differently-cased identities are untouched.
`/webmention_status` and `/help` are read-only commands. `/webmention_status`
returns the configured localized status reply for that sender's current
extension-wide state and changes no blocklist entry, interaction, source page,
target or delivery. `/help` returns the configured help text and changes
nothing.

Only a `message` in a private chat from a real, non-bot `from` user and not
forwarded is eligible. `edited_message`, group and channel messages,
forwarded copies, channel posts and other update kinds never become control
requests, status requests or help requests. A group message whose text looks like the command stays on the
ordinary comment path, and a channel post whose text looks like the command
stays an ordinary silo post.

The grammar is fixed English tokens in every language. Trim surrounding
whitespace and split on whitespace; exactly one token is required. That token
is `/webmention_off`, `/webmention_on`, `/webmention_status` or `/help`, ASCII
case-insensitively, optionally with Telegram's attached bot suffix
`@<username>` immediately after the command token. A bare command always
targets the bot it is sent to. A suffixed command
is accepted only when the suffix matches the username returned by this bot's
`getMe` call, ASCII case-insensitively; a bot without a username accepts only
the bare form. Wrong bot suffixes, a suffix after an argument, extra tokens,
arguments, punctuation, abbreviations, hyphen spellings, translated verbs, the
old two-token `/webmention off` and `/webmention on` forms, bare
`/webmention`, and every other private text are invalid: they are consumed
silently with no reply and no state change. Invalid private text may still
follow the pre-existing ordinary comment path where it resolves a tracked
channel post; recognized commands never become comments. Commands keep this
fixed English syntax in every configured language; only the menu descriptions
and configured replies are localized. See
[Language selection and menus](#language-selection-and-menus) for how the
reply block is selected and how luigi registers the private-chat
`webmention_off`, `webmention_on`, `webmention_status` and `help` menu.

An eligible `/help` sends exactly one plain-text private `sendMessage` to the
sender containing the selected language block's `helpText` verbatim. No
`parse_mode` is set, nothing quotes the instruction, newlines and surrounding
characters are preserved, and there is no interpolation, generated prefix or
suffix. `/help` performs no blocklist read, write, transition or outcome
computation: it works when the author is enabled or disabled, before the
author's first comment, and for every real Telegram user including the operator,
and it never changes an interaction, source page, target or delivery. Its
language comes from the eligible message's `from.language_code` through the
same lowercase primary-subtag selection and `default` fallback as confirmations,
read fresh for every command and never stored on the author. The fixed token
`/help` is identical in every language.

An eligible `/webmention_status` sends exactly one plain-text private
`sendMessage` to the sender: only `chat_id` and `text`, with no `parse_mode`,
reply quoting, `reply_markup`, interpolation or generated prefix or suffix.
The text is the selected language block's `webmentionStatusDisabled` when the
sender's exact extension-wide `telegram:*` entry exists, and
`webmentionStatusEnabled` otherwise. Per-channel entries alone report enabled;
entries for other authors, identities and extensions never affect the answer.
The same author's `telegram:*` entry is shared across every connected Telegram
bot and every tracked channel of this instance, so a query through any bot
reports that one state. The command works before the author's first comment,
for enabled or disabled authors, and for every eligible real user including
the operator. It is read-only: it reads only that one extension-wide entry and
changes no blocklist row, interaction, source page, target or delivery. Language
selection uses the same fresh `from.language_code` primary-subtag rule and
`default` fallback as confirmations and help.

The core applies each transition in Telegram `update_id` order as it consumes
the poll's ordered stream. `/webmention_off` atomically checks for the sender's
own `telegram:*` row and inserts it when absent. Creating the row returns
`newlyDisabled`; an existing `telegram:*` row returns `alreadyDisabled` without
rewriting it, preserving its original creation time. Per-channel entries do not
count as globally disabled. `/webmention_on` atomically deletes the sender's
`telegram:*` row and every per-channel row under Telegram with the exact same
author identity. Removing at least one row returns `newlyEnabled`; having no
Telegram row returns `alreadyEnabled` with no write. The existence check and
removal are one transition, so a concurrent operator write cannot leave a
partial result. Other authors, other extensions and the sender's other
identities are untouched, and entries cover every Telegram bot connection and
every channel tracked by this instance. Within one poll, a comment that
precedes a command is evaluated under the old state and may be admitted; a
comment after that command sees its effect. A batch containing
`/webmention_off` then `/webmention_on` applies both in order: a comment before
the disable command can be admitted, one between the commands is refused, and
one after the enable command is admitted.
A later command never retroactively affects an earlier item, and the final
state of a batch is never applied retroactively to earlier comments. `/help`
and `/webmention_status` are handled at their own ascending update positions
alongside comments and the two blocklist commands; neither changes the state
seen by later elements. A status query observes the state left by commands
earlier in the batch and never the effect of later commands. If reading that
state fails, the error propagates before the cursor is saved: no reply is
sent, the update stays unconsumed and the batch retries on a later poll.

After the transition returns, the Telegram extension sends exactly one
`sendMessage` to the private sender: `webmentionDisabled` after a new wildcard
is created, `webmentionAlreadyDisabled` when the wildcard already existed,
`webmentionEnabled` when at least one Telegram row was removed, and
`webmentionAlreadyEnabled` when the author had no Telegram row to remove. The
configured text is sent verbatim as plain text, with newlines preserved and no
`parse_mode`, markup interpretation, interpolation or generated prefix or
suffix; the reply does not quote the instruction. The confirmation is best
effort for both commands. The reply is selected from the single language block
chosen by the message's `from.language_code` primary subtag (with `default` as
fallback), so a regional tag such as `zh-hans` uses the configured `zh` block
and an absent, unconfigured or unrecognized language uses `default`. A network
error, rate limit or Bot API error from
`sendMessage` is caught and logged as a token-redacted warning; the committed
blocklist change stays, the update is consumed, later work in the batch
continues and there is no automatic retry. Repeating either command sends a
fresh confirmation for the current state (`webmentionAlreadyDisabled` or
`webmentionAlreadyEnabled` after a lost confirmation). A blocklist transition
failure is different: it is not swallowed, no confirmation is sent, the
update's cursor is not saved, and the next poll reads the update again. A crash
or failed cursor save after a committed transition can replay the command and
produce an additional already-in-state confirmation; confirmations are
at-least-once and there is no durable outgoing-message queue.

A `/help` send failure through a network error, a rate limit or a Bot API
rejection is caught: the extension logs a token-redacted warning naming the
author identity and reply kind, the update is consumed, later valid batch
elements continue, and there is no automatic retry on later idles. Repeating
`/help` makes a fresh attempt. A failed blocklist transition earlier in the
same batch still aborts the poll before its cursor is saved, so the later
`/help` update stays unconsumed and is retried with the batch.

A `/webmention_status` send failure through a network error, a rate limit or a
Bot API rejection is caught: the extension logs the token-redacted warning
`Telegram status reply failed` with the author identity and computed `status`,
the update is consumed, later valid batch elements continue, and there is no
automatic retry on later idles. Repeating `/webmention_status` makes a fresh
attempt. A failed read or a failed blocklist transition earlier in the same
batch still aborts the poll before its cursor is saved, so the status update
stays unconsumed and is retried with the batch.

The effect is prospective for both commands, exactly like operator-managed
entries. Already recorded interactions keep their source pages, ETags, targets
and delivery states; pending retries, edit-triggered redelivery and manual
resends continue. Refused observations create no interaction, page, target,
author record, avatar job or Webmention. Re-enabling admits only newly
observed comments: comments refused while the author was off are not
backfilled, and Telegram updates already consumed are not replayed. Entries
and their removal survive disconnection, reconnection, token replacement and
service restart, and `/webmention_off` covers Telegram channels tracked later.

Structured logs may name the author identity, outcome, scope and affected or
removed entries, but never the raw private-message text, configured
confirmation text, configured status reply text, configured help text or bot
token. A `/help` request logs a generic configured-reply event with the author
identity and reply kind. A `/webmention_status` request logs the core's
`account status event read` with the author identity, computed status and
extension-wide scope; it logs no blocklist control event and never logs the
opaque reply reference. The confirmation, status and help failure warnings use
the extension's existing token redaction for Bot API diagnostics.

### Suppressing your own interactions

The connected account's own **author identity** is an ordinary entry: add or
remove it through the Blocklist tab, the admin API or the CLI like any other
author. No entries are added automatically on upgrade. Silo posts, visibility
and Telegram direct-comment eligibility stay separate gates ahead of the
blocklist.

- **Mastodon.** The stable author identity is
  `mastodon:<instance host>:<account.id>`, for example
  `mastodon:instance.example:123`. An interaction without a native channel key
  falls back to the account-scoped channel scope
  `mastodon:mastodon:instance.example:123`. An aliased extension uses its own
  extension id as the scope prefix, so `mastodon-work` has the scope
  `mastodon-work:mastodon:instance.example:123` with the same author identity.
  One entry covers the account's future public self-replies, self-favourites
  and self-boosts in that scope. A top-level post by the same account remains
  classified as `silo-post` either way.
- **Telegram.** Telegram authors use one of four canonical author identities:
  `telegram:private:<user id>` for users and bots,
  `telegram:group:<dialog id>` for basic groups,
  `telegram:supergroup:<dialog id>` for supergroups (including anonymous
  administrators), and `telegram:channel:<dialog id>` for broadcast channels.
  Each is `telegram:` plus the shared author native id. Older bare numeric
  identities such as `telegram:900` name no author and select no account; they
  have no compatibility alias. The connected bot's **silo account identity** is
  its canonical author identity, `telegram:private:<bot user id>`, used for
  account binding and credentials. Your personal account is
  a different author, `telegram:private:<personal user id>`; blocking one never
  blocks the other. The scope is per channel,
  `telegram:channel:<channelChatId>` (for example `telegram:channel:-1001111`),
  so add an entry in each channel where you want bot-authored,
  personal-authored, group-authored or channel-authored comments suppressed,
  or add the extension-wide scope `telegram:*` to cover every tracked Telegram
  channel at once, including channels tracked later. A comment stays unaffected
  by an entry under another channel's scope. The connected bot's author
  identity and your personal identity remain separate entries under either
  scope.

The blocklist is prospective. Add entries intended to suppress future
self-interactions before the first poll under this policy: a later entry leaves
already recorded interactions, source pages, targets and deliveries untouched.
Interactions refused in the past are not backfilled, and Telegram updates
already consumed are not replayed.

### Management API

All routes sit under the configured admin root and use the existing
`Authorization: Bearer` management-token header or cookie authentication; a
missing or invalid token gets `401` in the standard error envelope. The
Blocklist tab at `<admin root>/blocklist` lists, filters, adds and removes the
same entries through its native browser module. The page itself is only an Eta
shell; the module and the CLI call the same RESTful resources below.

- `GET <admin root>/api/blocklist-entries[?scope=<scope>]` lists stored entries in
  deterministic `(extensionId, channelKey, authorIdentity)` order, optionally
  filtered to one channel scope:
  `{"items":[{"scope":"telegram:channel:-1001111","extensionId":"telegram","channelKey":"channel:-1001111","authorIdentity":"telegram:private:520334623","createdAt":"2026-01-01T00:00:00.000Z"}]}`.
  Filtering by `scope=telegram:*` returns only the extension-wide entries.
- `POST <admin root>/api/blocklist-entries` with JSON
  `{"scope":"...","authorIdentity":"..."}` stores the entry idempotently. A new
  entry answers `201` with a `Location` header whose
  `/api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}` path
  segments are URL-encoded, and the body is the entry resource in the shape
  above. Adding an existing tuple answers `200` with the existing entry and its
  original creation time. The scope's extension id must be registered in the
  running service's configured registry. Posting
  `{"scope":"telegram:*","authorIdentity":"telegram:private:520334623"}` stores the
  extension-wide entry. A wildcard scope for any other registered extension is
  rejected with `400` and writes nothing.
- `DELETE <admin root>/api/blocklist-entries/{extensionId}/{channelKey}/{authorIdentity}`
  addresses one entry by its natural composite key with every segment
  URL-encoded. It answers `204` when the entry was removed and `404` when no
  such row existed. Repeating a remove is harmless. Deleting `telegram:*`
  removes only the extension-wide entry; per-channel entries for the same
  author stay stored.

Malformed JSON, a missing or wrong-type field, a blank required field, an
unknown field, an unexpected or repeated query key, a malformed scope and an
unknown extension id answer `400` in the standard error envelope and perform no
write. Schema failures carry `code` and a `validation` array; JSON fields keep
their declared types, while domain validation keeps its own messages.
Unsupported methods and other unknown paths answer Fastify's standard JSON
`404` without an `Allow` header.

### CLI

The CLI sends the same requests to the running service, so the single service
process owns every write:

```sh
node src/cli.ts blocklist add 'telegram:channel:-1001111' 'telegram:private:520334623' --config ./luigi.config.json
node src/cli.ts blocklist list 'telegram:channel:-1001111' --config ./luigi.config.json
node src/cli.ts blocklist list --config ./luigi.config.json
node src/cli.ts blocklist remove 'telegram:channel:-1001111' 'telegram:private:520334623' --config ./luigi.config.json
node src/cli.ts blocklist add 'telegram:*' 'telegram:private:520334623' --config ./luigi.config.json
node src/cli.ts blocklist list 'telegram:*' --config ./luigi.config.json
node src/cli.ts blocklist remove 'telegram:*' 'telegram:private:520334623' --config ./luigi.config.json
```

`blocklist list [<scope>]` prints one line per entry as
`<scope> <authorIdentity>`, in deterministic
`(extensionId, channelKey, authorIdentity)` order; without a scope it prints
every entry, and with a scope it prints only that scope's entries. An empty
list prints `no blocklist entries`, or `no blocklist entries for <scope>` when
filtered. `blocklist add <scope> <authorIdentity>` confirms with
`added blocklist entry <scope> <authorIdentity>` using the stored, trimmed
identity; adding an existing entry prints the same confirmation. `blocklist
remove <scope> <authorIdentity>` prints `removed blocklist entry <scope>
<authorIdentity>`, or `no blocklist entry for <scope> <authorIdentity>` when
nothing existed, and exits `0` either way because removal is idempotent.

An invalid scope spelling, blank author identity, unknown extension id or
other API error makes the CLI exit non-zero with the service's message naming
the problem, and stores nothing. The commands share the existing admin client
behavior for `--config` / `-c`, the subdirectory base path from `publicUrl`,
the management token from `LUIGI_ADMIN_TOKEN`, and the service-not-running
error, and they never open SQLite directly. Writes take effect for subsequent
observations immediately, with no restart. A new interaction from a blocked
author in that scope, including the
connected account's own author identity, produces no interaction record, source
page, target, author record, avatar job or Webmention: it is counted in the
poll's `suppressed` total, appears in the process-local `Examined` window with
the blocklist reason, and logs `interaction produces no Webmention` with
`reason`, `channelScope` and `authorIdentity`. Non-public refusals keep their
existing reason, precedence and log/examined fields and carry no
`channelScope`; only blocklist refusals carry it. There is no separate
own-action refusal reason.

The same admin API, CLI and UI validation apply to `telegram:*`: add, list,
filter and remove accept it for Telegram. A wildcard scope for any other
extension exits the CLI non-zero with the service's validation message and
stores nothing. Removing only `telegram:*` leaves per-channel rows in place; a
refusal caused by either kind of entry carries the interaction's own
`channelScope` (`telegram:channel:<channelChatId>`) in the examined explanation
and log, with the unchanged reason `author is blocklisted for this channel`.

Blocking is prospective. Adding an entry does not delete or alter existing
interactions, source pages, targets or delivery states and triggers no resend;
existing interactions keep updating, refreshing, tombstoning and delivering
normally. Removing an entry does not resurrect anything that was refused, but
a later observation of the same item can be recorded (a Mastodon poll may see
the same item again; Telegram's update stream is one-shot in the ordinary
case). No blocklist entries are seeded on upgrade, and earlier own-action
refusals were never stored as interactions; there is no backfill or replay of
those observations. Add entries for the connected identity before the first
poll when you want your own future interactions suppressed. A write that
actually inserts a row logs the structured lifecycle event
`account blocklist entry added`, and a removal that actually deletes a row logs
`account blocklist entry removed`, both with the channel scope and author
identity, and neither ever logs the admin token. Repeating an add for an
existing entry or a remove for a missing entry changes nothing and emits no
lifecycle event.

## Own sites

Own sites are the configured `ownSites` domains, normalized by the
configuration loader. The Admin Own sites page at `<admin root>/own-sites` is
read-only and renders `GET <admin root>/api/own-sites`, whose body is
`{"items": [{"domain": "example.com"}, ...]}`. `luigi own-sites list` is a
client of the running service and prints one normalized configured domain per
line in config order. Own sites cannot be edited from the browser or API;
change the configuration file and restart the service.

## Scheduled tasks

The service's five recurring passes are exposed as task resources: account
polling, Webmention delivery, own-site discovery, author refresh and avatar
work. `GET <admin root>/api/tasks` returns `{"items": [Task, ...]}` and
`GET <admin root>/api/tasks/{taskId}` returns one task; an unknown id answers
`404`. Each task has `id`, `label`, `enabled`, `forceSupported`, `kind`,
`intervalMs`, `running`, `pendingWake`, `pendingForce`, `nextCheckAt`,
`nextDueAt`, `lastStartedAt`, `lastFinishedAt`, `lastSummary`, `lastError`
and `disabledReason` (null when there is no explanation). The Tasks page at
`<admin root>/tasks` renders this state, offers Run now for each task and
offers Force full run only where `forceSupported` is true, showing
`disabledReason` for a task without a loop.

`POST <admin root>/api/tasks/{taskId}/runs` accepts an optional JSON body
`{"force": true|false}` and returns `202` with `{"task": Task}` without waiting
for the pass. An unknown task answers `404`, a disabled task `409`, and
`{"force": true}` for a task that does not support force answers `400`. A
missing body or `{}` is an ordinary run, and `force` must be a real JSON
boolean. The Tasks page polls the task resource while any task is `running`
or `pendingWake`; there is no task CLI command and no task data is persisted
in the browser page.

## Bind, proxy, and admin boundary

The service binds the configured listener. `listen` accepts any host name or IP
literal and validates only `host:port` syntax and the port range. The bind
address determines where the listener is reachable: loopback serves the local
machine, a LAN address serves that internal interface, a public address serves
that public interface, and a wildcard listens on every interface the host has.
The deployment's firewall, security group, or container network must restrict
the port to the networks that should reach it.

The intended public face is a deployment-provided reverse proxy. It forwards
**only** the source-page prefix to the listener: `/i/` for a root deployment
and `<subdirectory>/i/` when `publicUrl` has a path. Source pages are public
because a Webmention
receiver fetches `<publicUrl>/i/<opaqueId>` to verify a mention. Every admin
route, including the browser UI and JSON API, lives under the configured base
path plus `/admin`. A root deployment uses `/admin`; `publicUrl =
https://example.com/luigi` uses `/luigi/admin`.

The reverse proxy controls only requests sent to it. Clients can connect
directly to the listener whenever the network permits it, regardless of the
proxy's `/i/` rule. A loopback `listen` keeps the admin surface on the machine
running `luigi`. Any other listener also serves the admin routes wherever that
address is reachable, still guarded by `LUIGI_ADMIN_TOKEN`; keep admin paths out
of the public proxy and limit who can reach the listener port. The admin token
and cookie cross a non-loopback network over plain HTTP, so restrict it to a
trusted or isolated network. A reverse proxy on the same host can keep using
`127.0.0.1:8731`.

Samples live in [`docs/reverse-proxy/`](reverse-proxy/):

- [`Caddyfile.example`](reverse-proxy/Caddyfile.example) matches `path /i/*`,
  proxies those requests to `127.0.0.1:8731`, and answers everything else with
  `404`.
- [`nginx.conf.example`](reverse-proxy/nginx.conf.example) proxies only
  `location ^~ /i/` and answers `location /` with `404`.
- [`Caddyfile.subpath.example`](reverse-proxy/Caddyfile.subpath.example) serves
  `publicUrl = https://example.com/luigi` by forwarding only `/luigi/i/*`.
- [`nginx.conf.subpath.example`](reverse-proxy/nginx.conf.subpath.example) is
  the matching nginx layout for `/luigi/i/`.

None of the samples forwards an admin path, whether `/admin` or
`/luigi/admin`. Keep that boundary when adapting the proxy: forwarding the
admin root would expose the token-guarded admin surface to the public. When the
public host already serves a site, keep its existing routes and add only the
source-page location for `luigi`. The automated check reads all four sample
files and asserts that each has exactly one proxy destination, inside the
source-page matcher, and that the fallback answers `404`.

When the reverse proxy runs on another internal host or container, bind a LAN
address or wildcard and point only the source location at it. For example:

```json
{
  "listen": "192.168.1.10:8731",
  "publicUrl": "https://example.com/luigi"
}
```

The subpath Caddy sample then changes only its upstream to `reverse_proxy
192.168.1.10:8731`, and the nginx sample to `proxy_pass http://192.168.1.10:8731;`.
Both still match only `/luigi/i/*`. With `listen` set to `0.0.0.0:8731` or
`[::]:8731` inside an isolated container network, do not publish that port to
the public interface.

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
configuration may preserve the prefix (as the subpath samples do) or strip it
before forwarding. Both reach the same permanent page. The public proxy matches
only the `/luigi/i/` prefix; `/luigi/admin` and every other path are outside
the public surface.

With the example `listen` of `127.0.0.1:8731`, the admin root for this
deployment is `http://127.0.0.1:8731/luigi/admin`. With
`listen = 192.168.1.10:8731`, it is `http://192.168.1.10:8731/luigi/admin`; with
a wildcard bind, `luigi link` prints `http://127.0.0.1:8731/luigi/admin` (or
`[::1]`). The admin cookie uses `Path=/luigi/admin`, and the pages, client
module entries, redirects and JSON API used by the CLI all keep the prefix.

The OAuth callback uses the same management address:
`http://127.0.0.1:8731/luigi/admin/oauth/callback` for loopback,
`http://192.168.1.10:8731/luigi/admin/oauth/callback` for that LAN listener, and
the loopback form for a wildcard listener. For this deployment the unprefixed
admin path `/admin` is `404`; source pages keep both their prefixed and internal
routes.

## Silo interaction rules

### Mastodon

The Mastodon extension turns only a direct comment into an `in-reply-to`
interaction: the reply's immediate parent (`in_reply_to_id`) must be one of
your tracked silo posts. A reply to another comment stays in the poll but is
classified as nothing, so it counts in the poll's `dropped` total and creates
no interaction, source page, target, avatar job or delivery. This rule applies
to polls and source page refreshes. Favourites and boosts remain `like-of`
and `repost-of` interactions, and a direct comment that also quotes another
status remains one `in-reply-to` interaction with its quote links. Nested-reply
pages published before this rule keep their permanent URLs, stored profiles,
avatars and pending work unchanged.

Your own public replies, favourites and boosts under your tracked posts are
considered like any other author's public interaction: they propagate and get
source pages unless your stable Mastodon author identity is listed in the
account blocklist. Top-level posts by your account are still classified as
`silo-post` and never get a source page.

### Telegram

The extension long-polls the Bot API and persists the update offset, so a
restart resumes from the last confirmed offset. Telegram declares the
`long-poll` polling mode: every successful `getUpdates`, including an empty
one, re-arms at the extension's two-second floor, which keeps the long poll
almost continuously open and bounds private-chat reply latency to the short
gap between requests. Failures and rate limits retain the normal backoff
instead of retrying at that floor. During polling, with avatar storage configured
it calls `getUserProfilePhotos`, `getChat` (for a `sender_chat`'s ChatFullInfo
photo), and `getFile`, then downloads the returned file path from the configured
Bot API base; without avatar storage polling makes only the `getMe` and `getUpdates`
calls, one `sendMessage` per applied private-chat command confirmation,
`setMyCommands` when registering the configured private-chat menus at service
startup or connect/reconnect and when retrying a transient menu-registration
failure on a later poll, `deleteMyCommands` for a recorded dedicated language
that is no longer configured and when retrying a failed cleanup on a later
poll, and an extra `getMe` only when a private message needs the bot-username
suffix compared, and performs no photo lookup or download during polling.
Registration failures never disable the account or stop comment polling or
delivery. The Bot API has no history or back-fill call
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
comment continue to resolve to the channel post itself. Comments classified as
nothing count in the poll's `dropped` total and are recorded
by the existing `item classified as nothing` log entry; they create no
interaction, source page, target, avatar job, or delivery. A direct comment
authored by the bot itself is an ordinary `in-reply-to` candidate and
propagates unless the bot's author identity is listed in that channel's
blocklist or in the extension-wide `telegram:*` entry; a nested reply authored by the bot is classified as nothing by the
extension. Channel post URLs are recognized in both
`t.me/<channel>/<id>` and private
`t.me/c/<channel>/<id>` form, so a
syndication mapping can point either at the post's own-site link or at the
channel post itself.

For target computation, a Telegram Instant View link is a **link wrapper** on
`t.me`, `www.t.me`, `telegram.me`, `www.telegram.me` or `telegram.dog` whose
http(s) path is `/iv` (trailing slashes allowed) and whose query has a non-empty
`url` parameter naming an absolute http(s) URL. The trimmed decoded value of
`url` is the **link destination**; `rhash` is optional, other query parameters
are ignored and the destination is kept exactly as decoded, including any query
string or fragment. Resolution applies to every link candidate from message or
caption `url` and `text_link` entities, in the comment body and in the links
inherited from the subject channel post. The destination is matched against the
configured own sites, so a plain own-site link and any number of Instant View
links to the same post produce one target row under the existing role priority.
A destination on another site produces no target. Wrong scheme, host or path, a
missing, empty, relative or non-http(s) destination, `tg://` wrappers and
malformed wrappers fall back to the published URL. The parser reads one layer
only, with no network request, no redirects and no recursive unwrapping. The
stored interaction and its content hash keep the published wrapper URL, and
classification, edit detection, deduplication and re-poll behavior are
unchanged. Startup recalculation resolves stored wrapper links the same way: a
targetless interaction is promoted through the ordinary first-page path, an
existing live page gains a missing target, and existing target rows, tombstones
and delivery state keep their rules.

Syndication mapping triggers still compare the raw silo-published reply-to and
quoted-post URLs using `canonicalizeSiloUrl`; Instant View `url` and `rhash`
parameters are never consulted for a mapping match. A mapped target and a
resolved direct target naming the same own-site URL merge under the existing
rules.

An author is the message's `sender_chat` when present and its `from` user
otherwise. A chat-sent message may also carry a placeholder `from` user; luigi
ignores it for identity, profile and avatar. Every effective sender of a
recorded direct comment becomes a shared author with one canonical native id:
`private:<user id>` and `telegram:private:<user id>` for a user or bot,
`group:<dialog id>` and `telegram:group:<dialog id>` for a basic group,
`supergroup:<dialog id>` and `telegram:supergroup:<dialog id>` for a
supergroup or anonymous administrator, and `channel:<dialog id>` and
`telegram:channel:<dialog id>` for a broadcast channel. There are no legacy
numeric native-id aliases. A chat sender keeps the chat title and `@username`
as its text profile and the chat photo from `getChat`'s ChatFullInfo as its
avatar candidate; imported and live available avatar bytes follow the ordinary
author avatar job and reach every live source page. Comments without
`sender_chat` carry the commenter's first and last name, `@username`, and
`https://t.me/<username>` profile link when Telegram supplies them. A channel
post keeps its own `telegram:channel:<dialog id>` identity without creating a
shared author by itself; automatic-forward roots, nested replies, refused
observations and unrecorded messages create no shared author. The bot token stays in the Bot API URL and configured credential only:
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
    "telegram": {
      "commandMessages": {
        "default": {
          "menuDescriptions": {
            "webmentionOff": "Stop sending Webmentions for your comments.",
            "webmentionOn": "Start sending Webmentions for your comments again.",
            "webmentionStatus": "Check whether Webmentions are on or off for your comments.",
            "help": "Show the available commands."
          },
          "helpText": "Use /webmention_off to stop sending Webmentions for your comments.\nUse /webmention_on to start sending them again.\nUse /webmention_status to check whether they are on or off.\nUse /help to show this message.",
          "replies": {
            "webmentionDisabled": "Webmentions are now off for your comments.",
            "webmentionAlreadyDisabled": "Webmentions are already off for your comments.",
            "webmentionEnabled": "Webmentions are now on for your comments.",
            "webmentionAlreadyEnabled": "Webmentions are already on for your comments.",
            "webmentionStatusDisabled": "Webmentions are off for your comments.",
            "webmentionStatusEnabled": "Webmentions are on for your comments."
          }
        }
      },
      "apiBaseUrl": "http://127.0.0.1:8081"
    }
  }
}
```

All four author kinds participate in automatic and manual author refresh. The
extension calls `getChat` with the author's dialog id: the positive user id for
`private:` and the negative dialog id for `group:`, `supergroup:` and
`channel:`. A private lookup requires the returned chat type to be `private`
and keeps the ChatFullInfo photo then `getUserProfilePhotos` fallback. A chat
lookup requires the returned ChatFullInfo id and type to agree with the
native-id prefix and maps `title` and optional `username` to display name,
handle and profile link; its only avatar candidate is the returned chat photo,
and a missing photo preserves the last uploaded avatar. A removed username
clears the handle and profile link on the next successful refresh. A returned
id or type mismatch, or a malformed answer, is a retryable 502 service failure
that writes no profile fields and leaves the author available for ordinary
backoff retries. A definitive missing chat, deactivated account, or Telegram
report that the bot was kicked, removed or is not a member of a group,
supergroup or channel marks the author unavailable: snapshots are preserved,
automatic refresh stops, any pending avatar download or upload job is cancelled
so automatic avatar retries stop too, and no new avatar work is enqueued, while
a later successful observation or manual refresh clears the mark and resumes
the normal schedule. Rate limits, server failures, invalid tokens and unknown
permission errors stay thrown retryable failures under the ordinary backoff.
Profile and avatar updates reach every live source page without staging
Webmention redelivery, and tombstoned pages keep their stored snapshots.

The Bot API keeps undelivered updates for at most 24 hours and exposes no way
to retrieve an expired update. When a successful poll sees an update-id
discontinuity after a gap longer than that, the extension records a loss window
from the previous successful poll to the retention cutoff of the recovery poll;
updates Telegram still retained are delivered and lie outside that window. The
account page says interactions may have been lost in that period, and the
window survives restarts. The Bot API exposes no history or back-fill request;
a missing reply parent that expired before the bot started cannot be recovered
from live updates, and operators can use [Telegram history
import](#telegram-history-import) for comments covered by an exported bundle.

## Telegram history import

Telegram history import records missing direct comments from a
`telegram-history-bundle/v2` ZIP produced by the separate
[telegram-history-exporter](../tools/telegram-history-exporter/README.md).
That README is the handoff for building and installing the Go exporter,
supplying its own `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` application
credentials, QR or phone login with optional two-factor authentication,
encrypted named sessions (`--session`, with the passphrase from
`TELEGRAM_SESSION_PASSPHRASE` or a no-echo prompt) and logout, channel
selection by public `@username` or `t.me/<username>` link or the interactive
chooser over the exporter account's joined broadcast channels, and the export
range options. luigi never performs an MTProto user login, never creates or
fetches a bundle, and the exporter account is separate from the connected
Telegram bot.

The luigi-side workflow is:

1. Connect the Telegram bot that polls the channel and its linked discussion
   group with `luigi connect telegram --config ./luigi.config.json`. Import is
   bound to an existing connected Telegram silo account.
2. Export a complete snapshot of the selected channel's history with the
   exporter, for example
   `telegram-history-exporter export --channel @username --output bundle.zip`.
3. Preview and confirm the bundle from the Admin Interactions page's import
   area (account selector, `.zip` file selection, preview summary, Confirm and
   Cancel; the area shows an empty-state message when no Telegram account is
   connected) or with the CLI:

   ```sh
   luigi telegram import <bundle.zip> [--account <id>] [--yes] [--config <path>]
   ```

   A single connected Telegram account is selected by default; with several
   connected accounts the Admin page requires a selection and the CLI requires
   `--account`. The CLI prints the preview and asks
   `Commit this Telegram history import? [y/N]`; `--yes` skips the prompt.
   `--account` names an existing connected Telegram silo account. An unknown,
   disconnected or non-Telegram account, a missing account with several
   connected ones, or a malformed or mismatched bundle exits non-zero with the
   API message. Cancelling at the prompt prints
   `telegram history import cancelled` and exits 0 without writing.

The behavior rules are under [Telegram history
imports](admin-json-api.md#telegram-history-imports) in the Admin JSON API
behavior document; the field-level contract is in the generated
[Admin JSON API reference](reference/admin-json-api.md):

- `POST <admin root>/api/telegram-imports?accountId={siloAccountId}` uploads
  the raw ZIP as `application/zip` and answers `201` with a `Location` header
  and the preview resource `{id, accountId, status: "previewed", expiresAt,
  summary}`. A preview lives in process memory for ten minutes and is
  one-shot.
- `GET <admin root>/api/telegram-imports/{importId}` reads the preview or
  committed resource. An unknown or expired preview answers `404`.
- `POST <admin root>/api/telegram-imports/{importId}/commits` with an empty
  body revalidates the bound connected Telegram account and the current
  repository state, reclassifies the bundle and answers `200` with
  `{id, accountId, status: "committed", summary}`. Repeating a commit answers
  `409`; a disconnected, removed or non-Telegram bound account answers `409`;
  an unknown or expired preview answers `404`.
- The request body must be a ZIP bundle. Another media type answers `415`.
  Malformed, incomplete, inconsistent or unsafe bundles answer `400`. A body
  or declared expansion over a limit answers `413`.

The ZIP limits are 64 MiB compressed request, 64 MiB uncompressed manifest,
64 MiB total avatar bytes, 1 MiB per avatar and at most 10,000 entries. Only
`manifest.json` and `avatars/<sha256>.<ext>` are allowed; absolute paths,
symbolic links, duplicate paths and unexpected entries are rejected before
any database write. The bundle must be a complete visible snapshot of its
declared range: version, completeness, range coverage, peer kinds and id
ranges, every author and reply reference, thread-to-post mapping, avatar
references and content hashes are validated.

The preview `summary` reports messages, threads, recognised channel posts,
direct comments, automatic forward roots, nested replies, ignored, skipped
existing, blocked, source pages and targets to create, requested range and
actual coverage, and avatar availability. The commit `summary` reports
created interactions, skipped existing, blocked, ignored, source pages created
and targets queued.

Import is create-only: an existing `(siloAccountId, siloItemId)` interaction
is skipped before any content update or author-profile write, repeated imports
are idempotent, and imported records acquire no provenance field or UI marker.
Blocklist admission applies only to new observations. Existing interactions,
source pages, targets and delivery are reused, and an interaction with an
operator tombstone is skipped so offline evidence cannot resurrect it. Import
leaves the polling cursor, last-polled time and loss windows unchanged, and
absence from a bundle never means deletion or stages a tombstone. Channel
posts become silo-post context, only direct comments become `in-reply-to`
interactions, nested or unrelated messages are ignored, media-only direct
comments keep an empty body, reactions and service events stay excluded, and
the effective channel or chat sender becomes the normalized author. Text
profile fields merge into existing author records field by field without
clearing absent values; an `available` avatar is validated and deduplicated by
content hash, while `none` or `unavailable` preserves an existing avatar.

## Source pages and admin views

Source pages are served from the configured listener at `/i/<opaqueId>` and, when
`publicUrl` has a subdirectory, at `<subdirectory>/i/<opaqueId>` with no token.
The URL rendered in each page is built from `publicUrl`. An admitted interaction
is recorded first; while it has no own-site target it is targetless, with no
source page, public URL, target row or delivery. The first target creates the
live page and all of its first target rows in one atomic write. From then on the
URL is permanent and never changes or redirects; removing a link or retracting a
mapping later leaves the page and its target rows in place.
When a mapping or startup recalculation would promote a targetless interaction
without a fresh silo observation, an extension that supports single-item fetch
is asked for the item first. This promotion check is synchronous and separate
from the source page refresh below. A deleted result records a gone interaction
with no source page, public URL, target row or delivery; later recalculations
skip it. A temporarily unavailable result defers promotion to the next
recalculation, while an extension without single-item fetch proceeds from the
stored interaction data. A fresh observation or edit already carries the item
and skips that availability check.

A served page is rendered through the shared Eta templates and carries a strong
`ETag` computed over the actual served UTF-8 HTML bytes. A conditional request
with a matching validator (`If-None-Match` lists, `*` and weak comparison on
`GET` and `HEAD`) gets `304` with the validator and `Cache-Control: no-cache`
retained. A live source page is answered
from its stored snapshot without waiting for the silo. Its subject is
re-observed in the background by a source page refresh. Any GET or HEAD of a
live page, including a conditional request answered with 304 and a visit
through the admin source-page link, enqueues a refresh when none for that
interaction is pending or running and 10 minutes have passed since its last
refresh finished. Refreshes are coalesced per interaction and at most two run
at once. The pending and last-finished state is in memory only: there is no
periodic refresh task, no persisted timestamp and no schema change. After a
restart the first eligible request enqueues a refresh. Remaining refresh work
is cancelled when the service stops.

An available refresh result updates the stored snapshot and uses the ordinary
edit and author-profile rules: editing an interaction updates the page and
re-notifies every target row it ever had, including a target the edit stopped
linking, while a profile-only change refreshes page bytes and ETag without
staging redelivery. Deleting the subject tombstones the page at the same URL
(`410`) and re-notifies those rows with freshly discovered endpoints. A subject
the silo reports temporarily unavailable, or a refresh that throws, leaves the
stored snapshot and page state in place and notifies nobody; a later eligible
request retries after the TTL. A live source page no longer serves a `503`
error page. Each refresh logs `source page refresh started` and `source page
refresh finished` with the opaque id, interaction id, outcome (`ok`, `deleted`,
`unavailable` or `failed`) and duration; a failure also logs the error. The
admin views and Tasks page show no refresh state.

### Operator tombstone

`source_pages.tombstone_cause` records why a page is a tombstone: the closed
values are `silo-deleted` and `operator`, and a live page carries no cause.
The nullable column is part of the fresh version 19 baseline schema. The
repository records and Admin API `sourcePage` resource expose
`tombstoneCause` read-only; the public state vocabulary remains `live` and
`tombstone`.

The Interactions detail page offers `Tombstone source page` only while an
interaction has a live source page. Clicking it shows an inline confirmation
naming the public `410` response and the number of historical targets that will
be re-notified; Confirm issues `DELETE <admin root>/api/source-pages/{pageId}`
and Cancel leaves everything unchanged. On success the page shows a notice
with the queued target count and refreshes the detail to the tombstone state;
a failure shows the API message or the shared session-expired notice and
re-enables the action. The browser client never updates optimistically.
`DELETE <admin root>/api/source-pages/{pageId}` answers `200` with the updated
source page resource (`state: "tombstone"`, `tombstoneCause: "operator"`),
requeues every historical target with endpoint rediscovery and triggers a
normal pending-delivery pass. A repeated DELETE of an existing tombstone is an
idempotent `200` that queues and delivers nothing further. Targetless and gone
interactions have no source page resource, so the action is absent and a
direct request answers `404`. There is no tombstone CLI command, bulk/author
tombstone, restore, or change to `/webmention_off` or ordinary blocklist
additions, which stay prospective.

Both tombstones use the same public effect: the same permanent URL answers
`410`, the rendered body and targets are cleared, the existing deletion notice
and author card stay, and every target the page ever had is re-notified. An
automatic tombstone (`silo-deleted`) keeps its previous behavior, including
later fresh observations and edits updating the interaction or staging target
work. An operator tombstone (`operator`) is terminal for content: every later
poll observation, silo edit (`edited_message`), history import, refresh
attempt, target recalculation or other observation-driven write skips that
interaction without updating its stored snapshot, page, target set or author
profile, and without staging an edit notification. Target delivery state stays
mutable: ordinary attempts and retries follow the existing state machine;
manual resend is offered and accepted for `failed`, `error` and `sent` targets
and withheld for `skipped` and `unsent` targets; a resend re-notifies the
receiver while the page stays `410`.

## Admin pages and browser clients

Call the management root `<admin root>`: that is `/admin` when `publicUrl`
has no subdirectory and `/luigi/admin` when `publicUrl` is
`https://example.com/luigi`. The first visit to `<admin root>?token=…` sets an
`HttpOnly`, `SameSite=Strict` cookie whose path is `<admin root>` and redirects
to `<admin root>` with the token removed from the address. Every Admin page
URL then returns an Eta HTML shell with the shared navigation and an empty
mount; a native browser ES module (served under `<admin root>/client/*.js`
behind the same admin authentication, with no build step) reads and changes
state only through the RESTful Admin JSON API. Eta remains for the shells,
layout, navigation and styles, the OAuth result page, and the public source
page templates; the old Admin data templates and timestamp partial are
removed.

The pages are Accounts at `<admin root>`, Interactions at
`<admin root>/interactions` (and detail at
`<admin root>/interactions/{interactionId}`), Authors at
`<admin root>/authors`, Blocklist at `<admin root>/blocklist`, Mappings at
`<admin root>/mappings`, Tasks at `<admin root>/tasks`, and Own sites at
`<admin root>/own-sites`. The Accounts page shows identity, poll and delivery
facts, interval and disabled, credential or loss-window state, connects
paste-token and bot-token credentials and redirect OAuth flows, and
disconnects through the credential resource. The Interactions page defaults to
interactions with at least one target, offers `?scope=all` for every recorded
interaction including targetless and gone ones, and shows the
examined-without-a-Webmention table in both views. A zero-target interaction
shows the waiting wording "No own-site target yet; no source page has been
created."; a gone interaction shows its deleted-before-page wording. Each
detail shows every target's delivery state, attempts, last reason or error,
status code and endpoint, with Resend on `failed` and `error` targets and
Re-send anyway on `sent` targets; `skipped` and `unsent` targets offer no
resend and answer `409` on the resends subresource. The detail page also
offers the operator tombstone action described under [Operator
tombstone](#operator-tombstone), and the top of the Interactions page carries
the bundle import area described under [Telegram history
import](#telegram-history-import). The Authors, Blocklist, Mappings, Tasks
and Own sites pages are described under their sections.

Browser client modules fetch with the admin cookie, never reading or storing
the management token. They show loading text while a resource is read, disable
submit buttons during requests, show the API `message` on errors while
preserving submitted form input, re-read the affected resources after success
and never update optimistically. A `401` shows a session-expired notice
pointing to `luigi link`. The Tasks page polls its task resource while any
task is running, queued or has a pending wake.

## Syndication mappings

A syndication mapping pairs a silo copy (`siloCopyUrl`) with the
own-site post it syndicates (`ownSiteUrl`). Target computation uses the active
mappings, so a like or boost on a mapped copy becomes a Webmention to the
mapped own-site post even when the interaction itself links nowhere on your own
sites. A mapping whose `ownSiteUrl` is not on a configured own site is stored
but never becomes a target.

A manual import document is JSON, either an object with a `mappings` array or a
bare array of `{ "siloCopyUrl": "...", "ownSiteUrl": "..." }` entries; both URLs
must be absolute `http(s)` URLs:

```json
{
  "mappings": [
    {
      "siloCopyUrl": "https://mastodon.example/@you/123",
      "ownSiteUrl": "https://example.com/posts/hello/"
    }
  ]
}
```

`luigi mappings import <file>` is a client of the running service: it
pre-validates the whole local batch, sends it to
`POST <admin root>/api/syndication-mappings/imports`, and the service writes the
mappings (and retargets existing interactions) in its one process. A malformed
file or entry is reported naming its position and field, and imports nothing.
Duplicate pairs within a batch or across repeated imports collapse to one
mapping per pair; the import endpoint is an idempotent upsert with the 1 MiB
request limit. A manually imported mapping and a discovered mapping for the same
pair are one record; when discovery stops seeing its link the discovered claim
is retracted and stops being used, while manual claims stay active and existing
records are kept.

`luigi mappings import <file>` prints `imported N syndication mappings` after
the import. The Admin import form posts the pasted or locally loaded document
to the same imports resource within the 1 MiB request limit, shows
`Imported N mapping(s)` on success (including zero for `[]`) and keeps the
textarea input when the API answers `400`.

## Discovery

The running service also fills the mapping store from the user's own sites. It
runs a discovery pass at startup and then every 15 minutes, in the same process.
For each configured own-site domain it fetches the identity page at
`https://<domain>/`, follows `rel="feed"` and feed-like `rel="alternate"` links
(HTML h-feeds, Atom, and RSS), and follows `rel="next"` entries or an HTTP
`Link` header to paginate a large feed. Each feed page is parsed on a worker
thread and processed before the next page is fetched.

Entries are ordered by update time, then publication time. A syndication link
on the feed copy (`u-syndication` or `<link rel="syndication">`) is used without
fetching the own-site post URL; when the feed copy has none, the crawler fetches
that URL and reads both its `rel="syndication"` links and its h-entry
`u-syndication` links. Examined own-site post pages and their readings are
persisted: a page found to have no syndication link is not fetched again while
its feed entry is unchanged, and a changed feed update stamp re-checks it. A
removed link retracts its discovered claim, a post that disappears from the feed
is re-checked, and existing mapping, interaction, source-page, and target rows
survive.

The Admin Mappings page at `<admin root>/mappings` is an Eta shell whose native
client module reads `GET <admin root>/api/syndication-mappings` and renders the
total and active counts, the last discovery time, and each mapping's URLs,
active state, manual/discovered claims and updated time. Its import form accepts
pasted JSON or one local `.json` file loaded into the same textarea; an explicit
submit posts the document to
`POST <admin root>/api/syndication-mappings/imports`. `luigi mappings list`
prints the same collection from the terminal: the first line is
`N syndication mappings, M active, last discovery <ISO|never>`, followed by one
line per mapping `<active|inactive> <ownSiteUrl> <siloCopyUrl> manual=<yes|no>
discovered=<yes|no> updated=<ISO>`, or `no syndication mappings` when empty.
The old `import-mappings` command and the old `/api/mappings` routes are
removed.

## Logs and diagnosis

`serve` writes every operational log line to both standard error and a rotating
file owned by `luigi`. Both destinations use one shared formatter:

`<UTC ISO-8601 timestamp> [<level>] <message> <json fields>`

For example:
`2026-01-31T09:12:45.123Z [info] poll finished {"siloAccountId":1,...}`.
The timestamp is generated once per event in UTC ISO form. The existing
`[level] message {json fields}` shape follows the timestamp; the structured
object is present only when the event carries data. No ANSI colors, transport
prefixes or winston metadata are added. Structured data is serialized safely:
a value JSON cannot represent falls back to `String()`, and a logging call
never throws into the service. The shared formatter runs once per event and
both destinations emit that same formatted line at the configured level, so
stderr and the file always agree. Secret sanitization happens before the record
reaches the logger, so credentials and the management token stay out of both
stderr and the files.

With no `logging` block, files live under the data directory at
`<dataDir>/logs/luigi-%DATE%.log`; `%DATE%` expands to the local calendar date
`YYYY-MM-DD` and the directory is created automatically. The active file for
the current date is ordinary uncompressed text, appended to on restart. The
default per-file ceiling is 20 MiB (`maxSize: "20m"`), retention is 14 days
(`maxFiles: "14d"`), and rotated archives are gzip-compressed
(`zippedArchive: true`). `winston-daily-rotate-file` rotates on a calendar date
change and when the active file exceeds the size ceiling; size rotation adds a
numeric suffix before an optional `.gz` extension, for example
`luigi-2026-01-31.log.1.gz`. Rotation and live retention belong to the
transport and its audit: expired files are removed according to `maxFiles`.
When `zippedArchive` is true, every rotated archive is compressed to a complete
`.gz` file and its plain rotated original is removed, including for a burst of
log writes; expired `.gz` archives are removed with their retained identity.
At startup only, older matching rotated files that the transport did not audit
(for example files left by an earlier run) are reconciled once with the same
policy: day-based retention compares modification time with the cutoff, and
count-based retention reserves one slot for the active file and keeps the
newest remaining archive identities. A plain rotated file and its `.gz` sibling
count as one identity. This startup pass never removes today's active file.

`logging` is an optional top-level object whose fields are all optional:

| Field | Default | Accepted value |
| --- | --- | --- |
| `directory` | `<dataDir>/logs` | Non-empty path. A relative path resolves against the config file's directory, the same base as `dataDir`; the parsed value is absolute. |
| `fileName` | `luigi-%DATE%.log` | Plain file name containing `%DATE%`. Path separators, traversal, absolute paths, and invalid file-name characters fail startup. |
| `level` | `info` | `debug`, `info`, `warn`, or `error`. Both transports share the level; `debug` events are hidden at the default `info`. |
| `maxSize` | `20m` | Positive size accepted by the rotating transport, with a `k`, `m`, or `g` suffix such as `20m` or `1g`. |
| `maxFiles` | `14d` | Positive retention value accepted by the rotating transport: a file count such as `5` or a day count such as `14d`. |
| `zippedArchive` | `true` | Boolean. `true` gzips rotated archives; `false` keeps plain rotated files. |

Invalid `logging` values fail startup naming the offending setting path (for
example `logging.maxSize`), before any log directory or file is created. Unknown
keys inside `logging` (for example `logging.maxfile`) are also rejected naming
the unknown path rather than being silently ignored. The configuration is read
once at startup; edit the file and restart `serve` to change logging settings.

Startup resolves and creates the log directory and opens the active log file
for append before the service binds its listener, and before it takes the
data-directory lock. A directory that cannot be created, a path blocked by a
regular file, or a log file that cannot be opened for append fails `serve` with
an error on standard error naming the resolved path. The failed start leaves
no listening line, listener, or data-directory lock behind. Runtime write or
rotation errors are reported on stderr directly, without recursively feeding
the failure back through the file logger. On graceful shutdown (`SIGINT`,
`SIGTERM`, or the CLI's injected abort signal) the service stops its loops,
listener, repository, and lock, then waits for pending log writes and closes
the transports, including any pending archive compression, so the final
lifecycle records reach disk; closing is idempotent.

Only `serve` creates service log files. Other CLI commands keep their existing
stdout/stderr behavior and create no log files. Programmatic
`startService`/`startConfiguredService` callers may inject their own `Logger`;
an injected logger remains authoritative and no file transports are
constructed.

External log shipping remains supported by reading the files in the configured
log directory or capturing stderr with the process supervisor, service journal,
or a collector. The CLI's stdout carries command output and the management
link. No remote transport is built in.

The operational events are:

- **Polls.** `poll finished` is an `info` event for each successful poll. It
  carries `siloAccountId`, `extensionId`, `identity`, the counts `fetched`,
  `siloPosts`, `created`, `updated`, `unchanged`, `dropped`, `suppressed`, the
  minted source-page opaque ids, created target URLs, the delivery summary, and
  `cursorChanged`. `poll scheduled` records the new `intervalMs`, previous
  interval, `nextPollAt`, and cadence outcome. `poll failed`, `silo account
  disabled`, `stored credential cannot be decrypted`, and `silo account needs
  its credential entered again` record the account and extension along with the
  error or reason. The last event is the scheduler's fallback when a credential
  failure is raised outside the poll pipeline. `loss window recorded` is a
  `warn` event with the account, extension, and every newly observed `from`,
  `to`, and `reason`; it is the log evidence that comments may have been lost
  during an outage, and replaying the same window logs nothing new.
- **Why an interaction produced nothing.** `item classified as nothing` identifies
  the account, extension, and `siloItemId` for an item the extension says has
  nothing to propagate. `item is a silo post and produces no Webmention` names a
  silo post. `interaction produces no Webmention` names a refused item and its
  `reason` (for example, `not public on the silo` or
  `author is blocklisted for this channel`), along with `type`, `authorIdentity`,
  and `siloPermalink`. A blocklist refusal additionally carries `channelScope`; the
  non-public refusal carries no `channelScope`. A refusal caused by an
  extension-wide entry still reports the interaction's own channel scope
  (`telegram:channel:<channelChatId>`); the wildcard is the stored management
  scope, not a separate refusal reason or examined scope.
  `interaction produced no targets` records a
  propagatable interaction whose links and active mappings reach no configured
  own site, with `siloAccountId`, `extensionId`, `siloItemId`, `siloPermalink`, and
  counts of remaining and previously notified targets. The admin UI's
  `Examined` explanation is process-local; the log is the record that survives a
  restart.
- **State transitions.** Account lifecycle logs are `silo account connected`,
  `silo account reconnected`, and `silo account disconnected`. An interaction
  log is `interaction created` or `interaction updated`, with its id, account,
  extension, `type`, author identity, `siloPermalink`, source page, and target
  counts; the source-page fields are `null` while the interaction is targetless.
  A source page logs `source page minted` when its first target creates it and
  `source page tombstoned`, with the interaction, opaque id, public `sourceUrl`,
  and previous/current state. A targetless interaction logs no mint. A
  background source page refresh logs `source page refresh started` and
  `source page refresh finished` with the interaction, opaque id, outcome
  (`ok`, `deleted`, `unavailable` or `failed`) and duration; a failure also
  carries the error. A new
  targetless interaction found deleted during a mapping or startup promotion
  logs `interaction marked gone` with the interaction, account, extension,
  `siloItemId`, previous state `targetless`, state `gone` and the reason; a
  promotion deferred by an unavailable or failed availability check logs a
  `warn` event. A new
  target logs `target created`; a target made due again logs `target queued for
  redelivery` with `previousState`, `state: "unsent"`, target id, source page,
  and `cause` (`interaction edited`, `subject deleted`, `operator tombstone`
  or `manual resend`).
  Blocklist management logs `account blocklist entry added` only when a row is
  inserted, and `account blocklist entry removed` only when a row is deleted,
  with the canonical `channelScope`, `extensionId`, `channelKey`, and
  `authorIdentity`; a removal carries `removed: true`. An extension-wide entry
  logs `channelScope: "telegram:*"`, `extensionId: "telegram"` and
  `channelKey: "*"`. Duplicate adds and
  missing removals are no-ops that emit no lifecycle event.
  An applied private-chat command logs `account blocklist control applied` with
  the author identity, `intent` (`"disable"` or `"enable"`), `outcome`
  (`newlyDisabled`, `alreadyDisabled`, `newlyEnabled` or `alreadyEnabled`),
  `channelScope: "telegram:*"`, and the stored `entry` with `created` for
  disable or the `removed` entries for enable; the pipeline also logs `account
  control event applied` with the account, author identity, intent, outcome
  and extension-wide scope. A `/webmention_status` request reads the blocklist
  without writing it and logs `account status event read` with the account,
  extension, author identity, `status` (`"enabled"` or `"disabled"`) and
  extension-wide scope; it logs no blocklist control event and never logs the
  opaque reply reference. Its missing extension write-back logs `account status
  reply is not supported by the extension`, and an unexpected thrown write-back
  logs `account status reply failed` with metadata only. A `/help` request logs
  the pipeline's `configured reply event received` with the account, extension,
  author identity and `replyKind: "help"`; a missing extension write-back logs
  `configured reply is not supported by the extension`, and an unexpected thrown
  write-back logs `configured reply failed` with metadata only. A confirmation
  that cannot be sent logs the `warn` event `Telegram command confirmation
  failed` with the author identity, outcome and token-redacted Bot API
  diagnostic; a `/help` reply that cannot be sent logs the `warn` event
  `Telegram help reply failed` with the author identity, `replyKind: "help"` and
  token-redacted Bot API diagnostic; a status reply that cannot be sent logs
  `Telegram status reply failed` with the author identity, computed `status`
  and token-redacted Bot API diagnostic. None of these events contains raw
  private-message text, configured confirmation text, configured status reply
  text, configured help text or the bot token.
- **Delivery attempts.** Every attempt ends with an `info` event named
  `delivery attempt`. It carries `targetId`, source-page id/opaque id/source
  URL, `targetUrl`, `previousState`, `state`, `attempts`, `endpoint`,
  `statusCode`, `statusUrl`, `reason`, `error`, `nextAttemptAt` when a retry is
  scheduled, and whether the attempt forced endpoint rediscovery. `reason` and
  `error` distinguish no endpoint found, a destination rejection, and temporary
  unreachability; `state` is one of `sent`, `skipped`, `failed`, or `error`.
  Transport warnings (`no endpoint advertised`, `webmention accepted`, and so on)
  add the discovery and receiver detail around that outcome.
- **Discovery and maintenance.** `discovery run complete` records the run time
  and counts. `syndication mapping claimed` records a manual mapping with
  `mappingId`, `siloCopyUrl`, `ownSiteUrl`, and `claim`. `syndication mapping
  reading applied` records discovery's `ownSiteUrl`, `siloCopyUrls`, `claim`,
  and `state` for one own-site post. `initialized database schema` records
  creation of the fresh version 19 schema at startup.
  Avatar work logs `avatar job enqueued`, `avatar download attempted` /
  `failed` / `recovered`, `avatar upload attempted` / `failed` / `recovered`,
  and `avatar permanently discarded`, with job, interaction, account, mode,
  attempt and next-attempt fields and no credentials, tokens or image bytes.
  An unexpected HTTP failure logs `http request failed` with the complete error
  once through Winston and answers only the generic standard `500`; the
  request logger stays Pino-free. Background-loop failures are logged with
  their error through the same logger.

## Local demonstration

The full journey runs against fake applications on loopback with no real
credentials and no external network access:

```sh
npm run demo
```

The demo creates a temporary workspace, writes a complete config and a fresh
encryption key, starts the real service, connects a fake silo account through
the real CLI paste-token flow, publishes a fake like, waits for the scheduler to
poll it, serves its permanent source page, delivers the Webmention through the
real transport to a local fake own site, and confirms the account and target in
the loopback admin UI. It prints the source-page URL, delivery outcome,
management link, and interaction view, then stops the service and removes its
temporary workspace. Every run starts fresh, so the same command is repeatable.

To inspect the running demo in a browser, leave it open:

```sh
npm run demo -- --keep-open
```

Open the printed loopback management link. The fake account, interaction, and
sent target are visible in the admin pages. Press `Ctrl+C` to stop. The demo
maps the fake own-site name `own.example` to `127.0.0.1` in its own resolver and
permits only loopback addresses, so it needs no external network.

The automated checks exercise this same path in
`src/demo/local-demo.test.ts`; the deployment and double-start check lives
in `src/service/deployment.test.ts`, and subdirectory URL generation, delivery,
routing, the management link, admin cookie, views, and resend actions are
covered in `src/service/subdirectory.test.ts`. The prefixed redirect flow and
OAuth callback are covered in `src/service/cli-accounts.test.ts`.
Worker-thread feed parsing while a source page is served is covered by
`src/crawler/discovery-crawler.test.ts`.
Run the focused checks with:

```sh
node --test src/demo/local-demo.test.ts src/service/deployment.test.ts src/service/subdirectory.test.ts
```

## Data lifetime

Schema version 19 is the current schema version and the migration baseline. An
empty data directory is initialized directly at the current single-user
version 19 schema, including the `silo_posts` table, the
`extension_registration_ledger` table that stores the per-bot language codes
luigi registered, the `gone_at` interaction column, and the
`source_pages.tombstone_cause` column with its live/tombstone consistency
constraint.

A database marked 16, 17 or 18, any older pre-19 database, and any database
newer than the running build (version 19) is refused without modification.
There is no upgrade path from pre-19 data: all pre-19 databases are recreated.
Stop the service, delete the data directory, start the service again, and
connect the silo accounts again. All pre-19 data is discarded, including data
for deployments that have no Telegram account. Keep `LUIGI_ENCRYPTION_KEY`
available if a copy of the data directory is kept; the same key is required to
read its stored account credentials.

From version 19 onward, every schema change must increment the version and ship
an explicit forward migration script; startup applies pending migrations inside
a transaction. See
[ADR-0040](adr/0040-silo-account-identity-and-schema-baseline-19.md),
[ADR-0029](adr/0029-silo-post-vocabulary-and-schema-baseline.md), and
[ADR-0026](adr/0026-schema-migrations-from-version-14.md).
