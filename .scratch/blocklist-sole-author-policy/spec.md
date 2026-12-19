# Spec: account blocklist is the sole author-level refusal

Status: ready-for-agent

Design input: [GLOSSARY.md](../../GLOSSARY.md), [ADR-0008](../../docs/adr/0008-extension-contract.md), [ADR-0013](../../docs/adr/0013-examined-item-explanations.md), [ADR-0019](../../docs/adr/0019-author-profiles-and-avatar-storage.md), [ADR-0020](../../docs/adr/0020-only-direct-comments-propagate.md), [ADR-0021](../../docs/adr/0021-author-records-and-refresh.md), [ADR-0022](../../docs/adr/0022-tabbed-admin-operations.md), [the account blocklist spec](../channel-account-blocklist/spec.md), and [the direct comments spec](../direct-comments-only/spec.md).

## Problem Statement

`luigi` already lets the site owner decide which authors may become interactions through the per-channel **account blocklist**. A second, implicit rule still runs ahead of that gate: a public interaction whose **author identity** equals the connected **silo account**'s identity is unconditionally refused as `the user's own action`. That rule has no setting, cannot be managed through the blocklist, and makes the connected account the one author whose admission the site owner cannot control through the normal list.

The two silos also behave differently under the implicit rule. On Mastodon the connected identity is the owner's Mastodon account, so the owner's own replies, favourites and boosts under their own posts never become interactions or source pages. On Telegram the connected identity is the bot, so the owner's personal comments under their own channel post already propagate while a direct comment written by the bot itself is refused.

Both extensions assume the connected author can never propagate: Mastodon skips avatar resolution for that author during polling and source-page refresh, and Telegram skips it for the bot's own comments. The site owner wants one author-admission rule they manage themselves. An owner who does not want their own account's interactions recorded will add their own author identity to the account blocklist like any other author.

## Solution

Remove the implicit own-action refusal. The account blocklist becomes the only author-level rule that decides whether an otherwise eligible interaction may be recorded.

Classification and visibility keep their current roles. Own posts remain the subject interactions are found on and never become source pages. A non-public Mastodon interaction is still refused as `not public on the silo`. Telegram direct comments still need a verified immediate parent on the channel post and non-whitespace text or caption. Once an observation passes those rules, a new interaction is admitted exactly when its author identity is not in the account blocklist for that channel scope — for every author, including the connected silo account and the bot.

Without a matching blocklist entry, a public Mastodon self-reply, self-favourite or self-boost becomes a normal interaction: it gets a durable record, an author record, a permanent source page, targets and delivery like any other author's interaction. The same holds for a direct comment written by the Telegram bot itself. With a matching entry, that interaction is refused by the existing blocklist gate with the existing blocklist reason and channel scope, and no interaction, source page, target, author record, avatar job or delivery is created. The refusal is visible in the examined window and the lifecycle log like any other blocklisted observation.

Blocklist management, storage, channel scopes, precedence and prospective semantics stay unchanged. No automatic entry is added on upgrade: the blocklist contains only what the site owner put there. The owner adds their own author identity to each relevant scope when they want their own new interactions suppressed. Admin copy, extension-facing documentation and operator documentation are updated to describe the blocklist as the single author-level rule.

## User Stories

### One author-admission rule

1. As a site owner, I want the account blocklist to be the only author-level refusal, so that one list I manage decides which authors' interactions are recorded.
2. As a site owner, I want my own connected account's public interactions considered on the same terms as every other author, so that the system makes no author-level decision I cannot see or change.
3. As a site owner, I want a public interaction authored by my connected account to become an interaction and get a source page when my author identity is absent from the relevant blocklist, so that I can choose to publish my own activity as Webmentions.
4. As a site owner, I want adding my own author identity to a channel scope's blocklist to refuse my new interactions there exactly as it refuses another listed author, so that suppressing myself needs no special mechanism.
5. As a site owner, I want removing my own entry to affect subsequent new observations as it does for any author, so that the blocklist stays predictable.
6. As a site owner, I want my blocklist contents to change only through my own add and remove actions, so that the stored list and the configured policy stay identical after upgrade.
7. As a site owner, I want all previously stored blocklist entries to keep working unchanged, so that this change does not alter the authors I already blocked.
8. As a site owner, I want a blocklisted self-interaction to carry the ordinary blocklist refusal reason and channel scope, so that the examined window and logs show one consistent reason vocabulary.
9. As a site owner, I no longer want an implicit `the user's own action` refusal reason, so that the examined window and logs do not imply a rule that does not exist.

### Mastodon eligibility

