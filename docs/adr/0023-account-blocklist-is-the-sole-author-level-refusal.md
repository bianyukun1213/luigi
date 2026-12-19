# ADR-0023: The account blocklist is the sole author-level refusal

## Status

Accepted. Supersedes the own-action statements in ADR-0008, ADR-0013,
ADR-0019 and ADR-0021: the implicit refusal of an interaction authored by the
connected silo account, the `the user's own action` reason and the author
identity's role in that refusal are removed. ADR-0020's own-post and
direct-comment rules remain in force as separate gates ahead of the blocklist;
the new ADR confirms they are structural classification and eligibility rules
rather than author admission. This ADR also records the avatar-parity decision
that removes the connected-identity avatar shortcuts described by ADR-0019 and
ADR-0021.

Amended by ADR-0024: Telegram direct comments need only the verified
immediate-parent directness of ADR-0020. The non-empty text or caption condition
and the classification of contentless media comments as nothing are removed,
and comment bodies use the extension's single content rule.

Amended by ADR-0027: Telegram gains extension-wide blocklist entries with the
scope `telegram:*`, and Telegram authors can add or remove their own entries
through private-chat commands. The blocklist remains the sole author-level
admission rule and remains prospective; its management is no longer limited
to the operator surfaces described below.

## Context

The core refused a public interaction whose author identity equalled the
connected silo account's identity as `the user's own action`. That refusal ran
ahead of the account blocklist, had no setting and could not be managed through
the blocklist. It made the connected account the one author whose admission the
user could not control through the normal list.

The two silos also behaved differently under the implicit rule. On Mastodon the
connected identity is the user's Mastodon **silo account**, so the user's own
replies, favourites and boosts under their own posts never became interactions
or source pages. On Telegram the connected identity is the bot, so the user's
personal comments under their own channel post propagated while a direct
comment written by the bot itself was refused. Both extensions additionally
skipped avatar resolution for the connected author during polling and
source-page refresh.

The user wants one author-admission rule they manage themselves. A user who
does not want their own **silo account**'s interactions recorded can add their
own author identity to the account blocklist like any other author.

## Decision

### The account blocklist is the only author-level admission rule

Remove the implicit own-action refusal together with the
`the user's own action` reason and its log and examined-window vocabulary. A
new observation passes classification, normalization, the non-public refusal,
the existing-interaction lookup and then the blocklist check for its resolved
channel scope. It is recorded exactly when its author identity is absent from
the account blocklist for that scope, for every author including the connected
silo account and the Telegram bot.

An admitted self-interaction is an ordinary interaction: it gets a durable
record, an author record when the extension supplies a native id, a permanent
source page, targets, delivery state and the ordinary lifecycle. A blocklisted
self-interaction is refused through the existing blocklist gate with the
existing reason `author is blocklisted for this channel` and the interaction's
`channelScope`. No special case is added to the blocklist check. Refusal counts
and outcomes are unchanged; already recorded interactions follow the
existing-interaction path and are never re-evaluated against the blocklist.

### Own-post, visibility and direct-comment rules remain separate gates

Classification stays ahead of author admission. An `own-post` remains the
discussion subject: it is stored as context and never receives a source page,
whether or not its author is listed. An item classified as nothing is dropped
before the blocklist is consulted.

Non-public refusal keeps its place ahead of the blocklist and its existing
reason `not public on the silo` without a `channelScope`. Telegram direct
comments still need non-empty text or caption and a verified immediate parent
on the channel post; nested replies, thread-only replies without reliable
immediate-parent evidence and contentless media comments remain classified as
nothing before the blocklist. Mastodon's direct-comment rule and the six
interaction types are unchanged. ADR-0020's direct-comment decision therefore
continues to apply alongside this one.

### Author identity, channel scopes and management stay unchanged

The blocklist continues to match the extension's exact, case-sensitive
canonical **author identity**, which is derived from the stable **author native
id** and is used for author records, blocklist matching, deduplication and
other identity comparisons. For Mastodon the identity is
`mastodon:<instance host>:<account.id>` and the account-scoped channel scope is
`mastodon:mastodon:<instance host>:<account.id>`; an extension alias such as
`mastodon-work` uses its own extension id as the scope prefix and the same
author identity. One entry covers the account's future public self-replies,
self-favourites and self-boosts. For Telegram the identity is
`telegram:<numeric user id>` and the scope is per channel,
`telegram:channel:<channelChatId>`. The bot's numeric user id and the user's
personal numeric user id are distinct authors, and an entry in one channel
scope does not affect another channel.

