# Spec: only direct comments generate Webmentions

Status: done

> Historical record. ADR-0023 removed the connected-account own-action refusal and ADR-0024 removed Telegram's non-empty-text condition. ADR-0020's direct-comment rule remains in force.

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0003](../../docs/adr/0003-listen-only-and-hosted-source-pages.md), [ADR-0008](../../docs/adr/0008-extension-contract.md), [ADR-0013](../../docs/adr/0013-examined-item-explanations.md), [ADR-0019](../../docs/adr/0019-author-profiles-and-avatar-storage.md), and [ADR-0020](../../docs/adr/0020-only-direct-comments-propagate.md).

## Problem Statement

A site owner syndicates a post to Mastodon or a channel post to Telegram and
wants comments addressed to that post to reach the owner's site. Today both
extensions also promote replies between other commenters. Mastodon expands
every descendant of a tracked own post, and Telegram follows a discussion
message through stored parent links or a thread identifier back to the channel
post. Every reachable reply is classified as `in-reply-to`, so it receives a
permanent source page, target computation and outgoing Webmentions.

Those nested replies are aimed at another commenter. Publishing them as
Webmentions to the owner's own-site post adds noise for the owner and for
receivers, and spends durable records and delivery work on comments outside the
intended conversation. The wanted set is only the comments whose immediate
parent is the owner's own post.

Restricting propagation has two compatibility constraints. Existing
nested-reply interactions may already have permanent source pages and delivered
Webmentions, so the rule applies to new observations and leaves that history
alone. The other interaction types, including Mastodon likes and boosts, keep
their current behaviour.

## Solution

Mastodon creates an `in-reply-to` interaction only when the reply's immediate
parent is a tracked own post. Telegram creates one only when a discussion-group
message's immediate native reply target is the tracked channel post or
Telegram's automatic-forward representation of it. Every other comment that
resolves to a tracked discussion is classified as nothing through the existing
`null` outcome: it gets no interaction record, source page, target or
Webmention and counts in `dropped`.

Telegram's thread identifier and stored ancestor links remain useful for
finding the channel post a message belongs to. They never prove directness.
Comments excluded this way still pass through routing bookkeeping so later
messages continue to resolve to the same discussion and are themselves
classified correctly.

Only the comment rule changes. Favourites, boosts, direct replies that quote
another post, non-public and own-action refusals, rendering, profiles, avatars,
delivery and historical data keep their existing behaviour. The decision and
its trade-offs are recorded in ADR-0020.

## User Stories

### Direct comments keep reaching the owner's site

1. As a site owner, I want a Mastodon status whose immediate parent is my own post to become an `in-reply-to` interaction, so that a person speaking to my post reaches my site.
2. As a site owner, I want a Telegram comment whose immediate reply target is my channel post to become an `in-reply-to` interaction, so that a person speaking to my channel post reaches my site.
3. As a site owner, I want a Telegram reply to the automatic-forward copy of my channel post to count as a direct comment, so that Telegram's representation of the post in the discussion group does not hide a real reply.
4. As a site owner, I want a Telegram external reply whose channel origin is my tracked channel post to count as a direct comment, so that valid native external-reply payloads propagate.
5. As a site owner, I want a direct Mastodon reply that also quotes another status to remain one `in-reply-to` interaction with the quoted status's links, so that quoting while replying does not change its type or target behaviour.
6. As a site owner, I want a direct comment's existing body, publication time, author identity, links, visibility and profile to normalize as before, so that its source page keeps the same presentation and verification properties.
7. As a site owner, I want a direct comment to keep its existing profile and avatar behaviour, so that restricting nested replies does not regress presentation of the comments that remain.
8. As a site owner, I want a direct comment written by my own silo account to still be refused by the own-action policy, so that I do not mention myself through my own reply.
9. As a site owner, I want a non-public Mastodon reply to remain refused even when it is direct, so that the new parent rule does not weaken the visibility rule.
10. As a site owner, I want a Telegram direct comment to keep its existing public reading and channel-scoped behaviour, so that only the parent rule changes.
11. As a site owner, I want a direct comment containing a link to my own site or a mapped channel-post URL to reach the same targets as before, so that target computation and syndication mappings continue to work.

### Nested replies produce nothing

