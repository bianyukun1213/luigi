# luigi

A self-hosted service that polls the applications you connect, turns the
interactions it finds into Webmentions, and delivers them to your own site.
Applications are supported through extensions.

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

## Quick start

Node.js 24 or later is required.

```sh
npm ci
cp luigi.config.example.json luigi.config.json
```

Edit `luigi.config.json`, set the required environment variables, and start the
service. The [deployment guide](docs/deployment.md) covers the fresh-machine
procedure and every setting.

```sh
LUIGI_ADMIN_TOKEN=<management token> \
LUIGI_ENCRYPTION_KEY=<64 hex characters> \
  node src/cli.ts serve --config ./luigi.config.json
```

In another terminal, print the admin web UI link:

```sh
node src/cli.ts link --config ./luigi.config.json
```

Non-secret settings live in the JSON configuration file; secrets come only
from the environment. `LUIGI_ADMIN_TOKEN` and `LUIGI_ENCRYPTION_KEY` are always
required. See [Deployment secrets](docs/deployment.md#deployment-secrets-and-environment-variables)
for extension credentials, avatar storage keys, and optional settings. Set
`extensions.<id>.enabled` to `false` to start without an extension; changes
take effect on the next start. See
[Enabling and disabling extensions](docs/deployment.md#enabling-and-disabling-extensions).

## Connecting accounts

Run these while the service is running:

```sh
node src/cli.ts connect <extension> --config ./luigi.config.json
node src/cli.ts disconnect <account-id-or-identity> --config ./luigi.config.json
```

`disconnect` deletes the stored credential and stops polling.

### Connecting Mastodon

Register a read-only OAuth application on the account's instance with the
redirect URI `http://<listen><publicUrl path>/admin/oauth/callback` (for the
default root setup, `http://127.0.0.1:8731/admin/oauth/callback`). Put the
instance origin and client id under `extensions.mastodon`, set
`LUIGI_MASTODON_CLIENT_SECRET`, and run:

```sh
node src/cli.ts connect mastodon --config ./luigi.config.json
```

Additional instances use alias ids beginning with `mastodon-`, such as
`mastodon-work`. Each alias has its own settings, credential, and secret
variable.

### Connecting Telegram

Create a bot with [@BotFather](https://t.me/BotFather), add it to the broadcast
channel and its linked discussion group, and make it an **administrator in
both**. Then run:

```sh
node src/cli.ts connect telegram --config ./luigi.config.json
```

Configure the bot's localized replies and command menu under
`extensions.telegram.commandMessages`. Set `extensions.telegram.apiBaseUrl` for
a self-hosted Bot API server. See
[Telegram private-chat commands](docs/deployment.md#telegram-private-chat-commands).

## Telegram history import

Use the separate
[telegram-history-exporter](tools/telegram-history-exporter/README.md) to
create a `telegram-history-bundle/v2` ZIP, then import it from the Telegram
**History import** admin page or with:

```sh
node src/cli.ts telegram import <bundle.zip> [--account <id>] [--yes] --config ./luigi.config.json
```

The import previews first and is create-only and idempotent. See
[Telegram history import](docs/deployment.md#telegram-history-import).

## Development

```sh
npm test                                # full suite
node --test tests/core/pipeline.test.ts # one file
npm run typecheck
npm run demo                            # offline end-to-end demo; add -- --keep-open to browse
```