10. As a site owner, I want a public direct reply written by my connected Mastodon account under one of my own posts to become an `in-reply-to` interaction and get a source page when I am not blocklisted, so that my own reply is treated like another direct commenter's.
11. As a site owner, I want my own public favourite of my own post to become a `like-of` interaction and get a source page when I am not blocklisted, so that self-favourites follow the same rule as other favourites.
12. As a site owner, I want my own public boost of my own post to become a `repost-of` interaction and get a source page when I am not blocklisted, so that self-boosts follow the same rule as other boosts.
13. As a site owner, I want own-authored items enumerated by the existing Mastodon poll and refreshed by the existing single-item fetch, so that no new fetch or enumeration mechanism is needed for them.
14. As a site owner, I want a quiet repeat poll to leave already-recorded self-interactions alone, so that they do not create duplicates or trigger extra deliveries.
15. As a site owner, I want a blocklisted self-reply, self-favourite or self-boost to create no interaction, source page, target, author record, avatar job or delivery, so that blocking my own identity is as effective as blocking anyone else.
16. As a site owner, I want my own top-level Mastodon posts to remain `own-post` and never receive a source page, whether or not my author identity is blocklisted, so that the distinction between a subject post and an interaction is preserved.
17. As a site owner, I want a non-public self-reply, self-favourite or self-boost to keep being refused as `not public on the silo`, so that visibility remains a separate gate ahead of the blocklist.
18. As a site owner, I want the direct-comment rule to apply unchanged to my own replies, so that a reply I write to another comment stays classified as nothing and never gets a page.
19. As a site owner, I want my stable Mastodon author identity to remain `mastodon:<instance host>:<account.id>`, so that a later username or display-name change does not alter my interactions or stop my own blocklist entry from matching.
20. As a site owner, I want a Mastodon blocklist entry for my own author identity created under the account-scoped channel scope, so that the existing scope format covers Mastodon without a channel structure.

### Telegram eligibility

21. As a site owner, I want a direct comment with non-empty text or caption written by the connected Telegram bot under a tracked channel post to become an `in-reply-to` interaction and get a source page when the bot is not blocklisted, so that the bot's comments follow the same rule as any other commenter.
22. As a site owner, I want a direct comment written by my own personal Telegram account under my channel post to keep becoming an interaction and getting a source page when that user identity is not blocklisted, so that existing behaviour is unchanged.
23. As a site owner, I want adding the bot's author identity to a channel scope's blocklist to suppress new bot-authored direct comments in that channel, so that I can prevent the bot's own comments from being recorded.
24. As a site owner, I want adding my personal user identity to a channel scope's blocklist to suppress my personal comments in that channel, so that I can hide my own human-authored comments when I choose.
25. As a site owner, I want bot-authored direct comments in another channel scope to remain unaffected by an entry in one channel, so that the per-channel semantics of the blocklist stay intact.
26. As a site owner, I want nested bot-authored replies, thread-only replies, replies without reliable immediate-parent evidence, and contentless media comments to stay classified as nothing before the blocklist is consulted, so that the direct-comment rules keep their precedence.
27. As a site owner, I want channel posts to remain `own-post` and never receive a source page, whether or not the bot's identity is blocklisted, so that only comments are candidate interactions.
28. As a site owner, I want the bot's numeric user id and a human user's numeric id to remain their respective Telegram author identities, so that blocking one identity never blocks the other.

### Authors, avatars and presentation

29. As a site owner, I want an admitted self-interaction to create or attach to an author record with the extension-supplied author native id exactly as any other interaction does, so that my own authored interactions appear in the ordinary author model.
30. As a site owner, I want my own Mastodon account to receive avatar resolution during polling and single-item refresh on the same terms as other authors, so that a source page for my own interaction does not lose its avatar through an identity shortcut.
31. As a site owner, I want a bot-authored Telegram comment to receive avatar resolution on the same terms as any other commenter when avatar storage is configured, so that its source page can show the bot's avatar.
32. As a site owner, I want avatar lookups still to be skipped entirely when avatar storage is not configured, so that enabling no avatar feature performs no new profile-photo requests.
33. As a site owner, I want a transient avatar lookup or download failure for an own-authored interaction to keep the interaction recorded and delivered and retry through the existing durable avatar work, so that presentation failures never block propagation.
34. As a site owner, I want an admitted self-interaction's author to be eligible for author refresh like any other author with a live source page, so that no author capability excludes the connected identity.
35. As a site owner, I want blocklisted authors to make no author record or avatar job, while the fetch-phase avatar lookup still follows the extension's existing rules for every potentially propagatable item, so that extensions remain unaware of blocklist policy.

### Admin, contracts and compatibility