12. As a site owner, I want a Mastodon reply whose immediate parent is another reply to be classified as nothing, so that it never creates an interaction record or source page.
13. As a site owner, I want replies at any greater Mastodon depth to be classified as nothing, so that having my own post somewhere in the ancestor chain cannot promote the whole conversation below it.
14. As a site owner, I want a Telegram message whose immediate reply target is another discussion-group message to be classified as nothing, so that replies between commenters stay out of my own-site Webmentions.
15. As a site owner, I want the same exclusion when a Telegram nested reply's stored links or thread identifier lead back to my channel post, so that a resolvable subject does not turn a nested reply into a direct one.
16. As a site owner, I want a Telegram message carrying only a thread identifier to be classified as nothing, so that a shared discussion identifier cannot promote an unverified comment.
17. As a site owner, I want a Telegram reply to an unknown or non-channel immediate parent to be classified as nothing, so that missing parent evidence is never treated as directness.
18. As a site owner, I want a nested reply that contains a link to my own site to produce no interaction, so that body links cannot override the parent rule.
19. As a site owner, I want a nested reply written by my own silo account to be classified as nothing by the extension, so that it is discarded before the separate own-action policy applies.
20. As a site owner, I want a Telegram nested reply written by the bot to be classified as nothing by the extension, so that bot replies are not recorded as refused interactions.
21. As a site owner, I want every excluded comment to produce no interaction record, source page, target row, avatar job or outgoing Webmention, so that it leaves no durable processing behind.
22. As a site owner, I want an excluded comment not to consume an opaque source-page identifier, so that non-propagatable comments do not shape public page URLs.
23. As an operator, I want each excluded, resolved comment counted in the poll's `dropped` total, so that the poll summary shows that the extension deliberately discarded it.
24. As an operator, I want each excluded comment recorded by the existing `item classified as nothing` log event with its silo item identifier and account context, so that I can tell a deliberate discard from a missed update.
25. As an operator, I want an excluded comment not to appear as an `Examined` refusal or increment `suppressed`, so that policy refusals remain distinguishable from items that are not propagatable.
26. As an operator, I want an excluded comment to trigger no target computation, delivery attempt or retry, so that no outbound request is made for it.
27. As an operator, I want an excluded comment to trigger no optional avatar lookup, download, upload or durable avatar job, so that a discarded reply costs no extra silo or storage work.

### Each silo uses its native immediate parent

28. As a site owner, I want Mastodon directness decided by equality between the reply's reported immediate parent and the tracked own post's identifier, so that the decision comes from the silo's native relationship.
29. As a site owner, I want Mastodon replies to a reply written by me to remain nested, so that the rule concerns my own top-level posts rather than every status I authored.
30. As a site owner, I want Mastodon single-item fetches to apply the same directness rule as polls, so that re-fetching a page cannot revive the old nested-reply meaning.
31. As a site owner, I want Mastodon single-item fetches to keep reporting deletion and unavailability as before, so that legacy pages retain their existing lifecycle rather than being tombstoned or revived by this change.
32. As a site owner, I want Telegram directness to require native evidence that the immediate target is my channel post or its automatic-forward copy, so that ordinary forwarded or quoted content cannot masquerade as a reply to my post.
33. As a site owner, I want Telegram to keep recording resolved nested and thread-only messages in its link and thread bookkeeping even while classifying them as nothing, so that replies below them still resolve to the right channel post and are discarded for the right reason.
34. As a site owner, I want Telegram's update offset, cursor shape, event deduplication, bounded routing snapshots and loss-window accounting to remain unchanged, so that the rule needs no migration or reconnection.
35. As a site owner, I want an edited comment to be judged from the immediate-parent evidence in the new observation, so that classification stays pure and deterministic without a hidden historical exception.

### Other behaviour and history stay intact

