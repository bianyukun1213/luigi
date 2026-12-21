# ADR-0034: Fastify and Eta for the web stack

## Status

Accepted. Replaces Luigi's hand-written HTTP dispatch and HTML string assembly
with Fastify and Eta. It accepts the HTTP boundary changes listed below while
keeping ADR-0007's single process, ADR-0012's token-guarded administration,
ADR-0014 and ADR-0015's route layout, and ADR-0025 and ADR-0032's source page
semantics. The research behind the choice is in
[`docs/research/fastify-eta-web-stack.md`](../research/fastify-eta-web-stack.md).

## Context

Luigi serves source pages, the web administration surface, the JSON
administration API and OAuth results from one listener. The listener currently
matches paths and methods itself, reads and parses request bodies, serializes
Cookie and response headers, maps errors to HTTP, and builds every HTML page
with string concatenation. The domain operations already live in the pipeline
and repositories, but each new management action also needs work in this
generic HTTP and markup layer.

Fastify provides routing, method handling, request parsing, schema validation,
Cookie and form plugins, and a request lifecycle. Eta provides server-side
templates with automatic HTML escaping and layouts. Adopting them removes a
layer Luigi would otherwise keep maintaining and gives markup one owner. The
same choice changes observable HTTP details wherever Fastify's conventions
differ from Luigi's hand-written ones, and putting Eta over the public source
page changes the bytes covered by its strong validator.

## Decision

### Fastify owns HTTP

One constructed Fastify application replaces the routing, parsing, response and
error helpers in the HTTP listener and administration surface. A thin
`LuigiHttpServer` keeps the existing `start()`, bound address and idempotent
`close()` interface, so service startup and shutdown keep their order.

The official `@fastify/cookie` and `@fastify/formbody` plugins handle their HTTP
formats; Luigi continues to compare the management token and choose Cookie
attributes. Fastify's request logger stays disabled, and the existing Winston
logger records HTTP failures and lifecycle events.

Routes are registered by purpose. Public OAuth callbacks and protected
administration routes share the configured administration prefix in separate
plugins; every protected route authenticates in `onRequest`, before body
parsing, validation or a handler can run. Source pages use one handler
registered at both `/i/:opaqueId` and the configured public-prefix route. The
handler keeps Luigi's own strong `ETag`, `If-None-Match` comparison, `304`,
`410` and live-page refresh behavior.

JSON API routes may use Fastify's schema validation for request shape and
primitive types, with type coercion disabled. HTML forms keep imperative
validation so a rejected form can return its page with the submitted values.
Input trimming and domain rules continue to live in the application.

### The accepted HTTP boundary

Fastify's conventions apply at the public and administration boundary:

- Unknown paths and an unsupported method on a known path return `404`.
  A successful `GET` route also answers `HEAD`; the old `405` responses and
  `Allow` header are removed.
- An unauthenticated request to a path with no registered administration route
  returns `404`. Authentication guards every registered protected route; it is
  attached to those routes, and the administration prefix has no separate
  authentication gate.
- Errors use Fastify's standard shape:
  `{ statusCode, error, message }`, with `code` on framework and plugin errors
  and `validation` on schema validation errors. The CLI reads `message`.
  Luigi's application-originated 4xx messages remain available to the caller;
  unexpected errors are handled separately below.
- The request body limit is Fastify's default of 1,048,576 bytes for both JSON
  and URL-encoded form bodies.
- Parsing follows `Content-Type`. JSON uses the built-in JSON parser and forms
  use the official URL-encoded form parser; an unsupported non-empty media type
  returns `415`. An explicitly JSON-typed empty body returns `400`. A task
  trigger with no body and no content type remains valid.
- JSON API fields accept their declared JSON types. Ajv coercion is disabled,
  so strings, numbers and booleans are not silently converted into one another.
  Extra fields continue to be ignored. A repeated URL-encoded form field keeps
  the first value.

Three existing properties override an incidental framework default or would be
lost by adopting one without a rule:

- The custom error handler logs the complete unexpected error and returns only
  a generic `500` message. Fastify's default handler can expose an internal
  error message.
- Authentication stays in `onRequest`, before parser and validator failures.
- `ETag`, `304`, Cookie attributes, redirect status codes, administration
  paths, OAuth flow state and domain error-to-status mapping retain their
  existing meanings.

