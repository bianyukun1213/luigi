# Spec: ignore Telegram comments with no text

Status: done

> Historical record. ADR-0024 superseded this feature: Telegram direct comments now propagate regardless of text or caption, including contentless media comments.

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0003](../../docs/adr/0003-listen-only-and-hosted-source-pages.md), [ADR-0008](../../docs/adr/0008-extension-contract.md), [ADR-0013](../../docs/adr/0013-examined-item-explanations.md), and the Telegram extension documentation.

## Problem Statement

The Telegram extension classifies every comment in a channel's linked discussion group as an `in-reply-to` interaction. Its normalized body is the message's text or caption, which is empty when someone posts only an image or another attachment without text. That produces a source page with an empty `e-content`, a poor rendering for readers and Webmention consumers, even though the comment carries no text to copy.

Ignoring these contentless comments needs to avoid breaking their role in the Telegram discussion graph: replies nested under an image-only comment must still resolve to the original channel post and become replies when they contain text. The rule also stays scoped to Telegram; other silos keep their own content models and no attachment archiving is introduced.

## Solution

The Telegram extension treats a comment as a propagatable interaction only when its `text` or `caption` contains non-whitespace content. A comment with neither is classified as nothing: no interaction, source page, target or Webmention is created, and the ordinary `item classified as nothing` log line records that the extension discarded it.

Comments whose caption contains text remain normal `in-reply-to` interactions and render the caption as their body. The image or attachment itself is not copied or displayed. Message routing still registers every incoming discussion message, so nested replies under an ignored image-only comment continue to resolve through the stored thread links. Existing empty-body interactions created before this change remain untouched; the rule is prospective.

## User Stories

### Empty comments no longer create empty pages

1. As a site owner, I want a Telegram comment with only an image and no caption to stop becoming an interaction, so that no source page with empty content is minted.
2. As a site owner, I want that image-only comment not to produce a Webmention, so that receivers never see a mention whose page says nothing.
3. As a site owner, I want a sticker-only comment to be ignored by the same rule, so that other attachment-only comments have consistent behavior.
4. As a site owner, I want a document-only or video-only comment with no text to be ignored, so that the rule covers media types this extension does not display.
5. As a site owner, I want a comment whose only text or caption is whitespace to be ignored, so that blank formatting cannot create a misleading empty interaction.
6. As a site owner, I want an ignored comment to produce no interaction record, source page or target rows, so that contentless interactions are not retained as if they were propagatable.
7. As a site owner, I want an ignored comment counted in the poll's `dropped` total, so that poll summaries show that the extension discarded it as non-propagatable.
8. As a site owner, I want the existing `item classified as nothing` log event for an ignored comment, including its silo item id and account context, so that I can understand why it did not become a mention.
9. As a site owner, I want ignored comments not to create an `Examined` refusal explanation, because the extension classified them as nothing rather than the core refusing a propagatable interaction.
10. As a site owner, I want an ignored comment to consume no target computation or delivery attempt, so that no outbound request happens for it.

### Text-bearing comments remain interactions

11. As a site owner, I want a normal text comment to remain an `in-reply-to` interaction exactly as before, so that text discussions continue to become Webmentions.
12. As a site owner, I want a photo or other media comment with a non-whitespace caption to remain an `in-reply-to` interaction, so that the accompanying words are still published.
13. As a site owner, I want the body of that captioned comment to be the caption text, preserving its content, so that readers see what the person wrote.
14. As a site owner, I want the body to prefer `text` when present and non-blank and otherwise use a non-blank `caption`, so that both Telegram message fields are handled consistently.
15. As a site owner, I want the image or attachment of a captioned comment to remain outside the source page in this version, so that this change stays focused on empty content.
16. As a site owner, I want a text or caption consisting only of whitespace to be treated as absent, while non-blank content keeps its original formatting, so that leading/trailing whitespace does not accidentally discard a real comment.
17. As a site owner, I want a comment containing a URL in its text to remain a normal interaction, so that link-bearing comments are not confused with media-only comments.
18. As a site owner, I want an edited comment that gains non-whitespace text to become an interaction on a later poll, so that a previously ignored media message can still be propagated after the user adds words.
19. As a site owner, I want an edited comment whose content becomes blank to stop being classified as an interaction, following the existing pipeline's classification behavior for future observations, so that classification stays pure and deterministic.