36. As a site owner, I want Mastodon favourites and boosts to keep producing `like-of` and `repost-of` interactions, pages and Webmentions, so that only comment nesting changes.
37. As a site owner, I want the existing support for bookmark, mention and RSVP interaction types to remain available to extensions, so that this comment rule does not alter the shared interaction vocabulary.
38. As a site owner, I want the built-in Mastodon and Telegram extensions to gain no new producers of bookmark, mention or RSVP interactions, so that their current feature set stays predictable.
39. As a site owner, I want tracked Mastodon own posts and Telegram channel posts to remain `own-post` items used for discovery, so that a comment rule never mistakes the post itself for an interaction.
40. As a site owner, I want non-comment refusal and suppression policies to keep their current order and outcomes, so that privacy, own-action and blocklist behaviour is unchanged.
41. As a site owner, I want every existing nested-reply interaction, source page, target and delivery state to remain in place after upgrading, so that the fix does not silently edit or remove history.
42. As a site owner, I want an existing nested-reply page to keep its URL and stored content, so that a receiver can still verify a Webmention that was already sent.
43. As a site owner, I want the change not to tombstone, delete, rewrite or re-notify existing nested-reply pages, so that adopting the new rule creates no extra outgoing Webmentions.
44. As a site owner, I want already pending work and ordinary lifecycle events for historical records to continue as before, so that the feature adds no special migration state to the delivery system.
45. As an operator, I want no new configuration key, database column, admin view, API route or CLI command, so that existing installations adopt the corrected rule automatically.

### Intent is documented

46. As an operator, I want the Telegram and Mastodon documentation to say that only comments whose immediate parent is the user's own post propagate, so that I know which activity should reach my site.
47. As an operator, I want the Telegram documentation to explain that thread membership alone produces no interaction and that thread-only messages are discarded, so that missing Webmentions for those messages are expected.
48. As a future maintainer, I want an accepted ADR recording why historical nested-reply pages stay in place and why Telegram thread identifiers cannot establish directness, so that the choice is not mistaken for an incomplete migration.

## Implementation Decisions

### Keep the rule in the extensions and reuse the core's null outcome

- The core stays silo-agnostic. Directness is decided by each extension from
  the native parent information it already fetches and attaches before pure
  classification.
- A nested reply or unverifiable comment returns the existing classification
  value for nothing to propagate. It does not become an `Examined` refusal and
  does not require a new interaction type or a normalized field.
- The existing pipeline path for that value already provides the required
  observable result: increment `dropped`, emit `item classified as nothing`, and
  create no interaction, source page, target, job or delivery. The core,
  repository schema, delivery state machine and admin surfaces need no change.
- Target computation, delivery, syndication mappings and source-page rendering
  continue to consume only recorded interactions. No downstream component adds
  its own reply-depth check.

### Mastodon: equality with the tracked own post

- A tracked Mastodon own post remains the root status obtained from the
  account's own-post listing, with no reply parent and no boost wrapper. It
  stays classified as `own-post`.
- A fetched status may continue to carry the own post as its subject even when
  it was found deeper in that post's context. The subject identifies the
  discussion root; it does not imply directness.
- A status reply classifies as `in-reply-to` only when its reported
  `in_reply_to_id` equals the attached own post's identifier. Any other
  immediate parent means the status is a nested reply and classifies as
  nothing. A missing subject cannot make a reply direct.
- Continue returning Mastodon context descendants as fetched items so that
  nested replies reach classification and contribute to `dropped` and the
  classification log. Filtering them out during thread expansion would lose
  that evidence.
- Keep the existing ancestor walk in single-item fetch for availability and
  subject attachment. The pure classification rule checks only the first
  parent relationship, so a legacy nested-reply page keeps its existing
  re-fetch lifecycle while its new observation produces no updated
  interaction. A reply that is only temporarily unreachable remains
  unavailable under the existing rules.
- Apply the same rule in poll and single-item paths. A direct reply that also
  quotes another status retains its quote links and remains one `in-reply-to`
  interaction; standalone quotes, favourites and boosts do not gain the comment
  rule.
- When avatars are enabled, optional avatar resolution applies only to items
  that can still propagate under the new rule. A nested reply receives no avatar
  lookup or download and carries no avatar candidate. Existing reactions and
  direct comments keep their current profile and avatar enrichment.

### Telegram: native immediate reply evidence, never thread membership

- A Telegram channel post remains an `own-post` item. A fetched comment item
  carries an extension-owned directness marker derived during update routing,
  before the link and thread maps collapse several parent shapes to one subject.
  The marker is derived from the comment's immediate native reply information;
  classification is a pure read of that marker.
- The following native immediate parents establish a direct comment:
  - the tracked channel post itself;
  - Telegram's automatic-forward copy of that tracked channel post in the
    linked discussion group; or
  - an external reply whose channel origin resolves to that tracked post.
