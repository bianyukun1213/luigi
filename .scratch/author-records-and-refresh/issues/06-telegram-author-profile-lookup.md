# 06: Telegram user author profile lookup by numeric id

**What to build:** Implement the optional `fetchAuthorProfile` operation for Telegram user authors by numeric id through the Bot API and the extension's injected fetch. It returns the existing `AuthorProfile` text fields plus an avatar candidate when avatar storage is enabled, returns the permanent unavailable result for an account the silo reports gone, and throws only for retryable failures. Permanent absence and temporary failure must stay distinct. `avatarsEnabled` false must perform no photo or other avatar network work. Telegram channel and group sender identities stay outside this operation. The existing manual refresh admin API and `luigi authors refresh` command must work for Telegram user authors without core changes, with tests against the local fake Bot API and the real pipeline.

**Blocked by:** 05 — Manual Mastodon author refresh through admin API and CLI

**Status:** ready-for-agent

- [ ] Telegram user authors refresh by numeric id through the injected Bot API, mapping display name, handle, profile URL and (when enabled) avatar candidates into the existing `AuthorProfile` shape.
- [ ] A permanent missing/blocked user yields unavailable while snapshots remain; temporary Bot API errors remain retryable and sanitized with no credentials in errors or descriptors.
- [ ] With avatar storage disabled there are no avatar lookups; channel and group sender identities remain unsupported.
- [ ] Existing manual refresh through admin API and CLI updates a Telegram user author's live pages and avatar according to ticket 05's outcomes.
- [ ] Extension tests use the local fake Bot API and integrated service/API/CLI tests pass; typecheck and full suite pass.
