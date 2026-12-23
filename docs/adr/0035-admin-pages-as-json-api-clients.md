# ADR-0035: Admin pages as clients of the admin JSON API

## Status

Accepted. Extends ADR-0034's Fastify and Eta web stack: Eta continues to own
the HTML document shell, and browser JavaScript becomes a client of the same
admin JSON API as the CLI.

Amended by ADR-0042: built-in extensions are registered only when enabled
for the start, and extension-specific admin pages, routes and CLI commands
exist only while their extension is enabled.

## Context

The admin pages render their data with server-side Eta views and change state
through HTML form routes, while the CLI changes the same state through the
admin JSON API. Every new operator capability therefore needs work in two HTTP
surfaces, and validation, error rendering and feature availability can drift
between them. Allowing browser JavaScript removes the constraint that every
administrative view and action must work as a server-rendered document, so one
management contract can serve both the browser pages and the CLI.

## Decision

The admin JSON API under `<admin root>/api/*` is the single management
capability layer for the Admin pages and the CLI. Both surfaces use the same
endpoints, request shapes, domain validation and standard error envelope. The
Admin pages authenticate with the existing `HttpOnly`, `SameSite=Strict`
administration cookie; the CLI authenticates with `Authorization: Bearer`.
Browser JavaScript never reads or stores the management token.

Every Admin JSON API follows one RESTful resource contract: plural
kebab-case collections, item URLs, standard HTTP methods and status codes,
single resources returned as resource objects, collections as
`{"items":[...]}` with metadata, and the existing
`{statusCode,error,message}` error envelope. Non-CRUD operations use
resource-noun subresources such as `refreshes`, `resends`, `runs`, `imports`
and `commits`. Legacy RPC paths and response shapes are removed with no
compatibility layer. Telegram history import (ADR-0036) and the operator
tombstone (ADR-0037) extend the same resource set; ADR-0038 supersedes
ADR-0036 with the external-exporter bundle contract. The accepted resource
and status contract is recorded in
[`contracts/admin-json-api/behavior.md`](../../contracts/admin-json-api/behavior.md).

Every existing Admin page keeps its URL and the new Authors page lives at
`<admin root>/authors`; each returns an Eta HTML shell with the navigation.
Native browser ES modules, with no build step, fetch the admin JSON API,
render the tables and forms, show loading and error states, and poll the task
list while work is active. Server-rendered data views and HTML form action
routes are removed. Two HTML exceptions remain: the token entry at
`<admin root>?token=...` and the `<admin root>/oauth/callback` result page.

The JSON API is completed with the capabilities the pages still need:
interaction list, interaction detail, the examined-without-Webmention window,
target resend, the own-sites list, and the task metadata that controls the
force-full-run checkbox and the disabled reason. Accounts, blocklist, mappings
and authors are part of the same redesigned resource set. Own sites can be
viewed and syndication mappings can be viewed and manually imported from both
the Admin page and the CLI. Author listing and author refresh are Admin-page
capabilities; the CLI `authors` commands are removed. `own-sites list` and
`mappings list|import` are the canonical CLI commands, and the old
`import-mappings` alias is removed. No compatibility shims are kept for the
removed CLI commands or HTML form routes.

Built-in extensions remain always registered: the Mastodon and Telegram
extensions, and configured Mastodon aliases, have no enable/disable switch.
Extension-specific entries such as the Telegram history-import area are not
conditional on a separate extension-enabled state.

This paragraph is superseded by ADR-0042.

## Consequences

Each management capability has one implementation of its request validation,
error mapping and state change. The Admin UI now requires JavaScript, and its
DOM rendering must escape or avoid interpolating untrusted silo content. The
browser modules are served under the admin root behind the existing
administration authentication. Server-rendered data-view tests are replaced
by JSON API contract tests and client-module tests.