36. As a site owner, I want the Blocklist tab to say that every public interaction is allowed unless its author is listed, so that the page no longer claims an own-action exclusion exists.
37. As a site owner, I want the Blocklist tab to explain that the connected account's own author identity is an ordinary entry managed by the same add and remove forms, so that I know how to suppress my own interactions.
38. As a site owner, I want the existing add, remove, filter and listing operations to accept my own author identity with no new control, field or command, so that the management surface stays the same.
39. As a site owner, I want the blocklist JSON API and CLI contracts unchanged, so that existing scripts and documentation commands keep working.
40. As a site owner, I want extension contract documentation to describe author identity as the key for author records, blocklist matching, deduplication and other identity comparisons, so that a future extension receives no instruction to implement an own-action refusal.
41. As a site owner, I want the operator documentation to state that the account blocklist is the only author-level rule and that own posts, visibility and direct-comment eligibility are separate gates, so that future feature work preserves the boundary.
42. As a site owner, I want the decision recorded as an ADR that amends the earlier own-action statements, so that the repository's architecture record matches the code.
43. As a site owner, I want no database schema, repository query, admin route, CLI command, scheduler or task-registry change, so that upgrading has no migration or operational step beyond optional blocklist edits.
44. As a site owner, I want existing source pages, permanent URLs, targets, delivery state and ETags for interactions recorded before the change to stay untouched, so that this policy change creates no redelivery or URL churn.
45. As a site owner, I want adding my own identity to the blocklist after one of my interactions was already recorded to leave that interaction, its page and its delivery alone, so that the blocklist remains prospective.
46. As a site owner, I want the scheduled tasks and their `Run now` and `Force full run` behaviour unchanged, so that the new default affects only author admission and adds no backfill.

## Implementation Decisions

### Core admission rule

