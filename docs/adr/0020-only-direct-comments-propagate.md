# ADR-0020: Only direct comments become interactions

## Status

Accepted. Supersedes earlier feature specifications that promised an interaction
for every reply found anywhere below an own post.

Amended by ADR-0021: pre-release data is fresh, so historical nested-reply
interactions from before this rule are not preserved.

Amended by ADR-0023: direct-comment eligibility and own-post classification
remain separate gates ahead of the account blocklist, which is now the sole
author-level refusal.

## Context

The Mastodon extension asks the instance for every descendant of an own post,
and the Telegram extension follows a discussion-group message through stored
parent links or its thread identifier back to the channel post. Both then
classify every reachable message as `in-reply-to`. A reply aimed at another
commenter therefore gets the same treatment as a comment aimed at the site
owner's own post: a permanent source page and a Webmention to the owner's site.
The owner wants the source pages to represent the conversation addressed to the
post itself. Replies between other participants add noise to that conversation.

The change cannot be made by looking only at the existing interaction type or
at links in the body. Whether a comment is direct is a fact about its immediate
parent on the silo, and each silo exposes that fact differently. The core does
not know those native reply shapes.

Some nested replies have already become interactions, and their source pages
have permanent URLs that receivers may have verified. Removing those pages
would be a data migration and a new outgoing notification, separate from
deciding which comments should propagate from now on.

## Decision

Only a **direct comment** becomes an interaction. A direct comment's immediate
parent on the silo is one of the user's own posts. A **nested reply** has
another comment as its immediate parent and never becomes an interaction, a
source page, a target or a Webmention.

### Directness comes from the silo's immediate parent

For Mastodon, the native immediate parent is the status named by
`in_reply_to_id`. It is direct exactly when that identifier is the tracked own
post's identifier. Finding the user's own post further up the ancestor chain
establishes only membership in that discussion and does not make the comment
direct.

For Telegram, the immediate parent is the native reply target of the
discussion-group message. It is direct when that target is the tracked channel
post itself, Telegram's automatic-forward copy of that post, or an external
reply whose channel origin is that post. A reply to another discussion-group
message is a nested reply even when stored links and thread identifiers lead
back to the channel post. A thread identifier alone establishes membership in
the discussion; it cannot establish directness. A comment with no immediate
parent evidence is not direct.

Directness is computed and classified inside each silo extension. The core
continues to consume the existing classification vocabulary and does not learn
Mastodon or Telegram parent shapes. An item classified as nothing follows the
existing path: no stored record, page, target or delivery, a dropped count and
the ordinary classification log entry.

### Other interaction types are unchanged

The rule applies to comment interactions. Mastodon favourites remain
`like-of`, boosts remain `repost-of`, and a direct reply that also quotes
another post remains one `in-reply-to` interaction. Bookmark, mention and RSVP
interactions keep their existing support; the built-in Mastodon and Telegram
extensions do not gain new producers for them. Own posts remain stored as
discovery subjects and never become pages.

### The rule is prospective

Existing nested-reply interactions, source pages, targets, avatar work and
delivery attempts remain in place. This decision does not migrate, edit, delete
or tombstone them and does not send a notification because of the rule change.
They keep their ordinary lifecycle: a page still serves verification, pending
work may finish, and a later silo deletion or edit has its usual consequences.
Only observations made after the change use the new rule.

## Consequences

The owner's site receives Webmentions for comments addressed to their own posts.
Nested replies are still fetched where the extensions already fetch them, and
the dropped count and classification log make the deliberate discard visible.
Without that evidence, an operator would see replies in the silo and could not
tell whether `luigi` had missed them.

Telegram's routing bookkeeping must continue to follow nested replies. A reply
to a reply still needs to resolve to the channel post so that it is recognised
as a nested reply and recorded in the dropped count. Removing that bookkeeping
would make discarded comments indistinguishable from unrelated group chatter.

The cost is that a Telegram message carrying only a thread identifier is now
discarded even when it may have been a first-level comment: Telegram's
identifier is shared by the whole discussion and cannot prove its immediate
parent. This trades possible missing first-level comments for never promoting
replies between other participants.

Already-published nested-reply pages continue to exist. The owner accepts that
historical exception because permanent source URLs and previously sent
Webmentions are more important than literal consistency for records created
before this decision.

## Alternatives considered

**Keep every descendant as an interaction.** This preserves maximum recall but
keeps minting pages for replies between other participants, which is the
behaviour this decision removes.

**Enforce a maximum depth in the core.** The core sees an item's attached
subject and links, which already point at the own post for a nested reply. It
cannot distinguish a direct reply from a nested one without learning each
silo's native parent evidence.

**Treat a mapped Telegram thread identifier as directness.** Messages at every
depth share that identifier in the observed fixtures, so the heuristic would
promote nested replies.

**Hide or delete historical nested-reply pages.** Tombstoning a page returns
410 and triggers the existing deletion notification to every target it ever
had. That adds an external consequence and a migration to a rule that otherwise
needs neither.

**Apply the rule only to Mastodon.** Telegram has the same product problem and
already resolves the same channel post for nested replies. Leaving it unchanged
would make the domain term depend on the silo.
