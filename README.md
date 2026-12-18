# luigi

A self-hosted service that polls the applications a user has connected, converts
the interactions it finds into Webmentions, and delivers them to the user's own
site — where any Webmention-capable setup already knows how to display them.

Support for each application lives in an extension behind a declared interface,
so a new application is a new extension rather than a change to the core.

Start with [`.scratch/luigi-single-user/spec.md`](.scratch/luigi-single-user/spec.md)
and [`GLOSSARY.md`](GLOSSARY.md). Architectural decisions are in
[`docs/adr/`](docs/adr/).

## Working on it

Node 24 or later. No build step: Node runs the TypeScript directly, so tests and
type checking are the whole loop.

```sh
npm install
npm test                      # the whole suite
node --test src/core/pipeline.test.ts   # one file
npm run typecheck
```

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
| `src/delivery/` | The transport contract, the delivery state machine, the no-op transport |
| `src/scheduling/` | The poll cadence: the interval policy, and when each account is next asked |
| `src/fixtures/` | The fake extension, the walkthrough harness, and test doubles |
