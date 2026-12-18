# 01: Channel-scoped account blocklist core and management API

**What to build:** Introduce the channel-scoped account blocklist as a core policy feature. Normalized interactions may carry a stable native channel key; Telegram comments derive it from the subject channel's chat id, while extensions without channels fall back to the stable account identity. Persist exact canonical author identities in a new SQLite table keyed by extension id, channel key and author identity, with matching memory-repository behavior, idempotent add/remove, deterministic listing and persistence independent of silo account connections. Add a shared core blocklist service and an authenticated admin JSON API for list/add/remove with strict validation, 401 protection and 400 errors. The policy gate refuses a new interaction from a blocked author in its channel scope before creating any record/page/target: no Webmention is sent, `suppressed` increments, the examined window and lifecycle log carry the blocklist reason and scope. Existing recorded interactions remain fully unaffected by later blocks; removal permits later observations. Admin web pages stay unchanged.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Migration/repository support creates the per-scope blocklist table with uniqueness and timestamps, both repositories match, and entries survive restart and account disconnect/reconnect.
- [ ] Extension contract plus Telegram/Mastodon normalization provide the documented channel scope, and a missing key falls back to the account identity.
- [ ] Default empty blocklist allows all existing interactions; a blocked new interaction produces no interaction/source page/target/Webmention, increments `suppressed`, appears in examined explanations and logs with reason/scope/author.
- [ ] Exact canonical author identity matching is used; non-public and own-action refusal precedence stays unchanged; existing interactions still update/refetch/deliver after a later block and no resends are triggered by blocklist changes.
- [ ] Admin API list/add/remove is idempotent, supports scope filtering, validates registered extension/non-blank scope/author, returns the stored canonical fields and enforces existing admin authentication.
- [ ] Add/remove writes take effect immediately without restart and emit sanitized lifecycle logs; admin HTML pages are unchanged.
- [ ] Glossary/docs and pipeline, repository, durability, extension and service/API tests cover the behavior.

