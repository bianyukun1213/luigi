# luigi

A self-hosted service that polls the applications a user has connected, converts
the interactions it finds into Webmentions, and delivers them to the user's own
site. Each application lives in an extension behind a declared interface, so
adding an application means adding an extension and leaving the core unchanged.

Start with [`GLOSSARY.md`](GLOSSARY.md) for the domain vocabulary and
[`docs/adr/`](docs/adr/) for architectural decisions.

## Documentation

| Read | For |
| --- | --- |
| [`docs/deployment.md`](docs/deployment.md) | Installation, configuration, deployment, admin UI, logs, and the local demo |
| [`docs/extension-author-guide.md`](docs/extension-author-guide.md) | Adding an application through the extension interface |
| [`contracts/`](contracts/README.md) | Admin JSON API and Telegram history bundle contracts |
| [`docs/reverse-proxy/`](docs/reverse-proxy/) | Caddy and nginx samples for root and subdirectory hosting |
| [`tools/telegram-history-exporter/README.md`](tools/telegram-history-exporter/README.md) | Building, logging in, and exporting a Telegram history bundle |
| [`archive/`](archive/) | Completed and superseded feature records |

## Development

Node 24 or later. Node runs the TypeScript directly, so there is no build step.

```sh
npm install
npm test                                # full suite
node --test tests/core/pipeline.test.ts # one file
npm run typecheck
npm run demo                            # offline end-to-end demo; add -- --keep-open to browse
```

## Running the service

`luigi serve` starts one process that owns the HTTP listener, polling, and
delivery. Non-secret settings live in a hand-written JSON file passed with
`--config`; the default is `./luigi.config.json` in the working directory. Start
from [`luigi.config.example.json`](luigi.config.example.json) and edit it; every
setting and the fresh-machine procedure are documented in the
[deployment guide](docs/deployment.md).

