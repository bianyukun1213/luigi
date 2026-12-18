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

## Where things live

| Path | What it is |
| --- | --- |
| `src/extension/` | The extension contract and its registry: what a silo implements |
| `src/repository/` | The asynchronous persistence interface, and the in-memory implementation |
| `src/core/` | The pipeline: interaction types, own sites, targets, source pages, delivery policy |
| `src/delivery/` | The transport contract, the delivery state machine, the no-op transport |
| `src/scheduling/` | The poll cadence: the interval policy, and when each account is next asked |
| `src/fixtures/` | The fake extension, the walkthrough harness, and test doubles |
