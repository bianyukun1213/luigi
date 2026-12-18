# 14: subdirectory-hosting

**What to build:** Let `luigi` be hosted under a public subdirectory such as
`https://example.com/luigi`. `publicUrl` keeps its path, source-page URLs include
that base path, and the HTTP listener serves source pages at the prefixed route
while retaining the internal `/i/` route for prefix-stripping proxies. Admin
routes and the loopback management link keep their existing `/admin` location.

**Blocked by:** None

**Status:** done

- [x] `publicUrl` accepts a subdirectory, removes trailing slashes, and rejects a query string, fragment, or credentials with a message naming `publicUrl`.
- [x] Source-page URLs are `<publicUrl>/i/<opaqueId>`, including the configured subdirectory.
- [x] Delivered Webmention `source` values and the canonical URLs rendered on source pages include the subdirectory.
- [x] The listener serves `/luigi/i/<opaqueId>` when `publicUrl` is `https://example.com/luigi`, and the internal `/i/<opaqueId>` route still reaches the same page.
- [x] Admin routes, management links, cookies, and OAuth callbacks remain on the loopback root.
- [x] Caddy and nginx subdirectory samples forward only `/luigi/i/*` to the loopback listener; `/admin` stays outside the public surface.
- [x] Configuration, URL generation, routing, delivery, admin display, and proxy samples are covered by automated checks.

## Comments

`publicUrl` now keeps a normalized pathname. `sourceUrlFor` joins the base path
with `/i/<opaqueId>`, which also fixes the delivery `source` and admin public URL
display. `LuigiHttpServer` accepts a normalized `basePath` from the running
service and routes both the prefixed and internal source paths while leaving
admin at the root.

The deployment guide and README explain subdirectory hosting, and
`docs/reverse-proxy/` includes root and `/luigi` samples for both Caddy and
nginx. `npm run typecheck` and `npm test` pass (336 tests).
