# luigi

A self-hosted service that polls the applications you connect, turns the
interactions it finds into Webmentions, and delivers them to your own site.
Applications are supported through extensions.

Start with [`GLOSSARY.md`](GLOSSARY.md) for the domain vocabulary and
[`docs/adr/`](docs/adr/) for architectural decisions.

## Quick start

Node.js 24 or later is required.

```sh
npm ci
cp luigi.config.example.json luigi.config.json
```

Edit `luigi.config.json` and set the required environment variables, then start
the service:

```sh
LUIGI_ADMIN_TOKEN=<management token> \
LUIGI_ENCRYPTION_KEY=<64 hex characters> \
  node src/cli.ts serve --config ./luigi.config.json
```

In another terminal, print the admin web UI link:

```sh
node src/cli.ts link --config ./luigi.config.json
```

The [deployment guide](docs/deployment.md) covers the full procedure: every
setting and secret, [connecting accounts](docs/deployment.md#connecting-accounts),
Mastodon and Telegram setup, reverse proxy, logging, and enabling or disabling
extensions.

## Documentation

| Read | For |
| --- | --- |
| [`docs/deployment.md`](docs/deployment.md) | Installation, configuration, deployment, reverse proxy, and logging |
| [`docs/extension-author-guide.md`](docs/extension-author-guide.md) | Adding an application through the extension interface |
| [`contracts/`](contracts/README.md) | Admin JSON API and Telegram history bundle contracts |
| [`docs/reverse-proxy/`](docs/reverse-proxy/) | Caddy and nginx samples for root and subdirectory hosting |
| [`tools/telegram-history-exporter/README.md`](tools/telegram-history-exporter/README.md) | Building, logging in, and exporting a Telegram history bundle |
| [`archive/`](archive/) | Completed and superseded feature records |

## Development

```sh
npm test                                 # full suite
node --test tests/core/pipeline.test.ts  # one file
npm run typecheck
npm run demo                             # offline end-to-end demo; add -- --keep-open to browse
```
