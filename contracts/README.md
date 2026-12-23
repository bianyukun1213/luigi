# Contracts

This directory holds the repository's shared contracts and their fixtures. Each
contract has one entry README that names its authoritative source, generated
artifacts, and checks.

| Contract | Defines | Start here |
| --- | --- | --- |
| Admin JSON API | `<admin root>/api/*`: paths, shapes, status codes, and behavior that schemas cannot express | [`admin-json-api/`](admin-json-api/README.md) |
| Telegram history bundle v2 | The ZIP bundle written by the exporter and read by the importer | [`telegram-history-bundle/v2/`](telegram-history-bundle/v2/README.md) |

Contract tests live under `tests/`, mirroring the implementation under `src/`. Run
`npm test` to check all contracts. Regenerate the Admin JSON API artifacts with
`npm run openapi`.
