# Telegram history bundle v2 contract

The shared, language-neutral contract for `telegram-history-bundle/v2`, the ZIP
snapshot written by the Telegram history exporter and read by luigi's history
importer.

The [format specification](CONTRACT.md) holds the normative rules.
[`manifest.schema.json`](manifest.schema.json) defines the manifest shape, and
[`corpus.json`](corpus.json) indexes the fixtures that pin down valid and
invalid bundles. Bundles carry a complete snapshot of a declared channel-post
range, its comment threads, typed authors, and available avatars. Message media
bytes and credentials are excluded.

## Fixtures

| Path | Purpose |
| --- | --- |
| `manifest.schema.json` | JSON Schema for the root `manifest.json` shape |
| `corpus.json` | Index of valid fixtures and invalid cases with expectation codes |
| `valid/<name>/` | Readable manifest, ZIP fixture, and expected classification and presentation |
| `invalid/<name>.zip` | One malformed or inconsistent bundle per invalid case |

## Checks

```sh
npm run fixtures:check
node --test tests/extensions/telegram-history-bundle/contract.test.ts
```

`npm run fixtures:build` regenerates the checked-in ZIP fixtures. The contract
test checks schema shape, fixture validity, expected outcomes, violation codes,
and deterministic artifacts.