The blocklist service, storage, scope resolution, matching, management API,
admin Blocklist tab, its existing add and remove forms, and CLI commands are
unchanged. The connected account's own author identity is an ordinary entry
managed through those same forms; no new control, field, route, API, CLI
command, schema column, repository query, scheduler or task-registry entry is
added.

### No seeding, no backfill and prospective effect

The blocklist stays empty by default. No automatic entries are added or derived
on upgrade, including for the connected silo account, the bot or the user's
personal account. The new default allows every otherwise eligible public
interaction whose author is absent from the blocklist, so own-authored public
interactions propagate immediately after upgrade unless the operator has
already listed the connected identity.

Blocking stays prospective. An entry added later affects only newly observed
interactions; existing interactions, source pages, targets, delivery state and
ETags remain untouched and no redelivery is staged. Removing an entry lets a
later new observation propagate without reviving anything previously refused.
Earlier own-action refusals were never stored as interactions, so there is no
stored data to migrate and no backfill of refused observations; Telegram
updates already consumed are not replayed. An operator who wants the previous
suppression adds the connected author identity to each relevant scope before
the first poll under this policy.

### Avatar parity and ordinary author treatment

Extensions no longer skip avatar or profile resolution for the connected
author. With avatar storage configured, the connected Mastodon author's avatar
is resolved during polling and single-item refresh on the same terms as any
other author, and a bot-authored Telegram comment resolves the bot's avatar
through the same read-only Bot API path as any other commenter. Without avatar
storage configured no avatar lookup occurs for any author. Admitted
self-interactions use the ordinary author record, refresh eligibility, durable
avatar work, source-page lifecycle, target computation and delivery paths.

Extensions still do not read the blocklist. A listed connected author's avatar
may still be looked up during the extension's fetch phase exactly as for any
other listed author; the core's blocklist refusal happens before any
interaction, source page, target, author record, avatar job or delivery is
created.

### Operator-facing explanation

The Blocklist tab states that every public interaction is allowed unless its
author is listed in that channel scope, and that the connected account's own
author identity is an ordinary entry managed through the same add and remove
forms. The README, deployment guide, extension author guide, glossary and
extension interface and design comments describe the account blocklist as the
only author-level rule and no longer instruct extensions to drop the user's
own actions. The older specs remain historical records; this ADR supersedes
their own-action statements as set out in Status.

## Consequences

This is an intentional default change. Own-authored public interactions
propagate like any other author's after upgrade until the operator adds the
connected author identity to the relevant blocklist scope. Existing blocklist
entries keep working unchanged, and the admin, API, CLI and scheduler surfaces
need no upgrade step.

An operator who wants their own interactions suppressed on Mastodon adds one
account-scoped entry; on Telegram they add an entry per channel for the bot's
identity, their personal user identity, or both. The blocklist is prospective,
so those entries should be added before the first poll to affect future
observations. Historical records and permanent source URLs remain intact.

Every admitted self-interaction receives the same author presentation and
refresh treatment as any other author's interaction. The cost is that
selecting which authors may propagate now always happens through the
blocklist, with no implicit identity shortcut left in the extensions or core.

## Alternatives considered

**Keep the implicit own-action refusal.** Rejected: it is a second
author-level rule the user cannot see in the blocklist or change through the
ordinary forms, and it treats the two silos' connected identities
inconsistently.

**Seed the connected identity into the blocklist on upgrade.** Rejected: it
would change stored operator policy without an explicit add action and keep the
old suppression silently. The new default allows every otherwise eligible
public interaction, and the operator chooses whether to list their own
identity.

**Make own-action refusal a separate configurable toggle.** Rejected: two
author-admission mechanisms would duplicate matching, scope resolution and
operator management. Ordinary blocklist entries already express the choice.

**Suppress own interactions by classifying them as nothing or non-public.**
Rejected: classification and visibility describe the item's structure and the
silo's visibility, while author admission is the blocklist's job. Folding
author choice into those gates would hide refusals from the blocklist reason
and channel scope.

**Delete, tombstone or backfill records from the old rule.** Rejected: earlier
own-action refusals were never stored, permanent URLs and deliveries must stay
untouched, and Telegram updates already consumed cannot be replayed. The rule
applies to new observations only.
