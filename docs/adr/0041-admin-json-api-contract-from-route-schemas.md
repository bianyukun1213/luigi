# ADR-0041: Admin JSON API contract derived from route schemas

## Status

Accepted. Amends ADR-0034's choice to add schemas only as optional input
validation: the admin JSON API now closes request shapes and serializes
responses through declared schemas. Extends ADR-0035's admin JSON API as the
single management capability layer with a machine-readable form of the same
resource contract. Implementation, tests and documentation moves are separate
follow-up work.

## Context

The admin JSON API under `<admin root>/api/*` is the single management
capability layer for the Admin pages and the CLI (ADR-0035). Its accepted
resource contract lives in
[`contracts/admin-json-api/behavior.md`](../../contracts/admin-json-api/behavior.md). Software agents author both
the code and that document. When an agent changes a handler and does not update
the document, a later agent reads the old contract and writes new code against
behavior that has changed.

Fastify 5 (ADR-0034) provides request validation and response serialization
from route schemas. Only a few JSON API routes declared request-body schemas;
response schemas and an OpenAPI document were absent. The REST paths, payload
fields, types, optionality and status codes exist mainly as TypeScript types,
handler code, tests and prose. No single declaration is followed by the server
and its documentation together.

The goal is a contract that is written once, used at runtime, rendered into
documentation, and checked by tests so that a forgotten update fails the test
command.

## Decision

### All admin JSON API routes, one delivery

The contract covers every route under `<admin root>/api/*`, about thirty
operations, and is completed in one pass. Excluded: Admin Eta HTML shells, the
OAuth result page, public source pages, CLI text output and the Telegram
history bundle. Each existing JSON API path and method remains unchanged.

### TypeBox route schemas are the single declaration

TypeBox with `@fastify/type-provider-typebox` defines request and response
schemas in TypeScript alongside the route. `Static` from the same schema
provides handler and resource types. Fastify uses these schemas for request
validation and response serialization; `@fastify/swagger` reads the same
objects for OpenAPI. Resource shapes appear nowhere else.

Every JSON API operation declares the applicable `params`, `querystring` and
`body` schemas and a `response` schema for each contractual status. Paths in
OpenAPI are relative to the configured admin root (`/api/...`);
`info.description` states that the admin root is deployment configuration. The
document declares the administration cookie and `Authorization: Bearer`
security schemes. All routes are migrated at once, so no permanent exemption
list remains.

### Static generation only

`npm run openapi` constructs the app, calls `app.swagger()` and writes the
committed `contracts/admin-json-api/generated/openapi.json` and the generated
`contracts/admin-json-api/generated/reference.md`. The running service registers no
documentation or Swagger UI routes. Agents read the committed files.

### Request validation: schema owns HTTP shape

The schema enforces required and optional fields, JSON types with Ajv coercion
disabled, enums, non-blank strings (`pattern: "\\S"`), arrays and nested
objects, closed objects (`additionalProperties: false`), allowed query keys and
single-valued query parameters. Unknown body fields, unknown query keys,
repeated query values and other shape violations answer Fastify's standard 400
error with `code` and `validation`.

This is a deliberate wire change: ADR-0034 kept extra fields ignored; this ADR
rejects them. Luigi is pre-release and keeps no compatibility aliases. Error
text for shape violations becomes Fastify's validation message.

Domain rules stay in the application layer: existence checks (404), state
conflicts (409), unsupported `force` (400), account binding selection,
registered-extension checks, ZIP content type and bundle validation, and the
absolute `http(s)` URL grammar of mapping imports. Their status codes and
messages keep their meaning. Trimming remains in the application. The raw
`application/zip` upload keeps its own content-type parser and imperative
checks; the OpenAPI document describes its request media type, and archive
bytes stay with the parser.

### Mapping import parser stays the URL authority

`parseMappingImportDocument` and `mappingUrl` keep the absolute `http(s)` URL
rules and their messages with the one-based entry position. JSON Schema cannot
reproduce `new URL` parsing, protocol and non-empty host rules, and Ajv nested
errors lose the entry index. Ordering and idempotency remain domain behavior.

