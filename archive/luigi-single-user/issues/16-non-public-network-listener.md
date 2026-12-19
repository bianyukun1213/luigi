# 16: non-public-network-listener

**What to build:** Let `listen` bind a non-public network address so a reverse
proxy in another internal host or container can reach the source pages. Keep
the single listener and the source-only public proxy boundary. Loopback stays
the safest and unchanged deployment.

**Blocked by:** None

**Status:** done

- [x] `listen` accepts loopback, `localhost`, non-public IP literals (private, CGNAT, link-local, IPv6 ULA), and the wildcards `0.0.0.0` and `::`.
- [x] Public IP literals and arbitrary hostnames fail startup naming `listen`.
- [x] Wildcard binds give local management links and the OAuth callback the corresponding loopback address (`127.0.0.1` or `::1`).
- [x] The CLI, management link, and OAuth callback use the configured LAN address when `listen` names one.
- [x] The reverse-proxy samples still forward only the source-page prefix; docs explain the LAN admin exposure and network restriction.
- [x] Tests cover the configuration decisions, wildcard local links, an actual wildcard listener, admin token access, and unchanged source URLs.

## Comments

`listen` now rejects only public IP literals and non-`localhost` hostnames.
`formatClientListenAddress` turns an unspecified wildcard into a loopback
client address for management links, the CLI, and the OAuth callback. For a
specific LAN address the bound address itself is already reachable from that
host.

The listener and its routes are unchanged. A LAN or wildcard bind exposes the
token-guarded admin surface on that network; ADR-0016 records the boundary,
the plain-HTTP warning, and the requirement to keep admin routes out of the
public proxy. A reverse proxy on another host points only its source location
at the LAN address.

`npm run typecheck` and `npm test` pass (342 tests).

ADR-0017 later removes the address classification: `listen` now accepts any
host name or IP literal, and deployment networking controls reachability.
