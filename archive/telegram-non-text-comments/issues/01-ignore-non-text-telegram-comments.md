# 01: Ignore Telegram comments without text

**What to build:** Change only the Telegram extension's classification so a comment is an `in-reply-to` interaction only when `text` or `caption` contains non-whitespace content. Missing, empty or whitespace-only content means classification returns nothing: no interaction record, source page, target or Webmention, counted as dropped and logged through the existing `item classified as nothing` event. Body selection prefers the first non-blank of text/caption and preserves its content. Comments with a non-blank caption remain normal replies with that caption, while their image is not archived. Ignored comments must still be registered in thread/cursor bookkeeping so nested/thread replies resolve to the original channel post. Channel posts keep `own-post`; other silos, schema/config/admin UI and historical empty-body interactions remain unchanged.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Photo-only, sticker-only, document-only, video-only and whitespace-only Telegram comments classify as nothing while text comments and captioned media comments remain `in-reply-to`.
- [x] Caption body selection and whitespace handling match the spec, including `text` precedence with caption fallback.
- [x] Polling contentless comments creates no records/pages/targets/Webmentions, increments `dropped` and emits the classification log; captioned replies still render valid source pages and deliver.
- [x] Nested and thread-only replies under an ignored image-only comment still resolve to the channel's own post; they remain classified as nothing by the existing direct-comments-only rule.
- [x] Edited messages that gain text can later become interactions; no-text channel posts remain own-post; existing empty-body interactions are not migrated, tombstoned or re-sent.
- [x] Telegram extension/pipeline tests cover the above and all existing Telegram/Mastodon behavior remains green; no new config, schema, UI or core policy branch is added.

## Comments

Implemented on `feat/telegram-non-text-comments` (ticket commit `0ce1b84`, merged in `03d218e`; review fixes in `562ec20`, merged in `3023e1b`).

Resolution note: the Testing Decisions sentence saying a text reply nested under an ignored image-only comment should "produce an interaction" conflicts with the already-merged direct-comments-only rule (`210d4f8`, ADR-0020). That rule is kept intact: nested and thread-only replies still register in routing state and normalize with the channel post as their reply-to subject, while classifying as nothing. Only direct comments with non-whitespace `text` or `caption` become `in-reply-to`.

Code-review fixes: comment-only text selection no longer changes channel-post bodies or automatic-forward matching; media fixtures carry real attachment fields and assert attachments stay out of pages and Bot API requests; an edited media comment gaining text is covered through the real pipeline; wording follows the glossary.