The retired `siloUrl` special case is removed. With closed shapes, the parser
accepts exactly `siloCopyUrl` and `ownSiteUrl` in each entry and exactly
`mappings` in a top-level object; any other field throws `MappingImportError`.
The CLI parses the file locally through `parseMappingImportText` before sending
the pairs, so the parser's accepted set matches the HTTP schema's accepted set.
The retired-field constant may remain for negative assertions about logs.

### Response schemas own the wire shape

Response schemas attach to route `response` definitions and Fastify serializes
responses through them. A field reaches the wire only when declared. Optional
and nullable fields are declared explicitly; `204` responses have no body.
Adding a response field therefore requires the schema and its derived type, and
the generated reference changes with them.

Errors share one `ErrorEnvelope` schema with `statusCode`, `error`, `message`
and optional `code` and `validation`. Each operation lists every status its
contract can return. Every protected operation lists `401`; unexpected failures
use the `default` response referencing the same error shape.

### Documentation split and test-backed behavior

The generated reference owns the mechanical facts: methods, paths, fields,
types, optionality, status codes and the error shape. `contracts/admin-json-api/behavior.md`
keeps only behavior rules that schemas cannot express, such as idempotent
DELETE, repeated commits answering 409 with a queue-once effect, the ten-minute
preview, update-capable history import, and blocklist admission applying to new
observations.

Each behavior rule links to a test file and an exact test title. A meta-test
resolves those links and fails when a target test is missing. A rule without a
directly asserting test gets one in the same change; a rule whose behavior is
gone is deleted or rewritten. Existing prose shape lists and examples move into
schemas and the generated reference.

### Drift checks in the existing test command

`npm test` carries all checks; no new CI workflow or git hook is introduced:

- route coverage fails when an `/api/*` operation lacks a declared request or
  response contract;
- the OpenAPI snapshot test regenerates the document and compares it with
  committed `contracts/admin-json-api/generated/openapi.json`, and the generated reference must equal its
  committed output;
- behavior-rule links must resolve to real tests;
- existing contract tests move to the new validation and serialization behavior.

`AGENTS.md` records the rule: an admin API change runs `npm run openapi` and
`npm test`; generated files are not hand-edited.

## Consequences

Request shape violations move ahead of handlers and use Fastify's standard 400
body. Extra fields and repeated query values now answer 400. Handlers stop
carrying shape checks, while domain validation, trimming and domain messages
stay. CLI mapping files and HTTP imports accept the same fields; files carrying
`siloUrl` or other unknown fields fail.

TypeScript resource types come from TypeBox schemas, and responses pass through
Fastify's serializer. Handlers must return schema-shaped data. Missing and
extra response fields surface as schema or serialization behavior and test
failures.

A changed route or schema that was not regenerated fails `npm test`. Docs and
runtime follow one declaration for shapes; behavior rules are indexed by
executable tests. `contracts/admin-json-api/behavior.md` becomes shorter; the generated
reference becomes the field-level lookup. Nothing new is served at runtime.
All JSON API routes are migrated in one change, so no partially migrated state
ships.

## Alternatives considered

**Hand-written `openapi.yaml` as the source.** This adds a second hand-authored
artifact that an agent can forget alongside the code. It fits APIs with many
external consumers; here the consumers live in the repository and share the
route code.

**Plain JSON Schema objects with separate TypeScript interfaces.** Schema and
interface would each need updating. TypeBox derives both from one declaration.

**Response schemas for tests and documentation only, keeping serialization as
is.** Docs and wire output would have two sources. Serialization through the
schema makes the declaration authoritative for what leaves the server.

**Register Swagger UI in the running service.** Static committed files serve
agents and reviewers; an online UI adds routes, an authentication surface and a
runtime dependency for interactive browsing.

**Move mapping URL validation into the schema.** `format: "uri"` accepts any
scheme and `pattern` cannot reproduce the WHATWG URL parser; nested Ajv errors
lose the entry index. The domain parser keeps that rule.

**Keep the retired `siloUrl` error.** This is a pre-release contract with no
aliases: closed shapes reject it as an unknown field, and the special case and
its tests go.

**Pilot one route family with an exemption list.** The project owner chose one
complete pass. A single delivery removes the intermediate mixed state and the
exemption list.
