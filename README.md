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
listener. Its tabs show Accounts, Interactions, Mappings, Own sites, Blocklist,
and Tasks; an interaction view explains its targets, delivery state, and resend
controls, including a `Re-send anyway` control for a `sent` target whose
receiver failed verification after accepting the POST. A live source page is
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
observable behavior. There is no tombstone CLI command; see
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
and a `validation` array on schema failures); and JSON and URL-encoded form
bodies share the 1,048,576-byte limit. See the
[HTTP contract](docs/deployment.md#http-contract) for the full rules.

`npm run demo` runs the whole journey offline against fake applications; use
`npm run demo -- --keep-open` to inspect it in the browser. See
[Local demonstration](docs/deployment.md#local-demonstration) and
[Logs and diagnosis](docs/deployment.md#logs-and-diagnosis) for the demo,
structured logging, rotation, and retention.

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
| `docs/deployment.md` | Installation, operator reference, interaction rules, admin views, logs, and demo |
| `docs/reverse-proxy/` | Caddy and nginx samples for root and subdirectory hosting that forward only the source-page prefix to the configured listener |
| `docs/extension-author-guide.md` | How to add an application through the extension interface |
| `archive/` | Completed and superseded feature specs and tickets, kept as historical records |
