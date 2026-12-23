# Admin JSON API contract

The management API under `<admin root>/api/*`, used by the admin pages, the
CLI, and direct API clients.

## Reference

- [`generated/openapi.json`](generated/openapi.json): OpenAPI document. Paths
  are relative to the configured admin root.
- [`generated/reference.md`](generated/reference.md): field-level reference
  rendered from the same document.
- [`behavior.md`](behavior.md): behavior and validation rules that request and
  response schemas cannot express.

## Source and checks

Route schemas are authoritative for request and response shapes. Behavior rules
live in [`behavior.md`](behavior.md), and each rule links to its test.

After changing a route schema, run `npm run openapi` and commit the generated
files. After changing a behavior rule, update it and its linked test together.
`npm test` checks the generated artifacts, route contract coverage, behavior
links, and contract behavior.

This contract covers the Admin JSON API. The Admin HTML pages, OAuth result
page, public source pages, CLI text output, and Telegram history bundle use
separate surfaces.
