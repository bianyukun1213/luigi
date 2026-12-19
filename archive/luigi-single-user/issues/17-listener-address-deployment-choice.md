# 17: listener-address-deployment-choice

**What to build:** Remove the address classification from `listen`. Keep only
`host:port` syntax validation so a host name or any IP literal can be used,
with reachability controlled by the deployment's proxy, firewall, or container
network.

**Blocked by:** None

**Status:** done

- [x] `listen` accepts any host name or IP literal, including public addresses and wildcards.
- [x] Malformed `host:port` values still fail startup naming `listen`.
- [x] Wildcard binds still give local management links and the OAuth callback the corresponding loopback address.
- [x] README, deployment guide, specification, and ADR-0017 state that proxy routing covers only requests that reach the proxy and that listener reachability is a network boundary.
- [x] Tests cover accepted public and hostname listeners, malformed syntax, and wildcard local links.

## Comments

`parseListen` now validates host:port syntax and the port range only. The
address classification and its dependency in the configuration parser are
removed. `ConfiguredService.localUrl` and the admin OAuth callback now use the
configured host with the actual bound port, so host-name listeners keep a
consistent management address; wildcard binds still map to loopback.

`npm run typecheck` and `npm test` pass (341 tests).