- A native immediate reply target that is another discussion-group message
  establishes a nested reply. This stays true when the parent is the bot's
  message, the user's own message, an ignored message, a message whose stored
  link leads to the channel post, or a parent that is no longer in the bounded
  routing state. Stored ancestor links describe where the discussion started;
  they do not change what the new message replied to.
- A supplied immediate parent that is neither the tracked channel post nor its
  automatic-forward representation makes the comment ineligible for direct
  classification. When more than one native parent field is supplied, any
  supplied target identifying another comment keeps the message nested; a
  direct reading requires the native evidence to identify the tracked post.
- A message with no reliable immediate-parent evidence is not direct. In
  particular, `message_thread_id` may still locate the channel post for routing
  and dropped accounting, and it never sets the directness marker. The current
  thread-only fallback remains a subject-resolution aid only.
- Keep resolving the channel-post subject as today, including existing thread
  and stored-link fallbacks, so a nested or thread-only item can be emitted to
  classification and reach the ordinary dropped path when its discussion is
  known. Unrelated discussion chatter that resolves to no tracked post remains
  outside the extension's items.
- Keep recording every resolved comment, including an excluded one, in the
  link map and registering its thread against the channel-post subject. Its
  descendants still need to resolve to that discussion to be discarded rather
  than silently missed. The persisted cursor format, offset advancement,
  deduplication, bounded maps and loss-window detection remain unchanged; the
  directness marker is recomputed for each observed message and needs no
  migration of old cursors.
- Profile text remains pure mapping and needs no network work. When avatars
  are enabled, photo or chat lookups and upload candidates are requested only
  for direct comments. A nested or thread-only item receives no avatar job and
  causes no such Bot API lookup.
- The existing own-action, visibility and public-channel policies remain in
  place. A direct comment from the bot or from the user still reaches the core
  and is refused there; a nested or thread-only comment from either author is
  classified as nothing earlier by the extension.

### Compatibility, profiles and documentation

- Existing data is untouched by this feature. There is no backfill, cleanup
  migration, tombstone, cancellation of pending avatar or delivery work, or
  notification generated solely because the rule changed. An old nested-reply
  page continues to be served from its permanent URL and keeps its stored
  author profile and avatar. Ordinary later silo edits and deletions keep
  their existing lifecycle meaning.
- The rule applies prospectively to new observations. A previously recorded
  reply observed again as nested produces no new interaction update; the
  existing record and page stay as they are. A new direct reply to the same
  own post proceeds normally.
- Contact, URL canonicalization, error mapping, polling bounds, cursors, loss
  windows, delivery, rendering, profile snapshots and avatar jobs otherwise
  keep their behaviour. No schema, projection, API, CLI, configuration or
  admin change is part of the feature.
- Documentation for both extensions describes the direct-comment rule.
  Historical specs and closed tickets remain historical records; ADR-0020 and
  this spec record why their old promise for nested replies no longer applies.

## Testing Decisions

Good tests assert public, observable behaviour: which interaction types an
extension classifies, whether the real pipeline records and delivers them,
poll counts and classification logs, repository rows and outbound requests.
Tests should use native Mastodon and Telegram payload shapes as the source of
directness and must not assert private helper names or mirror resolver
internals. The existing fake silo servers, extensions, real pipeline,
in-memory persistence and scripted delivery transport are sufficient.

Use only the existing seams:

1. **Extension public seam with the local fake silo API.** Fetch real
   Mastodon-shaped statuses or Telegram updates through the extension's
   existing fetch entry point, then inspect classification and, for admitted
   comments, normalization. Cover:
   - Mastodon: direct reply, reply one and several levels below a direct
     reply, own post, favourite and boost, quoted direct reply, a reply to a
     self-authored non-root reply, and a single-item fetch of both a direct and
     a nested reply.
   - Telegram: mention of the channel post itself, `own-post` classification;
     a reply to its automatic-forward copy; a reply to another comment; a
     deeper reply; a reply whose parent is known only through stored routing;
     a thread-only message; an external reply to the channel origin; an
     external reply to a discussion message; and an unknown-parent message
     that still carries a mapped thread identifier.
   - Telegram routing: a grandchild of an excluded nested reply still resolves
     to the channel post and is also discarded, proving routing continued
     through the excluded message. A cursor round-trip contains no required
     new format and later polls retain the same discard result.
