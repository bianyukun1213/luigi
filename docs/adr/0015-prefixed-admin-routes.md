# ADR-0015: Admin routes follow the public base path on loopback

## Status

Accepted. Amends the admin-route consequence of ADR-0014 and the admin path in
ADR-0012. Amended by ADR-0016 and ADR-0017: the admin listener may bind any
configured network address.

## Context

ADR-0014 introduced a public subdirectory for source pages while keeping admin
routes at `/admin`. The management link, cookie path, UI links and form
actions, CLI admin requests, and OAuth callback each carried a root-relative
`/admin` path. A deployment at `https://example.com/luigi` would therefore use
two URL conventions on the same loopback listener.

## Decision

The loopback admin root is the normalized pathname of `publicUrl` followed by
`/admin`. A root deployment keeps `/admin`; a deployment at
`https://example.com/luigi` uses `/luigi/admin`. The listener serves admin
routes only at that root. Source pages keep both the prefixed route and the
internal `/i/<opaqueId>` route from ADR-0014.

Every admin address uses the same root: the management link printed by
`luigi link`, the browser cookie's `Path`, the server-rendered navigation,
interaction links, resend form actions, redirects, JSON admin routes called by
the CLI, and the OAuth redirect URI
`http://<listen><admin root>/oauth/callback`. The root deployment value is
`/admin`; the subdirectory deployment value is `/luigi/admin`.

Admin routes remain reachable only on the loopback listener. The reverse-proxy
samples continue to forward only the source-page prefix and give no admin path
a public location.

## Consequences

Root deployments keep every existing admin URL. A subdirectory deployment has
one canonical admin namespace on loopback, and the CLI derives it from the same
configuration the service reads.

Changing a deployment from root hosting to a subdirectory moves its management
link and OAuth callback. The OAuth application registration must include the
subdirectory in its redirect URI, and the unprefixed loopback admin path
answers `404`. Existing source-page URLs and the internal source-page alias are
unchanged.