### Eta owns server-rendered HTML

Eta renders every server-generated page: the administration pages and forms,
OAuth result pages and the public source page. One Eta instance and its
templates live in the web layer under `src/http/templates`. Templates use Eta's
native layout and include mechanisms; escaped output is the default, and raw
output is reserved for trusted fragments generated by Eta or owned by Luigi.
CSS and inline scripts remain in the pages.

The application uses Eta directly. `@fastify/view` adds an adapter around the
only template engine, and `@fastify/static` would add a separate asset surface;
neither is introduced. Compiled templates may be cached when the deployment
identifies itself as production, while each render still uses the current
request's data.

Core retains the protocol decisions for a source page: target selection,
destination selection, microformats2 property assignment, page state, status
and the strong validator over the served bytes. The web layer supplies the
template renderer and the service injects it into the pipeline. Source page
CSS and visual behavior stay as they are. Template formatting and equivalent
markup may change, provided the parsed microformats2 entry, exact target URLs,
author data, timestamps, canonical address, refresh directive, tombstone notice
and conditional-response behavior keep their meanings. Because the validator
hashes the actual output, a template change can change the ETag for unchanged
interaction data; no stored validator or data migration is involved.

Administration pages keep their information, available operations, form
actions and field behavior, confirmations, error and status feedback,
accessibility, and inline-script behavior. Their old DOM, CSS selectors and
script hooks may be rewritten around the templates, and inline styling may be
simplified. Reproducing the previous appearance is not an acceptance
requirement.

### One integrated replacement

Fastify and Eta ship together as one replacement of the old web layer. There
is one runtime implementation and no compatibility switch selecting between
old and new servers or template systems. Protocol tests change to the accepted
HTTP contract, and HTML tests check parsed structure, attributes, text,
microformats2 data and script behavior. Tests for administration and domain
outcomes remain, as do real-socket checks for binding, shutdown and the full
service lifecycle.

## Alternatives considered

**Keep the hand-written HTTP helpers and HTML strings.** This avoids changing
any existing wire behavior, but retains the routing, parsing, escaping and
response code that prompted the migration. Fastify's native behavior offers a
smaller implementation and clearer route boundaries; the few caller-visible
changes are recorded above instead of being emulated.

**Migrate Fastify and Eta in two deliveries.** Keeping the old renderers while
routes move first would isolate HTTP regressions from markup regressions. One
integrated delivery avoids writing intermediate route and test code against
renderers that are then replaced, at the cost of a larger change under one
verification pass.

**Preserve the old wire contract with framework adapters.** Reproducing `405`
and `Allow` means looking up routes after a miss; preserving the old error body
and permissive parsing means replacing the native error serializer and parsers.
Those adapters restore most of the glue the migration removes. The generic
conventions are adopted, with explicit retained rules for the security and
protocol properties that matter.

**Keep the source page outside Eta.** Its microformats2 markup and styles are
protocol-sensitive, so leaving its generator untouched would narrow the change.
The migration instead keeps those decisions in core, injects only the HTML
rendering, and protects the result through parsed-semantics and HTTP tests.

**Use `@fastify/view` or extract CSS and scripts into static assets.** The
adapter adds indirection around one engine, and static assets add routing,
caching and deployment checks unrelated to rendering HTML. Direct Eta use with
inline resources keeps this change to the server-rendered pages.

## Consequences

- Clients see `404` for unsupported methods, the standard error object on
  failures, a 1 MiB body limit, parsing selected by media type, and `400` for an
  explicitly JSON-typed empty body. The CLI, tests and operator documentation
  move to these rules. An unauthenticated request for an unknown administration
  path now receives `404`.
- Unexpected server errors still reveal only a generic message. Management
  authentication still precedes parsing, and source pages keep their routes,
  live-page refresh behavior, statuses, strong validators and `304` handling.
- Source page markup and therefore its ETag can change once when the template
  replaces string assembly. Existing interactions, targets, delivery state and
  the stored data model need no rewrite or redelivery.
- Administration HTML becomes template-owned. Tests can rely on semantic
  structure and behavior in place of exact whitespace and concatenation order,
  and the visual layer may be simplified without changing an operation.
- Generic routing, parsing and Cookie assertions carry less bespoke coverage;
  domain behavior, security boundaries, escaping and lifecycle coverage remain.
