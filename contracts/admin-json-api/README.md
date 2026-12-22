# Admin JSON API contract

This contract defines the management API under `<admin root>/api/*` used by the
Admin pages, the CLI, and direct API clients. The Admin HTML shells, the OAuth
result page, public source pages, CLI text output, and the Telegram history
bundle are separate surfaces.

## Authoritative source

Request and response shapes come from the TypeBox route schemas in `src/http/`
that Fastify uses at runtime for validation and serialization. `npm run openapi`
builds the application and writes both artifacts under [`generated/`](generated/):

- [`generated/openapi.json`](generated/openapi.json) is the OpenAPI document.
  Paths are relative to the configured admin root.
- [`generated/reference.md`](generated/reference.md) is the field-level
  reference rendered from the same document.

Both files are generated. Change a route schema or the generator, run
`npm run openapi`, and commit the regenerated files. `npm test` compares them
byte for byte with fresh generation.

## Behavior rules

[`behavior.md`](behavior.md) holds the behavior rules that request and response
schemas cannot express, plus the validation ownership boundaries from
[ADR-0041](../../docs/adr/0041-admin-json-api-contract-from-route-schemas.md).
Each rule links to a test of the Admin HTTP API by exact test title.

| Change | Update |
| --- | --- |
| Paths, fields, types, optionality, status codes, media types | Edit the route schemas in `src/http/`, run `npm run openapi`, then `npm test` |
| Behavior the schemas cannot express | Edit [`behavior.md`](behavior.md) and its linked test in the same change |
| Extension internals, pipeline admission, scheduling policy, CLI-only output, browser UI | Keep with that area's tests and ADRs |

## Checks

`npm test` runs the generated-artifact comparison, route contract coverage, the
behavior-rule link and scope checks, and the Admin API contract tests.