### Discussion threading stays intact

20. As a site owner, I want an image-only comment to remain part of the extension's stored link/thread routing even though it is not propagated, so that replies to it still find the original channel post.
21. As a site owner, I want a text reply nested under an ignored image-only comment to still normalize as an `in-reply-to` interaction, so that ignoring the parent does not drop valid child comments.
22. As a site owner, I want a thread-only reply whose route passes through an ignored comment to continue resolving to the correct channel post, so that Telegram's alternate thread identifiers keep working.
23. As a site owner, I want the ignored comment's message still recorded in the update cursor bookkeeping, so that the persisted offset and routing snapshots behave as before.
24. As a site owner, I want the change limited to classification, so that link extraction, subject resolution, cursor storage, loss windows and recognition of automatic forwards are unchanged.
25. As a site owner, I want a channel post with no text to keep its existing `own-post` classification, because own posts are stored for interaction discovery and never become source pages; the new no-text rule applies to comments.

### Scope and compatibility

26. As a site owner, I want this rule to apply only to the Telegram extension, so that Mastodon and every other extension keep their current content and classification rules.
27. As a site owner, I want no generic core rule that refuses empty-body interactions, because likes, reposts, bookmarks and other valid interactions legitimately have empty bodies.
28. As a site owner, I want existing Telegram interactions and source pages created before this change to remain exactly as they are, so that upgrading does not tombstone, delete, edit or re-notify historical mentions.
29. As a site owner, I want no placeholder text to be fabricated for old or future media-only comments, so that the source page never claims wording the person did not write.
30. As a site owner, I want no new configuration setting for this rule, so that existing configs adopt the corrected behavior automatically.
31. As a site owner, I want the source page for a captioned media comment to remain valid microformats2 and link every target as before, so that Webmention verification is unaffected.
32. As a site owner, I want the existing Telegram extension's public behavior elsewhere to stay unchanged, so that bot identity, polling, loss windows, Telegram URL canonicalization and error mapping continue to work.
33. As an operator, I want the Telegram extension documentation to explain that contentless media comments are ignored while captioned media comments keep their caption, so that I know which comments are expected to produce Webmentions.

## Implementation Decisions

### Classification rule

- The change lives in the Telegram extension's pure `classify` rule. A `channel-post` item still returns `own-post` regardless of text content. A `comment` item returns `in-reply-to` only when the message has usable textual content; otherwise it returns `null` (the existing classification vocabulary for "nothing to propagate").
- Usable textual content means `text` or `caption` contains at least one non-whitespace character after trimming for the emptiness test. Whitespace-only, missing, empty-string and undefined values count as absent. The general image-only, sticker-only, document-only, video-only and other attachment-only comments all follow this one rule without enumerating media types.
- Body selection uses the same precedence as today (`text` first, then `caption`) but skips blank values: use the first of `text`/`caption` that has non-whitespace content; preserve the selected string's content for rendering (no aggressive rewriting beyond the emptiness decision). If both are blank the comment is not propagatable.
- The rule is implemented in the extension, not as a core-wide empty-body rejection: own posts and non-text interaction types (likes/reposts/bookmarks/etc.) have legitimate content models outside this rule. Mastodon and other extensions are untouched.
- No new normalized field, schema column, config key, admin UI element or log event is required. The existing pipeline path for extension classification returning `null` handles dropped count, no record, and `item classified as nothing`.

### Threading and cursor behavior