Deployment secrets come only from the environment. `LUIGI_ADMIN_TOKEN` and
`LUIGI_ENCRYPTION_KEY` are always required. An enabled Mastodon extension also
reads `LUIGI_MASTODON_CLIENT_SECRET` (an alias such as `mastodon-work` reads
`LUIGI_MASTODON_WORK_CLIENT_SECRET`), and optional avatar storage reads
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. The
[deployment secrets reference](docs/deployment.md#deployment-secrets-and-environment-variables)
lists every variable and when it is required.

```sh
LUIGI_ADMIN_TOKEN=<management token> \
LUIGI_ENCRYPTION_KEY=<64 hex characters> \
LUIGI_MASTODON_CLIENT_SECRET=<Mastodon application client secret> \
  node src/cli.ts serve --config ./luigi.config.json
```

### Enabling and disabling extensions

Set `extensions.<id>.enabled` to `false` to start without an extension; it
defaults to `true`. The switch applies uniformly to `mastodon`, every configured
`mastodon-*` alias and `telegram`. Each Mastodon alias is an independent
extension with its own switch, credential, schedule and secret variable. The
switch is read once at startup, so a change takes effect on the next start.
There is no runtime toggle, admin API field or persisted setting for it.

Configuration keys still decide which extensions exist: `enabled` only removes
an extension from the startup registry, and an unknown key stays ignored. A
disabled extension skips its settings validation and deployment-secret
requirement, so a disabled Telegram needs no `commandMessages` and a disabled
Mastodon id needs no `LUIGI_<ID>_CLIENT_SECRET`. The `enabled` field belongs to
the configuration and registry factory and never reaches the extension's own
options.

A disabled extension is absent from `/api/extensions`, its admin page, routes,
client modules and CLI command and help entry, and its connect and OAuth entry
points answer as unknown. It performs no silo-side work: polling (including a
forced run), source-page refresh, author refresh, avatar retrieval, external
registrations, history import and manual extension-backed actions are skipped
or refused. Disabling itself makes no cleanup request to the silo, so external
state such as Telegram command menus stays in place.

All stored state is preserved while disabled: accounts, credentials, cursors,
`nextPollAt`, authors, interactions, source pages, targets, registration ledger
rows, avatar jobs and blocklist entries. Existing blocklist entries for a
disabled extension stay listed, removable and effective for existing data;
adding a new entry under its scope is refused. Core work continues: stored
source pages stay served, recorded Webmentions are delivered, own-site discovery
runs, and the core admin pages keep showing the extension's existing records.
On a later start with the extension enabled again, overdue `nextPollAt` values
are immediately due, loss windows follow the extension's existing rules,
registrations reconcile from the retained ledger and retained avatar jobs
resume.

## Connecting accounts

While the service is running, the other commands act as clients of the local
admin API. They read `listen` from the configuration and the management token
from `LUIGI_ADMIN_TOKEN`.

```sh
luigi link --config ./luigi.config.json
luigi connect <extension> --config ./luigi.config.json
luigi disconnect <account-id-or-identity> --config ./luigi.config.json
```

`link` prints the admin web UI URL. `connect` follows the extension's credential
flow, and `disconnect` deletes the stored credential and stops polling.
`luigi --help` (or `luigi help`) loads the configuration named by `--config`
and lists the core commands, including the client commands for own sites,
mappings and blocklist, plus the commands contributed by enabled extensions,
such as `telegram import` while Telegram is enabled. `luigi <command> --help`
prints a command's generated usage, arguments, and options; for example
`luigi telegram import --help` lists `--account <id>` and
`--yes` alongside the global `--config` option. An explicit root help request
whose configuration cannot be read or is invalid still prints the core commands
with a note that extension commands could not be listed, and exits 0.
Executing a concrete command with an unreadable or invalid configuration exits
non-zero. Unknown options, missing option values, and missing or unexpected
arguments print a usage error to standard error and exit non-zero.

### Mastodon

Register an OAuth application by hand on the account's instance with read-only
access and the redirect URI `http://<listen><publicUrl path>/admin/oauth/callback`
(for the default root setup, `http://127.0.0.1:8731/admin/oauth/callback`). Put
the instance origin and client id under `extensions.mastodon`, set the client
secret as `LUIGI_MASTODON_CLIENT_SECRET`, then run
`luigi connect mastodon --config ./luigi.config.json`. Accounts on additional
instances use alias ids beginning with `mastodon-` (for example `mastodon-work`),
each with its own credential, schedule, `enabled` switch, and secret variable.
While a Mastodon extension is disabled, its client-secret variable is not
required.

### Connecting Telegram

The `telegram` extension reads comments on a channel's posts. Create a bot with
[@BotFather](https://t.me/BotFather), add it to the channel and the channel's
linked discussion group, and make it an **administrator in both**. Then run:

```sh
node src/cli.ts connect telegram --config ./luigi.config.json
```

For a self-hosted Bot API server, set `extensions.telegram.apiBaseUrl`. The bot's
private-chat commands (`/webmention_off`, `/webmention_on`, `/webmention_status`,
`/help`), their localized replies, and menu registration are configured in
`extensions.telegram.commandMessages`, which requires a `default` block even
without a Telegram account while Telegram is enabled. A disabled Telegram needs
no `commandMessages`. See the
[Telegram private-chat commands](docs/deployment.md#telegram-private-chat-commands).

### Telegram history import

luigi can import comments from before the bot was polling from a
`telegram-history-bundle/v2` ZIP produced by the separate
[telegram-history-exporter](tools/telegram-history-exporter/README.md). Use the
Telegram extension's **History import** admin page at
`<admin root>/telegram/history-import`, or the CLI:

```sh
luigi telegram import <bundle.zip> [--account <id>] [--yes] --config ./luigi.config.json
```

The import previews first and is create-only and idempotent. See
[Telegram history import](docs/deployment.md#telegram-history-import) for the
workflow and constraints.

## Admin UI

The link printed by `luigi link` opens the admin web UI on the configured
listener. Its core tabs are Accounts, Interactions, Authors, Blocklist,
Mappings, Tasks, and Own sites. A registered extension can contribute admin
pages; each page is its own tab and its own full HTML document at
`<admin root>/<extensionId>/<pageId>`. Extension tabs follow the core tab named
by their `after` anchor, or the end of the core tabs by default, and keep
registry order within one anchor. Telegram contributes **History import** after
Interactions at `<admin root>/telegram/history-import`; it is a standalone page
with the import form, preview, confirmation and messages. The UI and CLI share
the RESTful Admin JSON API under `<admin root>/api/*`. An extension owns its
JSON routes under its own namespace, `<admin root>/api/<extensionId>/*`: the
Telegram extension serves history import at `<admin root>/api/telegram/imports`,
and a disabled or unregistered extension contributes no page or route: its page
and API answer 404 and its top-level CLI command is unknown. Extension
admin routes sit behind the same authentication, validation, response
serialization and contract gate as core routes; the generated
[Admin JSON API reference](contracts/admin-json-api/generated/reference.md) owns methods, paths,
fields, types, and status codes. Operator usage is in the
[deployment guide](docs/deployment.md).

## Project layout

| Path | What it is |
| --- | --- |
| `src/extension/` | The extension contract and its registry |
| `src/core/` | The pipeline: interaction types, own sites, targets, source pages, delivery policy, credential encryption |
| `src/crawler/` `src/delivery/` `src/scheduling/` | Discovery crawler, delivery state machine, and poll cadence |
| `src/http/` `src/service/` | HTTP listener, core Admin JSON API and web UI; the single running process |
| `src/config/` `src/cli.ts` | Configuration loader and the `luigi` command |
| `src/demo/` | The offline demo |
| `tests/` | Test files mirroring `src/`, with shared support under `tests/support/` |
| `contracts/` `docs/` `tools/` | Admin API and Telegram bundle contracts; operator and author docs; the Telegram history exporter |