- The core pipeline's refusal helper keeps only its visibility check. The branch that compares the normalized interaction's author identity with the connected silo account's identity is removed, along with the `the user's own action` reason, its documentation comment and its log or examined-window vocabulary. The helper may be renamed to name the single remaining visibility policy.
- The admission order becomes: classification (`own-post` is recorded as context and never propagates; `null` is dropped) → normalization → non-public refusal → existing-interaction lookup → blocklist check for a new observation → record, mint source page, compute targets and stage delivery.
- The blocklist check gains no special case. The own author identity is an ordinary `authorIdentity` value. A match uses the existing blocklist refusal reason and records `channelScope` in the examined entry and refusal log, as for any other blocked author.
- Refusal counters and outcomes are unchanged: a blocklisted observation increments `suppressed`; a newly admitted self-interaction increments `created` and follows the ordinary record path. An already-recorded interaction continues to follow the existing-interaction path and is never re-evaluated against the blocklist.
- Non-public refusal retains precedence over the blocklist. Classification stays ahead of both. No other gate moves.
- An admitted own-authored interaction is a normal interaction for every downstream behaviour: author record creation, avatar work, source-page lifecycle, target computation, delivery, edit handling and tombstoning. No code path may special-case the connected identity after admission.

### Extension contract and the two extensions

- `NormalizedInteraction.authorIdentity` keeps its current type and meaning as the extension's stable comparable author identity. Its contract comment changes: the value is consumed for author records, blocklist matching and identity comparisons, and the requirement to compare it against the connected account to drop the user's actions is removed. No structural interface change is needed.
- Extensions still classify, normalize and report silo visibility. They do not read the blocklist, and no blocklist capability is added to them.
- **Mastodon:** classification is unchanged. Top-level statuses authored by the connected account remain `own-post`; a direct reply authored by that account remains `in-reply-to`; favourites and boosts remain `like-of` and `repost-of`. The poll already enumerates the connected author's thread descendants and reaction actors, so no fetching change is required. Remove the connected-author skip from avatar resolution in the polling path and from both the reaction and status paths of single-item fetch. Remove the resulting unused helper. Avatar resolution for the connected author then behaves like every other author.
- **Telegram:** classification and normalization are unchanged. A direct comment with usable text or caption is already an `in-reply-to` candidate regardless of who authored it, and channel posts are already `own-post`. Remove the bot-identity skip from the Telegram avatar resolver, so a bot-authored comment resolves the bot's avatar through the same read-only Bot API calls as another user's comment.
- The removal covers every identity-based own-action shortcut in extensions. The Mastodon `own-post` classification remains because it identifies the discussion subject; the Telegram `own-post` classification remains unconditional. These are structural classification rules, not author admission.

### Blocklist, scopes and stored data

- The blocklist service, its exact case-sensitive author identity matching, per-channel scope resolution, storage, admin API, admin forms and CLI commands are unchanged. No repository method or schema column is added.
- Operators suppress their own interactions with ordinary entries. For Mastodon the interaction omits a native channel key, so the existing fallback puts the entry under the extension id plus the account identity: for example scope `mastodon:mastodon:instance.example:123` and author identity `mastodon:instance.example:123`. An aliased Mastodon extension uses its own extension id as the scope prefix. For Telegram the scope is `telegram:channel:<channelChatId>` per channel, and the author identity is the numeric user identity being suppressed: `telegram:<personal user id>` for the owner's personal comments or `telegram:<bot user id>` for the bot's own comments.
- Earlier own-action refusals were never stored as interactions, so there is no stored data to migrate or delete. The own-action reason disappears from code; existing records and the blocklist rows are untouched.
- No automatic blocklist entries are seeded on upgrade. The new default is allow every otherwise eligible author unless listed. An operator who wants the previous outcome adds the connected author identity to the relevant scope before the first poll under the new version.

### Presentation, admin copy and documentation

- The Blocklist tab's empty-state and explanatory text no longer say `non-own`. They state that every public interaction is allowed unless its author is listed in that channel scope, and that the connected account's own author identity can be listed through the same forms.
- The examined-window and delivery/admin views need no new reason codes. Their existing free-text rendering already accepts the blocklist reason.
- Update the extension author guide, interface and design comments, README, deployment guide, glossary entries that mention own-action detection, and the older feature documentation that states the own-action rule. Add an ADR recording that the account blocklist is the single author-level refusal, that own posts and visibility/direct-comment eligibility remain separate gates, and that this decision supersedes earlier own-action statements in ADR-0008, ADR-0013, ADR-0019, ADR-0020 and ADR-0021.
- No new task type, scheduler configuration or polling mode is introduced.

## Testing Decisions

Good tests assert externally observable behaviour at existing high seams: interactions and authors persisted through the repository, source pages minted and rendered, targets created, transport requests, examined-window entries, lifecycle logs, admin HTML, and outbound requests to fake silos. They do not call private helper names or assert internal call structure beyond the silo requests and avatar lookups a user could observe.

Approved seams, all existing:

1. **Real extension + real pipeline against a local fake silo API** — the highest seam for Mastodon and Telegram behaviour. It exercises poll enumeration, classification, normalization, the core admission and blocklist gate, author records, avatar resolution and delivery in one pass. Extend the existing Mastodon and Telegram pipeline tests here.
2. **Core pipeline with a fake extension, in-memory repository, scripted transport and collecting logger** — the existing walkthrough seam for author-policy behaviour that is independent of a silo. Use it for the generic rule that any author, including the connected identity, is admitted without an entry and refused with the ordinary blocklist reason and channel scope when listed.
3. **Extension unit seams for pure classification and normalization** — keep the existing classification assertions for Mastodon own posts, direct and nested replies, and for Telegram channel posts and direct, nested, thread-only and contentless comments. These behaviours remain unchanged.
4. **Existing admin HTTP seam** — start the real service and fetch the Blocklist tab to verify the updated copy. No new route is added, so no new HTTP seam is needed.
5. **Existing SQLite round-trip seam** — only needed to confirm that a blocklist entry stored for the connected author's identity suppresses a later poll after reopening; the repository contract itself is unchanged.

Cases the tests must cover:

- **Mastodon admitted self-interactions.** Without a matching entry, a public direct self-reply, self-favourite and self-boost each produce the correct interaction type, a minted source page, an author record carrying the stable native id, a target where the links or mappings yield one and a delivery. Rendering the page shows the interaction. A quiet repeat poll creates no duplicates and sends nothing further.
- **Mastodon blocked self-interactions.** With the connected author's stable identity listed in the account-scoped scope, those same observations create no interaction, source page, target, author record, avatar job or delivery; `suppressed` counts them; the examined entry and refusal log use the blocklist reason and carry the channel scope. The entry keeps matching after the account renames. Private or unlisted self-interactions still fail with `not public on the silo` whether or not the author is listed, and a nested self-reply remains classified as nothing with no examined entry for it.
- **Mastodon own-post preservation.** A top-level status authored by the connected account stays `own-post`, creates no page and keeps being polled for interactions when the connected author's identity is listed.
- **Mastodon avatars.** With avatar storage configured, the connected author's avatar resolution is attempted during polling and source-page refresh exactly as for another author; blocked or not is irrelevant at fetch time because the extension does not read the blocklist. With avatar storage unconfigured, no avatar lookup occurs. Existing durable failure behaviour remains.
- **Telegram bot-authored comment admitted.** Without an entry, a direct bot-authored comment with usable text or caption becomes an `in-reply-to` interaction with a source page, author record and delivery. A nested or thread-only bot comment and a contentless bot comment remain dropped and create nothing.
- **Telegram blocklist by identity and scope.** Adding `telegram:<bot user id>` under one channel's scope suppresses new direct bot-authored comments in that channel with the blocklist reason and channel scope, while another channel still admits them. Adding the personal user's identity suppresses that user's comments; the two identities stay independent. A stored entry continues to apply after reopening the service.
- **Telegram own-post and human-comment preservation.** Channel posts stay `own-post` with no page in all configurations. A direct comment by the owner's personal account keeps being admitted without a matching entry, as before.
- **Telegram avatars.** With avatar storage configured, a bot-authored comment triggers the same profile-photo lookup path as any other user's comment; without avatar storage no new lookup occurs.
- **Generic core policy.** A public interaction authored by the connected identity is admitted without an entry. With an entry in its resolved channel scope it is refused through the existing blocklist path. Non-public refusal keeps precedence and its reason. An already-recorded own interaction stays live and unchanged after its author is later blocklisted; removing the entry lets a later new observation propagate.
- **No own-action vocabulary.** Examined entries and lifecycle logs for a blocked self-interaction contain the blocklist reason and channel scope and never the removed `the user's own action` reason.
- **Admin copy.** The Blocklist tab's empty and non-empty renderings describe allow-all for public interactions without a `non-own` exclusion and state that the connected account's own author identity can be listed through the same forms.
- **Existing suites.** Update every test that currently expects an own-authored item to be refused, every test that asserts own-identity avatar skips, the blocklist precedence test, and author-count assertions that included an own-action suppression. All unrelated source-page, delivery, author-refresh, task, CLI and admin tests keep passing.

