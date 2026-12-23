# Admin JSON API contract

This contract defines the management API under `<admin root>/api/*` used by the
Admin pages, the CLI, and direct API clients. The Admin HTML shells, the OAuth
result page, public source pages, CLI text output, and the Telegram history
bundle are separate surfaces.

## Authoritative source

Request and response shapes come from the TypeBox route schemas that Fastify
uses at runtime for validation and serialization: core route schemas live in
`src/http/`, and extension-owned admin route schemas live with their extension
under `src/extensions/<extensionId>/admin/`. `npm run openapi` builds the
application with every built-in extension's admin pages and routes registered,
independent of any deployment's enabled set, and writes both artifacts under
[`generated/`](generated/):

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
| Paths, fields, types, optionality, status codes, media types | Edit the core or extension admin route schemas, run `npm run openapi`, then `npm test` |
| Behavior the schemas cannot express | Edit [`behavior.md`](behavior.md) and its linked test in the same change |
| Extension internals, pipeline admission, scheduling policy, CLI-only output, browser UI | Keep with that area's tests and ADRs |

## Checks

`npm test` runs the generated-artifact comparison, route contract coverage
(including every built-in extension admin route), the behavior-rule link and
scope checks, and the Admin API contract tests.
