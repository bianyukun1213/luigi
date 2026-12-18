# ADR-0014: A public base path for subdirectory hosting

## Status

Accepted. Amended by ADR-0015: admin routes follow the configured subdirectory on loopback.

## Context

`publicUrl` originally kept only an origin. A deployment behind a reverse proxy
may serve `luigi` beneath a path such as `https://example.com/luigi`, and the
Webmention `source` URL must be the public URL a receiver can fetch.

## Decision

`publicUrl` keeps its pathname with trailing slashes removed and accepts no
query, fragment, or credentials. Source pages are addressed as
`<publicUrl>/i/<opaqueId>`.

The loopback listener serves source pages at both `<basePath>/i/<opaqueId>` and
`/i/<opaqueId>`. A reverse proxy may preserve the public prefix or strip it
before forwarding. Admin routes stay at the loopback root as `/admin`, so the
management link, cookie path, and OAuth callback keep their existing shape.

## Consequences

Existing root deployments keep the same `publicUrl` and URLs. Subdirectory
deployments gain public source URLs under their prefix, and the proxy samples
forward only that prefix. Public source-page path matching is explicit, while
the internal root route stays available to a prefix-stripping proxy.
