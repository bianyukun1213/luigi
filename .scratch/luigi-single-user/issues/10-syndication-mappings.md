# 10: syndication-mappings

**What to build:** Syndication mappings become a first-class persisted record and change what a target is. A mapping pairs a copied post on a silo with the user's own-site post it syndicates; target computation uses the mappings, so a like or boost on a mapped copy produces a Webmention to the mapped own post even when the interaction itself links nowhere on the own sites. Mappings live in both repository implementations and survive restarts. Two routes write the same mapping table: discovery (next ticket), and a manual import of a batch from a local file through a CLI command. A manually imported mapping and a discovered mapping for the same pair resolve to one mapping. A mapping that disappears from the user's site stops being used, while existing records are not destroyed. A mapping to a URL outside the configured own sites never becomes a target.

**Blocked by:** 04 (cli-accounts)

**Status:** ready-for-agent

- [ ] A like or boost on a copy of the user's post that maps to an own-site post produces a Webmention targeted at that post, with no link to the own site in the interaction.
- [ ] A mapping to a URL outside the configured own sites never becomes a target.
- [ ] Mappings persist across a restart in SQLite, and the in-memory repository enforces the same uniqueness as SQLite.
- [ ] A batch of mappings can be imported by hand from a local file through a CLI command; a malformed import is reported and imports nothing.
- [ ] A manually imported mapping and a discovered mapping for the same pair resolve to one mapping rather than two.
- [ ] A mapping that disappears from the user's site stops being used, and existing records are not destroyed.
- [ ] An interaction with no mapping and no own-site link still produces no target.
