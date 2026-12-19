# 10: syndication-mappings

**What to build:** Syndication mappings become a first-class persisted record and change what a target is. A mapping pairs a copied post on a silo with the user's own-site post it syndicates; target computation uses the mappings, so a like or boost on a mapped copy produces a Webmention to the mapped own post even when the interaction itself links nowhere on the own sites. Mappings live in both repository implementations and survive restarts. Two routes write the same mapping table: discovery (next ticket), and a manual import of a batch from a local file through a CLI command. A manually imported mapping and a discovered mapping for the same pair resolve to one mapping. A mapping that disappears from the user's site stops being used, while existing records are not destroyed. A mapping to a URL outside the configured own sites never becomes a target.

**Blocked by:** 04 (cli-accounts)

**Status:** done

- [x] A like or boost on a copy of the user's post that maps to an own-site post produces a Webmention targeted at that post, with no link to the own site in the interaction.
- [x] A mapping to a URL outside the configured own sites never becomes a target.
- [x] Mappings persist across a restart in SQLite, and the in-memory repository enforces the same uniqueness as SQLite.
- [x] A batch of mappings can be imported by hand from a local file through a CLI command; a malformed import is reported and imports nothing.
- [x] A manually imported mapping and a discovered mapping for the same pair resolve to one mapping rather than two.
- [x] A mapping that disappears from the user's site stops being used, and existing records are not destroyed.
- [x] An interaction with no mapping and no own-site link still produces no target.

## Comments

Implemented `syndication_mappings` as migration 4 with a unique `(silo_url, own_site_url)` pair in both the SQLite and in-memory repositories. A mapping carries a `manual` claim and a `discovered` claim; it is active while either holds. Manual import adds the manual claim, discovery sync replaces the discovered claims for one own-site post and only retracts its own claim, so retraction stops use without deleting the mapping or any interaction/target records.

Core target computation now consults active mappings from the interaction's silo URL and from links whose role is `reply-to` or `quoted-post`, matching exactly or through the extension's `canonicalizeSiloUrl`. Only mapped URLs on the configured own sites become targets; mapped targets rank by role alongside explicit links. Adding a mapping retargets interactions already on record and delivers the newly created target rows; an unchanged poll also adds target rows reached by current mappings.

`luigi import-mappings <file>` (also `luigi mappings import <file>`) validates a local JSON batch (`{mappings: [{siloUrl, ownSiteUrl}]}` or a bare array) before sending it to `POST /admin/api/mappings/import` with the management token. The same validation runs on the admin route, so a malformed entry at any position rejects the whole batch before any write. Tests cover the pipeline, both repositories, SQLite restart, CLI import, malformed import, admin auth and deduplication. `npm run typecheck` and `npm test` pass (286 tests).
