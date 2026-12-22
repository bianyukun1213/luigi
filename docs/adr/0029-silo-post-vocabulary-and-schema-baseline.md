# ADR-0029: Silo posts, silo copies, silo permalinks, and a schema baseline at version 16

## Status

Accepted. Amends ADR-0026: the migration baseline is schema version 16 and the
version 14 to 15 migration chain is removed. Accepted ADRs and `archive/` keep
the words they were written with as historical records; the vocabulary below is
the current one.

Amended by ADR-0040: the schema baseline is version 19 and the forward
migration entries are removed.

## Context

Two naming collisions obscured the domain model.

`own sites` are the user's websites, and `ownSiteUrl` is a URL on one of them.
`own post` and `own-post` named a different thing: one of the user's posts on a
silo. A reader of "own post" would look on the user's own site.

`siloUrl` named two different links. On a syndication mapping it was the URL of
the user's post copy on the silo. On an interaction it was the interaction's
address on the silo, the value the documentation called the **silo permalink**
and the live source page uses as its canonical, `u-url` and meta refresh
destination. The discovery crawler's `permalink` was a third link: an own-site
post's URL.

The schema carried the same ambiguity. The `interactions` table stored rows
whose `kind` was `own-post`. Those rows are the user's silo posts; they never
have a source page, a shared author record, an avatar job or a target.
`InteractionRecord` and `NormalizedInteraction` covered both kinds, and queries
filtered `kind != 'own-post'` to recover real interactions.

## Decision

### Vocabulary

- **own site**, **own-site post**: unchanged.
- **silo post**: one of the user's posts on a silo, fetched because interactions
  on it can become Webmentions. It replaces **own post** and the literal
  `'own-post'`; the classification value is now `'silo-post'`.
- **silo copy**: one of the user's silo posts that a syndication mapping claims
  is a copy of one own-site post.
- **silo permalink**: the public address on the silo of the post carrying one
  interaction: the reply post for a reply, the interacted post for a like or
  boost. The same address identifies a silo post when the interaction concerns
  that post.
- **interaction**, **interaction type**, **classification**, **syndication
  mapping**, **source page**, **target** and the other glossary terms keep their
  meaning.

`GLOSSARY.md` carries the full definitions. The code and database use the same
words: silo posts are `SiloPostRecord` rows in the new `silo_posts` table;
interactions are `InteractionRecord` rows in `interactions` and use `type` for
the interaction type; the interaction's silo address is `siloPermalink`
(`interactions.silo_permalink`); a mapping's copy address is `siloCopyUrl`
(`syndication_mappings.silo_copy_url`). The crawler's own-site post URL is
`ownSiteUrl`. External surfaces (admin labels and API JSON, mapping import
JSON, CLI help, logs, extension contract) follow the same names; the `ownSites`
configuration key and the `/admin/own-sites` route stay because that term is
unchanged. No old-name alias is kept.

### One table per concept

`interactions` holds only the six interaction types and its CHECK constraint
lists only those six. A new `silo_posts` table holds the user's silo posts with
its own `SiloPostRecord`, `NewSiloPost` and repository methods; it has no
`kind`, `author_id`, avatar columns or source-page relationship.
`NormalizedInteraction` becomes `NormalizedItem`, the shape an extension
normalizes for either outcome, and `PollResult.ownPosts` becomes `siloPosts`.
`InteractionRecord`, `SourcePageView` and `ExaminedItem` name their interaction
type field `type`.

### Schema baseline 16

This rename ships no data migration and no compatibility path. The new schema
is the baseline for future migrations:
`SCHEMA_BASELINE_VERSION = SCHEMA_VERSION = 16`. The migration entries are
removed; an empty database is created at version 16, and any database whose
marker is not 16 is refused without modification with the existing instruction
to delete the data directory and connect the silo accounts again. From version
16 onward, ADR-0026's rule resumes: every schema change increments the version
and ships an explicit forward migration from the previous version.

## Consequences

Table names, record types and field names agree with GLOSSARY.md. Queries and
views no longer filter silo posts out of interaction lists, and a source page's
`interaction_id` refers to a row that is always an interaction. External
surfaces are consistent at the cost of a clean break: a v15 database must be
recreated, and mapping import files and API consumers use the new field names.

## Alternatives considered

**Keep one `interactions` table and only rename the literal.** Rejected: the
table, `InteractionRecord` and `NormalizedInteraction` would still call the
user's silo posts interactions, and every interaction query would keep its
`kind !== 'own-post'` escape.

**Keep `siloUrl` as the single name for both links.** Rejected: a mapping's
silo copy URL and an interaction's silo permalink are different concepts, and
the shared name is the confusion this record removes.

**Migrate version 15 data into the new schema.** Rejected: this rename is a
clean break whose data can be recreated by connecting the silo accounts again.
The new schema starts as version 16 so future changes can resume transactional
forward migrations from a clean baseline.
