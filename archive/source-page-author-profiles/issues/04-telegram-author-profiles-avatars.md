# 04: Telegram author profiles and avatars

**What to build:** Make Telegram comments show the commenter's profile and photo on the source page. Map the sender user's first/last name, username handle and `t.me` profile URL; handle `sender_chat` attribution using title/username and downloadable chat photo where the Bot API exposes it. Retrieve profile photos through the configured Bot API base using the injected client (list photos, choose candidate sizes largest-to-smallest within the 1 MiB/format rules, get file path and download), and never expose the bot token in pages, descriptors, jobs, logs or errors. Missing values use the documented fallback; transient photo/download failures produce retryable descriptors handled by the existing download/upload job loop, while missing/permanently invalid images leave the avatar absent and text profile intact.

**Blocked by:** source-page-author-profiles/01 — Store and render author profile snapshots; source-page-author-profiles/02 — Cache uploaded avatars through the official S3 SDK; source-page-author-profiles/03 — Retry avatar downloads and show Mastodon avatars

**Status:** done

- [x] Telegram comments map display name, `@username` handle and profile URL; `sender_chat` title/username/photo and missing-field fallbacks work; bot-authored own-action and channel-post behavior is unchanged.
- [x] Profile photo retrieval uses only the injected Bot API client/configured base, handles all photo sizes and chooses the largest valid image under the ceiling.
- [x] Retry descriptors contain no token or token-bearing URL; later deferred retrieval uses the current credential and produces the same validated upload path.
- [x] Missing/permanently invalid photos omit only the avatar; transient failures are queued/retried without blocking the Webmention, and successful recovery updates the page without resend.
- [x] Tests with the local fake Telegram API cover text profile, profile-photo calls, size choice, sender_chat, token redaction, descriptor retry and rendered source page.

## Comments

Implemented in `7a2af20` and merged into `feat/source-page-author-profiles` as
`720685f`. Telegram comments map the sender user's name, username handle and
profile URL; `sender_chat` attribution uses title, username and downloadable
chat photo. Photo lookup uses the injected client and configured API base,
lists photos, sorts sizes largest-to-smallest, validates bytes and chooses the
largest valid image under 1 MiB; transient failures enqueue credential-free
descriptors retried with the account's current credential. Docs, ADR-0019, the
amended ADR-0008/0018, glossary, deployment guide and extension author guide
are updated. `npm run typecheck` and `npm test` pass (500 tests).
