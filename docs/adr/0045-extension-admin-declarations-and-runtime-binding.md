# ADR-0045: Extension admin declarations and runtime binding

## Status

Accepted. Clarifies how ADR-0042's extension admin contribution is composed for
the runtime and for static API documentation, and keeps ADR-0041's shared
OpenAPI pipeline.

## Context

Runtime and OpenAPI generation each walked the extension registry to collect
extension admin contributions. `buildAdminNavigation` produced pages and tabs
from enabled extension instances, and `buildExtensionAdminRoutes` called each
extension's `routes(host)` to collect routes and schemas. The same two builders
ran again over a synthetic all-built-ins registry for static documentation.

The route callback mixed two jobs: declaring paths, schemas and documentation
metadata, and closing over live services to construct handlers. Documentation
therefore supplied placeholder Telegram configuration and service proxies that
throw when touched. It worked only while registration code never read
`host.pipeline` or another service, an implicit rule that ordinary runtime
tests did not exercise.

## Decision

### A declaration is static; behavior binds at runtime

An extension's admin contribution has two layers. `ExtensionAdminDeclaration`
holds its admin directory, pages, route declarations and reusable schemas. It
is data with no runtime host and no deployment configuration, so static
documentation can compose it without constructing an extension instance.
`ExtensionAdmin.bind(host)` supplies runtime behavior for the declarations: a
`handler` and an optional `prepare` per route.

`bind` is per extension and core calls it once while building a runtime admin
surface, for an enabled extension whose declaration has routes. Each returned
behavior names the exact route declaration object it implements. Every declared
route must appear exactly once; a missing, duplicate or unknown binding fails
startup. A binding only attaches behavior and cannot change a route's path,
schema or documentation metadata. The static documentation path never calls
`bind`, so it cannot reach a handler closure or a live service.

`ExtensionAdminRuntimeHost` carries `extensionId`, `adminRoot`, `pipeline`,
`repository`, `registry`, `ownSites` and `now`. The old `routes(host)` callback
and its `registerRoute` and `addSchema` operations are removed.

### One composition module normalizes once

`src/http/admin/contributions.ts` walks an `{extensionId, declaration}` list
once. It builds the ordered navigation and page entries, validates and
normalizes every route declaration (namespace prefix, ownership tag,
availability description, duplicate checks and schema collection), and returns
one read-only `ComposedExtensionAdmin` snapshot of pages, tabs, route
descriptors and schemas.

`bindExtensionAdmin` calls the same composition and then attaches behavior to
those normalized descriptors. A runtime `AdminSurface` exposes the resulting
navigation, bound routes and schemas as one required `extensionAdmin` field.
Route-contract doubles supply an explicit empty composition. Static
documentation exposes the same declaration snapshot without runtime behavior.

### Built-ins share one canonical definition table

A canonical built-in definition records its id, its runtime admin contribution
(whose `declaration` is the static one) and how to create a configured runtime
instance. The enabled runtime registry attaches the admin contribution from that
entry. `builtInExtensionAdminDeclarations()` reads the declarations from the
same table for OpenAPI generation, independent of deployment settings and
enabled state. `mastodon-*` aliases remain a configured-registry expansion; the
static table lists only canonical built-ins.

Documentation composition runs the full declaration entry point and validates
pages, tabs, routes and schemas before serializing only route contracts. It no
longer uses `createBuiltInExtensionRegistry()`, placeholder Telegram settings or
service proxies. The CLI briefly kept that fallback registry for naming built-in
extension commands when configuration could not be read; ADR-0046 replaces the
CLI path with static CLI declarations and removes the registry and its
placeholder command messages.

### One Fastify registration adapter, explicit documentation guard

Extension routes continue through `buildHttpApp` and the shared Swagger
configured for static generation. The route registration adapter accepts the
bound snapshot from a runtime surface. When it receives the handler-less
documentation snapshot instead, it registers the same normalized route metadata
and attaches a guard handler that throws if it is ever dispatched. The guard
receives no services, so documentation generation has no runtime dependency to
leak into extension declaration code.

### Acceptance

A fixture declaration whose runtime `bind` throws must still compose for
documentation and appear in the generated OpenAPI document; runtime binding
must call `bind` exactly once. For shipped built-ins, composing the enabled
runtime instances and composing the built-in definition table must produce the
same normalized navigation, page entries, route descriptors and schemas. The
existing OpenAPI ownership and availability checks remain.

## Consequences

Extension authors write static declarations beside their admin pages and put
handler construction in `bind`. The extension guide shows the two-layer form.
Runtime and documentation share validation and route normalization, and static
generation no longer depends on a synthetic extension registry. The CLI's
built-in fallback kept placeholder command messages until ADR-0046 moved CLI
contributions onto the definition table and removed them.