- `recordMessage` continues to register every resolved discussion message in the cursor's links/threads and emit the item for classification. Classification returns `null` later for contentless comments; this must not remove or skip routing bookkeeping.
- Therefore subject resolution for direct replies, nested replies, external/reply-to chains and thread identifiers remains unchanged. An ignored comment can still be the parent node that lets a child comment resolve to the original channel post.
- Cursor serialization, offset advancement, loss-window accounting, update deduplication and automatic-forward handling are unchanged.

### Prospective compatibility

- Only observations after the change use the new classification. Existing stored Telegram interactions with empty body remain in the database, remain renderable, and are not migrated, tombstoned, edited or re-delivered by this feature. No placeholder content is generated.
- A previously ignored image-only comment that is later edited to include non-blank text is fetched as an edited message and can become a new interaction. The existing Telegram cursor/update handling already supplies edited messages; the pure classifier then sees usable text.
- Documentation for the Telegram extension states the rule and its scope.

## Testing Decisions

Good tests assert public observable behavior: pure classification outputs, the real extension's normalized interactions from locally served Bot API updates, whether the pipeline creates records/pages/Webmentions, the counts and log entries, and thread resolution for nested replies. They use literal update fixtures from the existing Telegram tests and avoid asserting private helper names.

Approved seams:

1. **Telegram extension public seam** with the existing local fake Bot API and `telegramExtension(...).fetchItems` / `classify` / `normalize` behavior:
   - a photo-only message (no `text` and no `caption`) is still returned as an item by fetch/routing but classifies to `null`;
   - sticker-only/document-only/video-only messages and whitespace-only `text`/`caption` likewise classify to `null`;
   - a normal text comment and a photo comment with a non-blank caption classify as `in-reply-to`, and the normalized body is text/caption respectively; a caption under a photo is selected when `text` is absent;
   - a message with both fields prefers non-blank `text`, falls back to `caption` when `text` is blank;
   - an edited message that adds text becomes a traversable interaction on the next fetch;
   - a channel post with no text still classifies as `own-post`.
2. **Pipeline plus local fake Bot API seam** (existing Telegram extension integration tests using the real pipeline):
   - polling only a photo-only comment yields no interaction record, no source page, no target and no Webmention transport request; `dropped` counts it and `item classified as nothing` is logged for its silo item id;
   - a captioned photo comment yields one `in-reply-to` interaction whose source page body contains the caption and whose target link/verification properties remain correct;
   - after an ignored image-only comment, a text reply nested under it still resolves to the original channel post, produces an interaction and links the channel post as its reply-to subject; a thread-only reply through that thread is also preserved;
   - existing recorded empty-body interactions are not changed by a new poll/upgrade (no tombstones or deletion).
3. **Regression seam for other extensions and existing Telegram behavior**: existing Telegram tests for cursor, URL canonicalization, loss windows, delivery, admin rendering and Mastodon/other extension tests continue to pass unchanged; no new core-policy branch is introduced.

Prior art: existing Telegram tests already construct photo/text message fixtures, local Bot API update servers, pipeline walkthroughs and nested reply cases; they are the templates for the new classification and threading assertions. The source-page renderer and delivery tests cover the Webmention output shape.

## Out of Scope

- Downloading, archiving, resizing or rendering Telegram photos, stickers, documents, videos or other attachments in source pages.
- A general media model for Mastodon or other silos.
- Placeholder text for media-only comments, fabricated content, or changing the rendering of existing empty-body interactions.
- Backfilling, deleting, tombstoning or re-notifying historical Telegram interactions with empty bodies.
- Changing Telegram reply/thread resolution rules, update retention/loss windows, bot identity or error classification.
- Any new admin UI, API, CLI, configuration setting or database migration.

## Further Notes

The core's existing classification contract already gives the right outcome for an item with nothing to propagate: no record, no source page and a normal dropped count/log line. Keeping the decision in the Telegram extension lets the core stay silo-agnostic and leaves valid empty-body interactions such as likes and reposts untouched.

The extension continues to register ignored comments in its routing state. That separation between routing bookkeeping and propagatable classification is what keeps nested conversations connected after an image-only parent is ignored.