2. **Real extension plus pipeline plus local fake silo API seam.** Assert:
   - A mixed Mastodon poll records and delivers only direct replies among
     comments, while favourites and boosts remain. The nested reply is counted
     in `dropped`, has the ordinary classification log entry, has no
     interaction, source page, target or delivery, and has no `Examined`
     refusal.
   - A mixed Telegram poll records and delivers direct comments only. Nested,
     deeper and thread-only comments do not exist in storage, do not advance
     anything on the delivery transport, increment `dropped`, and each has a
     classification log. A direct bot-authored comment still reaches the
     core's own-action suppression, while a bot-authored nested reply is
     classified as nothing.
   - Existing repository records for a nested reply remain live at the same
     URL after the new poll and no delivery is generated solely by the change.
     If practical, seed such an old record directly through the repository as
     legacy state rather than keeping a second old classification rule in
     production code.
   - A direct reply that links to the own site or a mapped channel post still
     produces the same target and successful delivery output as before.
3. **Avatar-enabled extension seam and pipeline regression seam.** With the
   existing avatar storage/routed-fetch test facilities:
   - a direct comment still receives its existing text profile and avatar
     candidate or descriptor;
   - a nested or unverified Telegram comment causes no user-photo or chat-photo
     lookup and creates no avatar job;
   - a nested Mastodon reply causes no avatar candidate retrieval and creates
     no avatar job;
   - existing profile-only fallbacks, avatars, sanitization, retries and
     no-redelivery guarantees remain green for direct comments and reactions.

Testing work must also correct tests that encoded the superseded rule rather
than preserving it as an expectation:

- The pure Mastodon test that currently expects a nested reply to classify as
  `in-reply-to` changes to expect nothing while the direct reply remains a
  reply.
- Mixed integrated polls that currently expect nested and thread-only comments
  to be recorded and delivered must expect only direct comments and assert the
  discarded ones instead. The fixture bot reply used to prove own-action
  suppression must become a direct bot comment so that it still reaches the
  core policy.
- Cursor, restart, outage and later-poll tests that currently use a nested
  reply merely to prove a new interaction is created must switch to a newly
  arrived direct reply so each test keeps its original purpose. Add separate
  assertions for nested discards where they add coverage.
- Profile and avatar tests that currently use nested comments to exercise
  rendering or enrichment must use direct comments. Remove expectations that
  nested comments receive pages or profiles and add explicit absence checks.

Prior art is the existing extension test suites' local fake API fixtures,
classification tables, pipeline walkthroughs, cursor round-trips, avatar job
assertions, and the logging and source-page renderer tests.

## Out of Scope

- Removing, hiding, editing, tombstoning, deleting or re-notifying historical
  nested-reply interactions or pages.
- A data migration, backfill, historical audit view or per-record flag marking
  comments created under the old rule.
- Changing Mastodon conversation fetching, single-item availability rules,
  reactions, quote links or visibility policy.
- Changing Telegram routing beyond carrying the directness evidence, or
  changing cursor serialization, retention, deduplication and loss windows.
- Treating a Telegram thread identifier, legacy stored link or arbitrary
  content match as proof of immediate parentage.
- Changing likes, boosts, bookmarks, mentions, RSVPs, standalone quotes or
  adding new interaction types.
- Adding a core-wide generic reply-depth or parent-type policy that names
  Mastodon or Telegram shapes.
- New configuration, schema columns, APIs, admin views, CLI commands or
  log-event names.
- Optional avatar work or presentational changes for comments that no longer
  propagate.

## Further Notes

ADR-0020 is the durable record of the accepted rule. It explains the two
choices that are easy to mistake for omissions: historical nested-reply pages
stay in place because their URLs are permanent and may already have been
verified, and Telegram messages carrying only a thread identifier are dropped
because that identifier cannot establish immediate parentage. The glossary
already defines **direct comment** and **nested reply**; the spec uses those
terms with their glossary meanings.

The issue tracker previously contains feature specifications and closed tickets
that explicitly promised propagation for nested replies. They describe the
former behaviour and need no retroactive edit. The new ADR and this spec define
the current rule; current operator documentation and code comments should agree
with them.
