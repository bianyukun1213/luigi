# ADR-0016: A non-public network listener for a separate reverse proxy

## Status

Accepted. Amends the loopback-only listener rule in ADR-0012 and ADR-0015.
Amended by ADR-0017: `listen` accepts any host name or IP literal, and the
deployment network controls reachability.

## Context

ADR-0012 bound the HTTP listener to loopback so the admin surface stayed on the
machine running `luigi`. A reverse proxy in another container or on another
internal host cannot reach that listener. A deployment needs the proxy to reach
the public source pages over an internal network while public ingress reaches
only the source-page prefix.

## Decision

`listen` accepts `localhost`, loopback addresses, non-public IP literals
(private, CGNAT, link-local, and IPv6 ULA), and the unspecified wildcards
`0.0.0.0` and `::`. Public IP literals and arbitrary hostnames fail startup
naming `listen`. The single listener still serves both source pages and the
admin routes under the configured base path.

The reverse proxy continues to forward only the source-page prefix. The admin
routes remain token-guarded and stay out of the public proxy. A non-loopback
bind makes those routes reachable from every network that can reach the
listener's address; the loopback-only guarantee for admin applies when `listen`
is loopback. A wildcard bind covers every interface the host has, including
public ones, so the operator restricts it with the host firewall or an isolated
container network.

Management links and the CLI use the bound address. With a wildcard bind they
use the corresponding loopback address (`127.0.0.1` for `0.0.0.0`, `::1` for
`::`). The OAuth callback follows the same management address.

## Consequences

Existing loopback configurations keep their URLs and behavior. A deployment
with a reverse proxy on another internal host or container can bind a LAN
address or wildcard and point that proxy at the listener. `publicUrl` remains
the public URL generated for source pages and is independent of `listen`.

Admin traffic on a non-loopback listener uses plain HTTP, so the management
token and cookie cross that network in the clear. Use a trusted or isolated
network, firewall the listener, and keep admin paths out of the public proxy.
Keeping the proxy on the same host with a loopback listener remains the
strongest boundary.

## Alternatives considered

**Accept any hostname or public address.** A hostname can resolve to a public
interface, so the safe local default would be lost without a deliberate
internal-network choice. Public IP literals stay rejected.

**A separate source-only listener beside the admin listener.** That would keep
admin on loopback while exposing only source pages on a LAN socket, at the cost
of a second address setting, lifecycle, link derivation, and OAuth callback
choice. The current single listener plus network restriction covers the
internal-proxy deployment without that configuration surface.
