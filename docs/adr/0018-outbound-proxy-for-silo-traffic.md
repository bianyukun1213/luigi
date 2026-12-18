# ADR-0018: An outbound HTTP proxy carries silo extension traffic

## Status

Accepted. Amends ADR-0008: the address guard applies to direct extension
requests; the operator-configured proxy carries extension traffic and resolves
the target address.

Amended by ADR-0019: the same proxy also carries operator-configured S3
avatar uploads through the guarded transport; Webmention delivery and own-site
discovery remain direct.

## Context

A deployment on a network where Mastodon or Telegram is reachable only through
a proxy needs the service's extension requests to leave through that proxy. The
guarded HTTP client sends `node:http`/`node:https` requests itself: it resolves
the target locally, validates every answer against `isAddressAllowed`, pins the
chosen address, and passes `agent: false`. Node's environment proxy settings do
not apply to that request shape, and local resolution of a blocked hostname can
fail before a proxy is ever involved.

The deployment shape is a sidecar HTTP proxy on the same internal network.
Webmention delivery contacts arbitrary receivers, and own-site discovery
contacts the user's site; those requests already work directly and rely on the
public-address guard.

## Decision

The optional top-level setting `outboundProxy` accepts an `http://` proxy origin
with an optional port (default `80`) and an IPv4, IPv6, or host-name host; it is
omitted or `null` when no proxy is used. It names one trusted HTTP proxy.
Credentials, a path, query, fragment, HTTPS
proxies, and SOCKS proxies are outside this decision and fail startup naming the
setting.

When configured, the service gives extensions a guarded client whose every
request opens an HTTP CONNECT tunnel through that proxy to the target authority.
The target is still limited to HTTP or HTTPS, and the redirect rules are
unchanged: each hop is validated and opens a fresh tunnel. The proxy resolves
the target hostname. For HTTPS the tunnel is wrapped in TLS using the target
hostname as SNI, and the target's certificate is verified there, so TLS stays
end to end. The proxy endpoint itself is operator configuration and is reached
directly, with no address check.

The direct guarded client is unchanged and continues to serve Webmention
endpoint discovery and delivery, plus own-site discovery crawler requests.
Supplying an explicit extension fetch to the service continues to override the
built-in client.

The proxy also carries operator-configured avatar storage uploads: the official
S3 client's request handler bridges to the same guarded transport (proxied when
`outboundProxy` is configured, direct with the public-address guard otherwise),
so a deployment whose network reaches Cloudflare only through the proxy can
store avatars. Only extension traffic and these operator-configured storage
uploads take the proxy; Webmention endpoint discovery and delivery and the
own-site discovery crawler stay on the direct guarded client.

## Consequences

Proxied extension requests no longer depend on local DNS for the silo hostname
or on the local address pin. On that path the trust boundary for the destination
address moves to the operator-configured proxy: the service validates the
scheme and redirects, while the proxy decides which address serves the host.
The proxy must therefore live on a trusted, restricted network. Deployment
documentation states this and the browser-side Mastodon authorization step.

Operators can point `outboundProxy` at a container name on an internal compose
network. A proxy that requires authentication, exposes HTTPS itself, or speaks
SOCKS is not supported. No setting bypasses the proxy for individual extension
hosts or configured storage endpoints; every silo request and avatar upload
takes the tunnel when the setting is present.

## Alternatives considered

**Rely on `HTTP_PROXY`, `HTTPS_PROXY`, and `NODE_USE_ENV_PROXY`.** Node's
environment proxy support is bypassed by the pinned `lookup` and `agent: false`
that implement the direct guard's address pin. Even if the request shape
changed, local target resolution could still be poisoned before a proxy was
consulted.

**Put a transparent TUN proxy under the container.** This requires host network
privileges and a shared network namespace, and a fake-IP DNS mode conflicts
with the public-address guard. It also routes Webmention and own-site traffic
that does not need a proxy.

**Support SOCKS, TLS-to-proxy, and proxy authentication in the same setting.**
The sidecar shape runs an unauthenticated HTTP proxy on an internal network. A
narrower accepted value keeps the validation and the trust statement clear.
