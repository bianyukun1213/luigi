# ADR-0017: The listener address is a deployment choice

## Status

Accepted. Amends ADR-0016 by removing its address classification.

## Context

ADR-0016 allowed loopback, non-public IP literals, and wildcard listeners. That
classification still rejected public IP literals and host names. Deployments
can place `luigi` behind an ingress proxy, container port mapping, or firewall
that already decides which interfaces and clients reach the process. The
application cannot observe that network layout reliably.

## Decision

`listen` is validated only as `host:port` syntax with a port in range. Any host
name or IP literal is accepted, including loopback, LAN, public addresses, and
the unspecified wildcards `0.0.0.0` and `::`. The host is normalized to
lowercase with a trailing dot removed. The service binds the configured
address.

The reverse proxy forwards only the source-page prefix. Reachability of the
listener is the deployment's responsibility: loopback keeps the admin surface
on the service machine; a wildcard or public bind makes both source and admin
routes reachable from whichever networks can connect to that port. Firewalls,
security groups, container networks, and port publishing define that boundary.

Management links and the CLI use the bound address. A wildcard bind maps to
the corresponding loopback address for local clients (`127.0.0.1` for
`0.0.0.0`, `::1` for `::`). The OAuth callback follows the same management
address.

## Consequences

Operators can bind host names and public addresses needed by their proxy or
container setup without an application-side allowlist. The configuration
guardrail against exposing the admin surface through an accidental public bind
is removed. Documentation must state that the reverse proxy controls only the
requests that pass through it, and that direct connections to the listener
bypass its routing rules.

Admin traffic uses plain HTTP on the configured listener, so non-loopback
admin access exposes the management token and cookie to that network. Bind
loopback when the proxy shares the host or network namespace, or restrict the
listener port to the proxy and trusted networks.

## Alternatives considered

**Keep a non-public address allowlist.** It prevents some accidental public
binds, but rejects host names and public addresses that a firewall or
container port mapping already makes safe. Network configuration remains the
authoritative access control.

**Add an explicit allow-public flag.** This preserves a second configuration
decision for the same deployment networking choice. The bind address already
expresses that intent.
