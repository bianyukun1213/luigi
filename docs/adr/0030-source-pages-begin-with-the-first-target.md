# ADR-0030: Source pages begin with the first own-site target

## Status

Accepted. Amends ADR-0003's rule that every propagatable interaction gets a
source page. Assumes fresh data: targetless pages minted under the old rule
are not carried into this model.

## Context

`luigi` records every admitted interaction, then computes its targets from the
interaction's links and the active syndication mappings. The old pipeline
minted a live source page before that computation, so an interaction with no
own-site target still received a permanent public page. A like on a silo post
with no link or mapping to an own-site post could therefore keep a live page
forever while producing no Webmention and no delivery record.

The old rationale was that a receiver may already have seen the page's URL, so
the URL must be fixed before any target appears. That risk exists only after a
page has been published. No receiver can know a URL that has not been minted.
Bridgy likewise stores responses without targets and computes source URLs only
when sending; it keeps those responses so a later-discovered syndication link
can add targets and trigger propagation.

The Interactions admin page also listed every recorded interaction, mixing
interactions that relate to an own-site post with targetless interactions that
never produced a Webmention.

## Decision

### Targetless interactions are recorded without a source page

Interaction admission is unchanged. A public, non-blocklisted interaction on a
user's silo post is recorded even when `computeTargets` returns no own-site
URL. It becomes a **targetless interaction** and has no source page, no public
URL, no target row and no delivery.

The record is kept permanently so a later link, edited interaction or active
syndication mapping can produce its first target. Silo retention limits make
recovering a dropped interaction unreliable, especially for Telegram.

### The first target creates the page

A source page is created exactly when `computeTargets` first returns a
non-empty target set for a recorded interaction, using the same computation as
delivery. The triggers are:

- an interaction's first observation that already has a target;
- a later observation or edit that makes an existing targetless interaction
  acquire a target;
- a recalculation after mappings are imported, discovered or changed;
- a startup recalculation after configuration such as `ownSites` changes.

The source page and the complete batch of first target rows are written in one
atomic repository operation. The target rows are `unsent` and the normal
pending-delivery loop sends them after the transaction commits. A failed write
leaves neither the page nor its targets, and a later recomputation retries.

When promotion is triggered without a fresh silo observation, the pipeline
asks the extension for the single item when the extension supports that fetch.
A deleted subject makes the interaction a **gone interaction**: the deleted
state is persisted, no page or target is created, and no Webmention is sent.
A temporary unavailable result waits for the next recomputation. An extension
without single-item fetch proceeds from stored data as before.

### A page remains permanent once created

After creation the existing lifecycle is unchanged. The page URL never
changes; target rows are never removed while the page lives; an edit stages
every existing target for redelivery; deletion of the subject tombstones the
page and notifies its targets. A later link edit or mapping retraction that
removes a target leaves the page and its target rows in place.

The model's invariant is: a source page has at least one target row. A
targetless or gone interaction has no source page. No operation deletes a
target row while its page lives, so the invariant survives target changes.

### Author work follows the existing live-page gates

A targetless interaction still records its author and profile snapshot.
Authors remain visible in the Authors listing. Existing rules gate author
refresh and avatar work on the author having at least one live source page, so
an author with only targetless interactions does no refresh or avatar work.
When a mapping-triggered promotion creates a page, it uses the author record's
latest profile and avatar for that page's presentation snapshot.

### The Interactions page leads with own-site interactions

`/admin/interactions` defaults to recorded interactions that have at least one
target row. Choosing the "all interactions" view lists every recorded
interaction, including targetless and gone ones. The choice is a stateless
server-rendered query-parameter view: each visit starts on the default view,
and the option applies only to this admin page.

With the invariant above, having a target row and having a source page
coincide. The `Examined without a Webmention` table is unchanged and remains
visible in both views; it lists refused observations that were never recorded
as interactions. Zero-target interactions use one waiting wording such as
"No own-site target yet; no source page has been created." Gone interactions
are shown as gone. Legacy zero-target live pages and their wording leave the
model with the old data.

## Consequences

- An interaction may exist without a public source URL. It has no page for a
  receiver to fetch and no tombstone obligation.
- The repository needs an atomic page-plus-first-targets operation and a
  persisted gone state on the interaction; the existing optional page
  relationship and unique constraints need no change.
- A mapping or configuration sweep can promote many dormant interactions at
  once and, when the extension supports single-item fetch, performs that check
  for each candidate. A successful promotion may deliver a batch of historical
  Webmentions because those targets have just appeared.
- Tests that assert a source page for an empty target set, and documentation
  that states the URL is minted without targets, describe the superseded rule
  and change with the implementation.

## Alternatives considered

**Keep eager minting.** Preserves one simple page-per-interaction lifecycle
runtime, but keeps publishing pages with no possible recipient and no
protocol need. Rejected.

**Drop targetless interactions.** Avoids storing rows that may never
propagate, but loses the ability to promote them when a mapping arrives later.
Bridgy's targetless `Response` records are direct evidence for keeping them.
Rejected.

**Mint lazily without preserving the interaction.** Would require rediscovering
old interactions from the silo after a mapping appears; short Telegram update
retention makes that unreliable. Rejected.

**Treat the existence of a source page as the admin filter.** With fresh data
this matches target-row presence, but the domain criterion is that the
interaction can correspond to an own site. Target rows express that directly
and survive link or mapping changes. The implementation may reuse page
existence as an equivalent shortcut under the invariant.
