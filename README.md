# luigi

A self-hosted service that polls the applications a user has connected, converts
the interactions it finds into Webmentions, and delivers them to the user's own
site — where any Webmention-capable setup already knows how to display them.

Support for each application lives in an extension behind a declared interface,
so adding an application means adding an extension and leaving the core
unchanged. [`docs/extension-author-guide.md`](docs/extension-author-guide.md)
walks through writing one; the `reference` and `hostile` fixtures exercise every
step.

Start with [`GLOSSARY.md`](GLOSSARY.md) for the domain vocabulary and
[`docs/adr/`](docs/adr/) for architectural decisions. Completed and superseded
feature records live under [`archive/`](archive/). Installation, configuration,
the reverse-proxy boundary, logs, and the local demonstration live in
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
[`luigi.config.example.json`](luigi.config.example.json) is the starter sample:

```json
{
  "ownSites": ["example.com"],
  "dataDir": "./data",
  "listen": "127.0.0.1:8731",
  "publicUrl": "https://luigi.example.com",
  "outboundProxy": null,
  "extensions": {
    "mastodon": {
      "instanceUrl": "https://mastodon.social",
      "clientId": "replace-with-your-application-client-id"
    },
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
  },
  "avatarStorage": {
    "endpoint": "https://account-id.r2.cloudflarestorage.com",
    "bucket": "luigi-avatars",
    "region": "auto",
    "keyPrefix": "avatars/",
    "forcePathStyle": false,
    "publicBaseUrl": "https://avatars.example.com"
  },
  "logging": {
    "directory": "./data/logs",
    "fileName": "luigi-%DATE%.log",
    "level": "info",
    "maxSize": "20m",
    "maxFiles": "14d",
    "zippedArchive": true
  }
}
```

The `extensions.telegram.commandMessages.default` block is required by every
`luigi serve` configuration, even when no Telegram account is connected. Beside
it, you can add optional dedicated blocks keyed by two-letter lowercase ISO
639-1 language codes such as `en`, `zh` or `ru`. Every configured block contains all
 eleven values: `menuDescriptions.webmentionOff`, `menuDescriptions.webmentionOn`,
 `menuDescriptions.webmentionStatus`, `menuDescriptions.help`, `helpText` and
 the six replies. The old singular `menuDescription` field is rejected.
 Existing configurations must add `menuDescriptions.webmentionStatus`,
 `replies.webmentionStatusDisabled` and `replies.webmentionStatusEnabled` to
 every language block; without them startup fails naming the first missing
 setting path.
 A missing, partial, blank, wrongly typed, unknown or overlong value fails
 startup naming the complete setting path, including the language code and
 field. A sender's confirmation uses the block selected from Telegram's
 `from.language_code` (lowercased primary subtag, so `zh-hans` uses `zh`);
 missing, unconfigured or unrecognized tags use `default`. Commands stay
 `/webmention_off`, `/webmention_on`, `/webmention_status` and `/help` in every
 language. Each help reply sends the selected block's `helpText` verbatim as
 plain text and changes no blocklist state. Each status reply sends the
 selected block's status reply verbatim as plain text and only reads the
 sender's current extension-wide state.

 For every connected Telegram bot, luigi registers the private-chat
 `webmention_off`, `webmention_on`, `webmention_status`, then `help` menu for
 `default` and each configured language block through `setMyCommands`, with
 that block's four descriptions.
 This replaces operator-configured private-chat command lists, including an
 old `/webmention` entry, in those managed scopes and languages; group menus,
 other scopes and operator lists for unmanaged languages stay untouched.
 Registration runs at service startup and after connect, reconnect or token
 replacement, and a transient failure is retried on later polls.

luigi durably records in the repository which dedicated two-letter languages it
successfully registered for each bot, keyed by the bot's stable Telegram
identity. Removing a configured language takes effect after restart: luigi calls
`deleteMyCommands` for that bot, the `all_private_chats` scope and that language
until the call succeeds, then removes the ledger record. Telegram falls back to
luigi's current `default` menu, a further restart does not repeat the deletion,
and adding the language back registers it again. The record survives disconnect
and token replacement, so a disconnected bot is cleaned when it reconnects with
its current credential. A crash between the Bot API call and the ledger write
safely replays the idempotent set or delete. `default` is always reasserted and
is never recorded or deleted; languages luigi never registered and group or
other scopes stay untouched. Editing text, adding a language or removing one
takes effect after restart.

