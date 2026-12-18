# 01: Ignore Telegram comments without text

**What to build:** Change only the Telegram extension's classification so a comment is an `in-reply-to` interaction only when `text` or `caption` contains non-whitespace content. Missing, empty or whitespace-only content means classification returns nothing: no interaction record, source page, target or Webmention, counted as dropped and logged through the existing `item classified as nothing` event. Body selection prefers the first non-blank of text/caption and preserves its content. Comments with a non-blank caption remain normal replies with that caption, while their image is not archived. Ignored comments must still be registered in thread/cursor bookkeeping so nested/thread replies resolve to the original channel post. Channel posts keep `own-post`; other silos, schema/config/admin UI and historical empty-body interactions remain unchanged.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Photo-only, sticker-only, document-only, video-only and whitespace-only Telegram comments classify as nothing while text comments and captioned media comments remain `in-reply-to`.
- [ ] Caption body selection and whitespace handling match the spec, including `text` precedence with caption fallback.
- [ ] Polling contentless comments creates no records/pages/targets/Webmentions, increments `dropped` and emits the classification log; captioned replies still render valid source pages and deliver.
- [ ] Nested and thread-only replies under an ignored image-only comment still resolve to the original channel post and become interactions.
- [ ] Edited messages that gain text can later become interactions; no-text channel posts remain own-post; existing empty-body interactions are not migrated, tombstoned or re-sent.
- [ ] Telegram extension/pipeline tests cover the above and all existing Telegram/Mastodon behavior remains green; no new config, schema, UI or core policy branch is added.