Prior art: existing Mastodon and Telegram integration tests against local fake APIs with the real pipeline; the pipeline walkthrough with a fake extension; blocklist policy tests for prospective refusal and precedence; SQLite durability tests; admin blocklist view tests; avatar tests that assert which silo requests a poll makes. No new test seam is required.

## Out of Scope

- Seeding, migrating or auto-populating blocklist entries on upgrade, including automatically blocking the connected silo account, the bot's user id, a channel owner or a personal account.
- Deriving blocklist entries from Mastodon mutes/blocks or Telegram moderation state.
- Changing the account blocklist's storage, management surface, match semantics, case sensitivity, channel-scope rules, add/remove idempotency or prospective-only behaviour.
- Deleting, tombstoning, hiding or redelivering interactions that were recorded before a later blocklist entry; adding an entry continues to affect only new observations.
- Changing Mastodon visibility rules, direct-comment classification, nested-reply dropping or Telegram text/caption, directness, thread-routing and empty-comment rules.
- Making own posts or Telegram channel posts into source pages.
- Backfilling interactions refused in the past or recovering old Telegram updates; this change affects the policy for future observations only.
- Reworking avatars or author refresh beyond removing the connected-identity skips so admitted self-authored interactions get the ordinary treatment.
- Changing source-page rendering, permanent URLs, ETags, targets, delivery policy, retry scheduling, discovery, scheduled tasks, their admin controls or the `Force full run` meaning.
- Adding a UI for picking an author identity, a confirmation dialog, bulk edits or new CLI commands.
- Multi-user policy or per-user preferences.

## Further Notes

- This is an intentional default change. Immediately after upgrade, own-authored public interactions propagate unless the owner's author identity is already listed. The blocklist is prospective, so an entry added after an interaction was recorded leaves that interaction's page and delivery in place. On Telegram a consumed update is not replayed after a later block, and Mastodon's quiet poll does not re-fetch a thread whose counts are unchanged, so an operator who wants their own interactions suppressed should add the entries first.
- On Telegram the connected identity is the bot. Blocking `telegram:<bot user id>` hides the bot's own comments; hiding the owner's personal comments needs an entry for the owner's numeric user identity. Multiple channels each need their own scope entry. On Mastodon one account-scoped entry covers the account's interactions; a separately configured extension alias has its own scope.
- Earlier feature documents and ADRs state the own-action rule in their own normative text. The implementation updates the authoritative README, deployment guide, extension author guide and glossary, and adds an ADR; old specs remain historical records except where the new ADR explicitly supersedes their statements.
- The avatar lookups happen in the extension's fetch phase before the core sees the blocklist. Removing the connected-author shortcut therefore means a listed connected author's avatar may still be looked up during a poll, exactly as already happens for any other listed author. Suppression still happens before any record, source page, target or delivery exists.