[`docs/deployment.md`](docs/deployment.md) is the operator reference for every
setting, startup validation, the listener and proxy boundary, and the data
lifetime policy. The deployment guide also carries the complete fresh-machine
procedure.

```sh
LUIGI_ADMIN_TOKEN=<management token> \
LUIGI_ENCRYPTION_KEY=<64 hex characters> \
LUIGI_MASTODON_CLIENT_SECRET=<Mastodon application client secret> \
  node src/cli.ts serve --config ./luigi.config.json
```

Deployment secrets come only from the environment: `LUIGI_ADMIN_TOKEN` and
`LUIGI_ENCRYPTION_KEY` are always required. A configured Mastodon extension
also reads `LUIGI_MASTODON_CLIENT_SECRET` (an alias such as `mastodon-work`
reads `LUIGI_MASTODON_WORK_CLIENT_SECRET`), and optional avatar storage reads
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, with optional
`AWS_SESSION_TOKEN`. The
[deployment guide](docs/deployment.md#deployment-secrets-and-environment-variables)
lists every variable and when it is required.

## Connecting accounts

While the service is running, the other commands are clients of it over the
local admin API. They read `listen` from the configuration file and the
management token from `LUIGI_ADMIN_TOKEN` in the environment:

```sh
luigi link --config ./luigi.config.json
luigi connect <extension> --config ./luigi.config.json
luigi disconnect <account-id-or-identity> --config ./luigi.config.json
```

`connect` follows the extension's declared credential flow. A redirect flow
prints the authorization URL and completes on the admin callback of the running
service; a paste-token or paste-bot-token flow prints the flow's label, hint,
and registration URL before reading the token from standard input. `disconnect`
deletes the stored credential and stops polling that account.

Those commands call the RESTful Admin JSON API under `<admin root>/api/*`
(for example `GET /api/silo-accounts`, `POST /api/authorization-flows` and
`DELETE /api/silo-accounts/{accountId}/credential`). The same API is the
single management capability layer for the Admin pages and the CLI. It uses
cookie authentication for the browser and bearer authentication for the CLI,
returns a single resource as an object and a collection as
`{"items": [...]}` plus metadata, sets `Location` on creation, and uses the
standard `{"statusCode", "error", "message"}` error envelope with `code` and
`validation` where applicable. There is no pagination and no compatibility
layer for the removed RPC paths or HTML form actions. The generated
[Admin JSON API reference](docs/reference/admin-json-api.md) owns methods,
paths, fields, types, optionality, status codes and the error shape; behavior
rules that schemas cannot express are indexed by test in
[`docs/admin-json-api.md`](docs/admin-json-api.md).
The resources cover `/api/health`, `/api/extensions`, `/api/silo-accounts` and
their `credential` subresource, `/api/authorization-flows`, `/api/authors`
and `refreshes`, `/api/interactions` and `/api/examined-interactions`,
`/api/source-pages/{pageId}` (`DELETE` for the operator tombstone),
`/api/targets/{targetId}/resends`, `/api/blocklist-entries`,
`/api/syndication-mappings` and its `imports` subresource, `/api/own-sites`,
`/api/tasks` and `runs`, and `/api/telegram-imports` with `commits`.

Other client commands are:

```sh
luigi own-sites list --config ./luigi.config.json
luigi mappings list --config ./luigi.config.json
luigi mappings import <file> --config ./luigi.config.json
luigi blocklist add <scope> <author-identity> --config ./luigi.config.json
luigi blocklist list [<scope>] --config ./luigi.config.json
luigi blocklist remove <scope> <author-identity> --config ./luigi.config.json
luigi telegram import <bundle.zip> [--account <id>] [--yes] --config ./luigi.config.json
```

`own-sites list` prints one normalized configured domain per line in config
order. `mappings list` prints `N syndication mappings, M active, last
discovery <ISO|never>`, then one line per mapping as `<active|inactive>
<ownSiteUrl> <siloCopyUrl> manual=<yes|no> discovered=<yes|no>
updated=<ISO>`, or `no syndication mappings` when the store is empty.
`mappings import <file>` validates the whole local batch, sends it to the REST
import resource and prints `imported N syndication mappings`. The `blocklist`
commands keep their existing output and exit codes. The `authors list`,
`authors refresh` and `import-mappings` commands are removed; `luigi help`
lists only current commands.

### Mastodon

Register an OAuth application by hand on the account's instance with read-only
access and the redirect URI
`http://<listen><publicUrl path>/admin/oauth/callback`. For the root example
above that is `http://127.0.0.1:8731/admin/oauth/callback`; with
`"publicUrl": "https://example.com/luigi"` it is
`http://127.0.0.1:8731/luigi/admin/oauth/callback`. Put the instance origin and
the registered application's client id in `extensions`, and set the application
client secret in the service environment as `LUIGI_MASTODON_CLIENT_SECRET`:

```json
{
  "extensions": {
    "mastodon": {
      "instanceUrl": "https://mastodon.social",
      "clientId": "your-application-client-id"
    }
  }
}
```

Keep the required `extensions.telegram.commandMessages.default` block in the
same `extensions` object; the snippet shows only the Mastodon settings.
Then run `luigi connect mastodon --config ./luigi.config.json`. For accounts on
additional instances, add entries whose ids begin with `mastodon-` (for example
`mastodon-work`) and connect that alias. Each alias keeps its own credential and
schedule, and reads its OAuth application secret from its own variable (for
`mastodon-work`, `LUIGI_MASTODON_WORK_CLIENT_SECRET`).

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
instructions, and the BotFather registration link before reading the token from
standard input. The derived identity is stored on the silo account; the token is
encrypted like every other silo credential. For a self-hosted Bot API server,
set `extensions.telegram.apiBaseUrl`.

Instant View links (`https://t.me/iv?url=…`) resolve to their decoded
destination when `luigi` computes Webmention targets, so a plain link and an
Instant View link to the same own-site post deliver to that post while the
stored Telegram link keeps the published wrapper URL. Syndication mapping
triggers still compare the raw silo-published URLs. See the
[Telegram interaction rules](docs/deployment.md#telegram).

An author can tap the private-chat menu or send `/webmention_off` in a newly
sent, non-forwarded private message to the bot to turn off Webmentions for
their own future comments, and `/webmention_on` to restore them.
`/webmention_off` adds the extension-wide `telegram:*` entry; `/webmention_on`
removes that entry together with every per-channel Telegram entry for the
same author identity, including entries an operator added through the
Blocklist page, API or CLI. The bot replies with the matching configured reply
from the language block selected by the sender's Telegram language tag,
falling back to `default` (now off, already off, now on, or already on). The
old two-token `/webmention off`, `/webmention on` and bare `/webmention`
forms are silent and change nothing. Tapping the help menu entry or sending
`/help` returns the configured localized help text as one plain-text message
and changes nothing. Sending `/webmention_status` (or tapping its menu entry)
returns the configured localized status reply for the sender's current
extension-wide state: disabled when their `telegram:*` entry exists, enabled
otherwise. Per-channel entries alone report enabled, and the query changes no
entry, interaction, page, target or delivery. Other private text stays silent. See
[Telegram private-chat commands](docs/deployment.md#telegram-private-chat-commands)
for the exact grammar, localization, menu ownership and failure behavior.

## After connecting

The link printed by `luigi link` opens the admin web UI on the configured
listener. Its tabs, in order, are Accounts, Interactions, Authors, Blocklist,
Mappings, Tasks and Own sites. Each existing page URL returns only an Eta HTML
shell with the shared navigation; a native ES module client (served under
`<admin root>/client/`, with no build step) fetches the RESTful Admin JSON API
and renders the tables and forms. The Accounts page shows each silo account's
identity, poll and delivery facts, current interval, and disabled, credential
or loss-window state; it connects pasted credentials and redirect flows and
disconnects an account by deleting its credential resource. The Interactions
page lists recorded interactions and their targets, the examined-without-a-
Webmention window, resend controls and the Telegram history-import area. The
Authors page lists recorded authors in `(extensionId, authorNativeId)` order
with an extension filter, shows their profile, avatar and refresh state, and
offers Refresh on every row, including unavailable and page-less authors;
refresh is addressed by the author resource id and reports the refresh outcome
and updated author as described by the generated [Admin JSON API
reference](docs/reference/admin-json-api.md).
The Blocklist page lists, filters, adds and removes per-channel and
extension-wide entries; the Mappings page lists mappings and imports pasted or
locally chosen JSON; Own sites is read-only; Tasks shows enabled, running or
queued, next check or due time, last times, results and errors, Run now, and a
Force full run option only where `forceSupported` says so, with the
`disabledReason` shown for a task that has no loop.

Browser client behaviour is consistent across pages: loading text while a
resource is read, disabled submit buttons during requests, the API `message`
on errors with submitted form input preserved, a re-read of affected
resources after success and no optimistic updates. A `401` response shows a
session-expired notice pointing to `luigi link`; the browser modules never
read or store the management token, and the admin cookie stays `HttpOnly` and
`SameSite=Strict`. The Tasks page polls its task resource while any task is
running or queued.

An interaction view explains its targets, delivery state, and resend
controls. Resend is offered for `failed` and `error` targets as `Resend`, and
for a `sent` target whose receiver failed verification after accepting the
POST as `Re-send anyway`; `skipped` and `unsent` targets are withheld. A live source page is
answered immediately from its stored microformats2 snapshot with its strong
ETag and existing 304 handling; a tombstone stays 410, and a live page never
returns 503. After the response, a GET or HEAD may enqueue a background source
page refresh for an interaction with no pending or running refresh whose last
refresh finished at least 10 minutes ago. Concurrent requests for one
interaction coalesce onto one refresh, at most two refreshes run at once across
the process, and the 10-minute TTL and concurrency limit of 2 are fixed
internal constants with no configuration setting. A finished refresh updates the
snapshot and drives edit and deletion notification (see
[ADR-0032](docs/adr/0032-serve-source-pages-from-snapshots-and-refresh-in-the-background.md)).
The detail view of an interaction with a live source page offers
`Tombstone source page`. Its inline confirmation names the public `410`
response and the number of historical targets that will be re-notified. Confirm
issues `DELETE <admin root>/api/source-pages/{pageId}`, queues every historical
target with endpoint rediscovery, triggers normal delivery, and refreshes the
detail to the tombstone state; a repeated DELETE is an idempotent `200` with no
further delivery. An operator tombstone records `tombstoneCause: "operator"`
beside the existing `410` deletion page and author card, and is terminal for
later poll observations, edits, history imports, refreshes and target
recalculations: those skip the interaction without changing its snapshot,
page or target set. Target retries and manual resends keep following the
ordinary delivery rules, so receivers can still be re-notified while the page
stays `410`. Automatic tombstones from silo deletion keep their previous
observable behavior. Schema version 19 is the current baseline, and its fresh
schema carries the nullable `source_pages.tombstone_cause` column: a tombstone
records `silo-deleted` or `operator`, and a live page keeps `NULL`. There is
no tombstone CLI command; see
[operator tombstone](docs/deployment.md#operator-tombstone).
The Blocklist tab and the shared admin API and CLI manage per-channel
entries and extension-wide entries such as `telegram:*`, which refuses an
author's newly observed Telegram comments in every tracked channel. The operator
reference describes
[account blocklist management](docs/deployment.md#account-blocklist),
[authors and refresh](docs/deployment.md#authors),
[source pages and admin views](docs/deployment.md#source-pages-and-admin-views),
[silo interaction rules](docs/deployment.md#silo-interaction-rules),
[syndication mappings](docs/deployment.md#syndication-mappings), and
[discovery](docs/deployment.md#discovery).

The admin UI and JSON API share one Fastify HTTP boundary. Unknown paths and
unsupported methods answer the standard JSON `404` without an `Allow` header;
every registered protected route authenticates before body parsing; failures
use the standard `{statusCode, error, message}` envelope (with optional `code`
and a `validation` array on schema failures). JSON bodies use the
1,048,576-byte limit, the Telegram history bundle upload uses its own 64 MiB
request limit, and no management route accepts URL-encoded form bodies.
Legacy Admin RPC paths and HTML form actions are removed. See the
[HTTP contract](docs/deployment.md#http-contract) for the full rules.

`npm run demo` runs the whole journey offline against fake applications; use
`npm run demo -- --keep-open` to inspect it in the browser. See
[Local demonstration](docs/deployment.md#local-demonstration) and
[Logs and diagnosis](docs/deployment.md#logs-and-diagnosis) for the demo,
structured logging, rotation, and retention.

## Telegram history import

luigi can import direct comments from before the bot was polling from a
versioned `telegram-history-bundle/v2` ZIP produced by the separate
[telegram-history-exporter](tools/telegram-history-exporter/README.md).
That README covers building and installing the exporter, its own Telegram
application credentials, QR or phone login and two-factor authentication,
encrypted named sessions and logout, and choosing a public channel or one of
the exporter account's joined broadcast channels. luigi never performs an
MTProto user login and never produces or fetches a bundle; the exporter
account is separate from the connected Telegram bot. Telegram Desktop JSON
exports are not a supported input.

The luigi-side workflow is:

1. Connect the Telegram bot that polls the channel and its linked discussion
   group with `luigi connect telegram --config ./luigi.config.json`. Import is
   bound to an existing connected Telegram silo account.
2. Export a complete snapshot of the selected channel's history with the
   exporter, for example
   `telegram-history-exporter export --channel @username --output bundle.zip`.
3. Preview and confirm the bundle from the Admin Interactions page's Telegram
   history-import area (account selector, `.zip` file selector, preview
   summary, Confirm and Cancel; an empty-state message appears when no
   Telegram account is connected) or from the CLI:

   ```sh
   luigi telegram import bundle.zip --account <siloAccountId> --config ./luigi.config.json
   luigi telegram import bundle.zip --yes --config ./luigi.config.json
   ```

   With one connected Telegram account that account is selected by default;
   with several, the Admin page requires a selection and the CLI requires
   `--account`. The CLI prints the preview and asks
   `Commit this Telegram history import? [y/N]`; `--yes` skips the prompt.
   Invalid, incomplete or mismatched bundles and account errors exit non-zero
   with the API message.

The preview lives in process memory for ten minutes and is one-shot. Creation
returns `201` with a `Location` header; commit revalidates the bound account
and current state and returns `200` with the committed resource; repeating a
commit returns `409`, and an unknown or expired preview returns `404`. The
upload is the raw `application/zip` bundle under a 64 MiB request limit;
another media type returns `415`. Malformed, incomplete, inconsistent or
unsafe bundles return `400`; an archive or declared expansion over a limit
returns `413`. The limits are 64 MiB compressed request, 64 MiB uncompressed
manifest, 64 MiB total avatar bytes, 1 MiB per avatar and 10,000 entries. Only
`manifest.json` and `avatars/<sha256>.<ext>` are allowed, with no absolute
paths, symbolic links, duplicate paths or unexpected entries.

Import is create-only: an existing `(siloAccountId, siloItemId)` interaction
is skipped before any content update or author-profile write, repeated
imports are idempotent, and imported records carry no provenance marker. The
blocklist admits or blocks only new observations; existing interactions,
source pages, targets and delivery are reused, and an operator tombstone is
never resurrected. Import leaves the polling cursor, last-polled time and
loss windows unchanged; absence from a bundle never means deletion or a
tombstone. Channel posts become silo-post context, only direct comments
become `in-reply-to` interactions, nested replies, reactions and service
events are ignored, media-only direct comments keep an empty body, and a
channel or chat sender becomes that effective author. Text profile fields
merge into existing author records without clearing absent fields; an
`available` avatar is validated and content-hash deduplicated, while `none`
or `unavailable` preserves an existing avatar. The preview reports messages,
threads, recognised channel posts, direct comments, automatic forward roots,
nested replies, ignored, skipped existing, blocked, source pages and targets
to create, requested range and actual coverage, and avatar availability; the
commit reports created, skipped existing, blocked, ignored, source pages
created and targets queued. See
[Telegram history import](docs/deployment.md#telegram-history-import) for the
resource contract and operator guidance.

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
| `src/http/` | The HTTP listener, source-page routes, RESTful Admin JSON API, Eta shells and native browser client modules |
| `src/cli.ts` | The `luigi` command, starting with `serve` |
| `src/fixtures/` | The fake, reference, and hostile extensions, the walkthrough harness, and test doubles |
| `src/demo/local-demo.ts` | The repeatable offline journey behind `npm run demo` |
| `luigi.config.example.json` | The complete hand-written configuration sample |
| `docs/deployment.md` | Installation, operator reference, interaction rules, admin views, logs, and demo |
| `docs/reverse-proxy/` | Caddy and nginx samples for root and subdirectory hosting that forward only the source-page prefix to the configured listener |
| `docs/extension-author-guide.md` | How to add an application through the extension interface |
| `tools/telegram-history-exporter/README.md` | Building, logging in and exporting a Telegram history bundle |
| `archive/` | Completed and superseded feature specs and tickets, kept as historical records |
