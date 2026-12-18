# 15: admin-subdirectory

**What to build:** Let the loopback admin surface follow the subdirectory of
`publicUrl` the same way source pages do. With
`publicUrl = https://example.com/luigi`, the admin root becomes
`/luigi/admin`; the management link, cookie path, UI links and form actions,
CLI admin requests, and OAuth callback all keep that prefix. Admin routes stay
loopback-only and the public proxy keeps forwarding only source pages.

**Blocked by:** None

**Status:** done

- [x] The admin root is the normalized `publicUrl` pathname plus `/admin`, with `/admin` for a root deployment.
- [x] The listener serves admin routes only under that root; the unprefixed `/admin` path answers `404` in a subdirectory deployment.
- [x] The management link printed by `luigi link`, the admin cookie path, UI navigation, interaction links, resend actions, and redirects use the prefixed admin root.
- [x] Every CLI admin request uses the prefixed JSON API, and the OAuth redirect URI and callback use the prefixed callback path.
- [x] Reverse-proxy samples still forward only source pages and never the admin root.
- [x] Root-deployment behavior is unchanged, and tests cover the subdirectory link, cookie, views, resend, CLI, and OAuth flow.
- [x] README, deployment guide, and ADRs 0014/0015 describe the admin root and its loopback-only boundary.

## Comments

`adminRootPath` in `src/core/opaque-id.ts` now owns the loopback admin root,
matching the existing base-path owner used by source URLs. `AdminSurface`
accepts the configured base path, serves only the prefixed routes, and passes
the prefixed root into all view renderers and redirects. The browser cookie's
`Path` and the OAuth callback follow it too.

The CLI derives the same root from `publicUrl` for its management link and
admin API client. Source pages retain both prefixed and internal `/i/` routes;
the admin root alone moves. The reverse-proxy samples remain source-only.

`npm run typecheck` and `npm test` pass (338 tests).
