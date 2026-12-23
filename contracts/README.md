# Contracts

Shared contracts and their fixture corpora.

| Contract | Defines | Start here |
| --- | --- | --- |
| Admin JSON API | `<admin root>/api/*`: paths, shapes, status codes, and behavior that schemas cannot express | [`admin-json-api/`](admin-json-api/README.md) |
| Telegram history bundle v2 | The ZIP bundle written by the exporter and read by the importer | [`telegram-history-bundle/v2/`](telegram-history-bundle/v2/README.md) |

Each contract has one entry README naming its schema, specification, fixtures,
and checks. Run `npm test` to validate every contract.
