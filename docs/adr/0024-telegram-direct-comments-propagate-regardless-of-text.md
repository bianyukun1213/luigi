# ADR-0024: Telegram direct comments propagate regardless of text content

## Status

Accepted. Amends ADR-0023: Telegram direct comments need only the verified
immediate-parent directness of ADR-0020, so the non-empty text-or-caption
condition and the classification of contentless media comments as nothing are
removed. Supersedes the Telegram non-text rule recorded in the
telegram-non-text-comments feature spec, which remains a historical record.
ADR-0020's direct-comment decision and ADR-0023's account blocklist decision
continue to apply.

## Context

ADR-0020 makes directness the condition for a comment to become an
**interaction**: a comment's immediate parent on its silo must be one of the
user's own posts. The Telegram extension briefly added a second condition on
content. A direct comment became `in-reply-to` only when its `text` or `caption`
contained non-whitespace content; an image-only, sticker-only, document-only,
video-only or blank-text comment was classified as nothing and received no
interaction or source page. The same change made comment bodies take the first
non-blank of `text` and `caption`.

Mastodon has no such content condition. A direct reply becomes `in-reply-to`
whatever its status text contains, and a reply whose only payload is an image
yields a source page with an empty `e-content` and whatever targets its links
and syndication mappings produce. The user wants the Telegram extension's
empty-text judgement cancelled so that both silos use content-agnostic
directness as the eligibility rule for comments.

## Decision

Telegram comment classification depends only on directness. A comment is
`in-reply-to` exactly when the existing directness evidence identifies the
tracked channel post, its automatic-forward copy, or an external reply whose
channel origin is that post, as its immediate parent. The presence, absence,
emptiness or blankness of `text` and `caption` does not affect classification.
Image-only, sticker-only, document-only, video-only and blank-text direct
comments therefore become interactions. Channel posts remain `own-post`;
nested replies, thread-only messages and comments without reliable
immediate-parent evidence remain classified as nothing.

A Telegram comment's body returns to the extension's single content rule shared
with channel posts and automatic-forward matching: `text` when the field is
present, otherwise `caption` when present, otherwise an empty string. The
comment-only first-non-blank selector is removed. The selected string is
preserved as authored, and an empty body is valid; no placeholder text is
fabricated. Attachments remain outside the interaction: the extension neither
downloads nor archives nor displays them, and makes no new Bot API request for
them.

A contentless direct comment follows the ordinary path after classification: an
interaction record, an author record when the extension supplies an author
native id, a permanent source page, and targets and delivery wherever its links
or active syndication mappings point at an own-site URL. Its source page
renders an empty `e-content`. Poll summaries count it as created where it was
previously dropped, and the ordinary interaction log entries replace the
`item classified as nothing` entry. An edited comment follows the ordinary edit
path: later text is an ordinary update with redelivery, and text becoming blank
leaves the interaction in place with an empty body.

The change is prospective. Existing interactions, source pages, targets,
delivery state and ETags remain untouched, and no tombstone, deletion,
redelivery or backfill is introduced. Comments dropped under the removed rule
stay unrecorded; Telegram updates already consumed are not replayed. Threading
and cursor bookkeeping are unchanged: every discussion message is still
registered for parent resolution, so nested and thread-only replies under a
contentless direct comment continue to resolve and remain classified as nothing
under ADR-0020.

All other gates keep their order and meaning. A channel post remains a stored
subject and never receives a source page. Visibility and blocklist admission
are unchanged; the account blocklist remains the sole author-level refusal and
continues to match a contentless comment's author identity like any other.
Mastodon, the core and the six interaction types are unchanged.

Operator-facing documentation (README and deployment guide) describes the
content-agnostic Telegram rule; ADR-0023's direct-comment paragraph records the
superseded state as its Status notes.

## Consequences

A direct comment that carries no words now produces a source page whose
`e-content` is empty. That is the deliberate trade-off: the same eligibility
rule applies in both silos, and the page still records the interaction's
author, publication time, silo URL, links and targets.

The Telegram extension regains one content rule for channel posts, automatic
forwards and comments. A contentless direct comment with no own-site link and
no syndication mapping still mints its permanent source page but has no target
to deliver to, as any other targetless interaction does.

Contentless comments now consume the ordinary admission path, including author
records and avatar work when configured, and count towards the poll's created
total. Operators who want to suppress a given author's contentless comments use
the account blocklist, which is prospective.

## Alternatives considered

**Keep the Telegram non-empty text rule.** Rejected: it made Telegram drop
direct comments that Mastodon publishes for the same contentless shape, and
required a silo-specific content predicate in classification.

**Add the non-empty text rule to Mastodon as well.** Rejected: the user prefers
matching Mastodon's content-agnostic directness in Telegram. Adding the gate to
Mastodon would also diverge from the content the Mastodon API supplies for
media-only replies and would introduce a new rule in a second extension.

**Drop only the classification gate and keep the first-non-blank comment body
selector.** Rejected: that selector still treats blank text as absent and lets
a caption override a present-but-blank text field, so the Telegram extension
would keep a comment-specific content judgement. The single authored-field rule
is restored instead.

**Archive or display the media attachment as the body.** Rejected: Telegram
attachments stay outside the interaction model; no media download, storage or
rendering is introduced.
