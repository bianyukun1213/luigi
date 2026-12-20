# Naming refactor handoff: silo posts, silo copies and silo permalinks

**Status:** ready for implementation; the code, schema, tests and living docs
still use the old names. This file is the complete brief for the agent doing the
rename. The decisions are closed: do not reopen a term or add a compatibility
layer. The lasting records are [GLOSSARY.md](../../GLOSSARY.md) and
[ADR-0029](../adr/0029-silo-post-vocabulary-and-schema-baseline.md). Delete this
file and its pointer in `AGENTS.md` once the change has landed.

Tracking issue: [#12](https://github.com/bianyukun1213/luigi/issues/12).

## What the refactor does

1. Rename the vocabulary, TypeScript identifiers, SQLite schema, admin labels,
   API JSON, mapping import JSON, CLI help and log fields to the terms below.
2. Split the user's silo posts out of `interactions` into a new `silo_posts`
   table, with its own record type and repository methods. `interactions` keeps
   only the six interaction types.
3. Make schema version 16 the new baseline. Ship no data migration, keep no
   compatibility alias, and delete the old migration chain.

Observable behaviour stays as it is apart from the new names and the removed
v15 upgrade path. This is not a feature change.

## Terms: before, after, meaning

| Concept | Before | After | Meaning |
| --- | --- | --- | --- |
| The user's websites | **own sites**, `ownSites` | unchanged | The domains the user lists in `luigi`'s configuration as theirs. A **target** is accepted only when its domain is an own site. |
| A post on one of those websites | **own-site post**, `ownSiteUrl` | unchanged | A post the user published on one of their **own sites**. |
| One of the user's posts on a silo | **own post**, classification `'own-post'`, count `ownPosts` | **silo post**, classification `'silo-post'`, count `siloPosts` | One of the user's posts on a silo, fetched because **interactions** on it can become Webmentions. It never has a source page, a shared author record, an avatar job or a target. |
| The user's silo post that a syndication mapping claims copies an own-site post | "copied post on a silo", UI "Silo copy", field `siloUrl` | **silo copy**, field `siloCopyUrl` | One of the user's silo posts that a **syndication mapping** claims is a copy of one **own-site post**. |
| The interaction's address on the silo | **silo permalink** in prose; field `siloUrl` | **silo permalink**, field `siloPermalink` | The public address on the silo of the post carrying one **interaction**: the reply post for a reply, the interacted post for a like or boost. It is also the destination of a live source page's canonical link, `u-url` and meta refresh. The same address identifies a silo post when the interaction concerns that post. |
| The own-site post URL a feed entry or crawler fallback names | `permalink` | `ownSiteUrl` | The URL of the own-site post being read or fetched during syndication discovery. |
| A thing someone did on a silo | **interaction** | unchanged | It keeps its glossary meaning: the unit that becomes at most one Webmention. |
| Which microformat property an interaction uses | **interaction type**, `kind` | **interaction type**, `type` | One of `in-reply-to`, `like-of`, `repost-of`, `bookmark-of`, `mention-of`, `rsvp`. |
| Classification of a fetched item | **classification** | unchanged | The outcome of deciding whether a fetched silo item is a propagatable **interaction**, one of the user's **silo posts**, or neither; also the step that makes that decision. An outcome of neither produces no record. |
| A persisted pair | **syndication mapping** | unchanged | A persisted pair of a **silo copy** and the **own-site post** it syndicates. A mapping is active while a manual import or a discovery reading claims it. |

Retired words: `own post`, `own-post`, `ownPosts`, and `siloUrl` as a field
name. Do not use "own post" for a silo post anywhere in living code or docs.
`ownSiteUrl`, `ownSites` and "own-site post" stay.

## Identifier rename map

### Classification and interaction types

- Literal `'own-post'` → `'silo-post'` in `Classification`, fixtures, tests and
  docs. `Classification = InteractionType | 'silo-post' | null`.
- Delete `INTERACTION_KINDS` and `InteractionKind`. `INTERACTION_TYPES` and
  `InteractionType` remain the six values.
- `.kind` → `.type` on `InteractionRecord`, `SourcePageView` and `ExaminedItem`.
  In SQL, `interactions.kind` → `interactions.type`. Log payload fields named
  `kind` that carry an interaction type or classification become `type`.
- `NormalizedInteraction` → `NormalizedItem`. It is the shape `normalize`
  returns for both interactions and silo posts.
- `.siloUrl` → `.siloPermalink` on `NormalizedItem` (was
  `NormalizedInteraction`), `InteractionRecord`, `SourcePageView`,
  `TargetOptions` and `HashedInteraction` in `src/core/content-hash.ts`.
- `HashedInteraction` keeps its type name and its `kind: Classification` field
  name: that field is a classification, not the interaction-type field. Only
  its `siloUrl` becomes `siloPermalink`; the literal hashed for a silo post
  becomes `'silo-post'`.

### The two links that were both called `siloUrl`

| Where | Before | After |
| --- | --- | --- |
| `SyndicationMappingRecord`, `NewSyndicationMapping`, `MappingPair`, `TargetMapping` | `siloUrl` | `siloCopyUrl` |
| `DiscoveredSyndicationUpdate`, `syncDiscoveredSyndicationMappings` / `...Batch` parameters, crawler `PendingUpdate`, crawler locals | `siloUrls` | `siloCopyUrls` |
| `NormalizedItem`, `InteractionRecord`, `SourcePageView`, `TargetOptions`, `HashedInteraction` | `siloUrl` | `siloPermalink` |
| SQLite `interactions` | `silo_url` | `silo_permalink` |
| SQLite `syndication_mappings` | `silo_url` | `silo_copy_url` |
| New SQLite `silo_posts` | — | `silo_permalink` |

### Records and repository

Add these repository types and methods; `InteractionRecord` keeps its name and
now describes only an interaction.

```ts
export interface SiloPostRecord {
  readonly id: string;
  readonly siloAccountId: string;
  readonly siloItemId: string;
  readonly authorIdentity: string;
  readonly authorDisplayName?: string;
  readonly authorHandle?: string;
  readonly authorProfileUrl?: string;
  readonly body: string;
  readonly siloPermalink?: string;
  readonly publishedAt: Date;
  readonly links: readonly LinkRef[];
  readonly contentHash: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type NewSiloPost = Omit<SiloPostRecord, 'id' | 'createdAt' | 'updatedAt'>;
```

Repository methods, alongside the existing interaction methods:

- `createSiloPost(siloPost: NewSiloPost): Promise<SiloPostRecord>`
- `getSiloPost(id: string): Promise<SiloPostRecord | undefined>`
- `findSiloPostBySiloItem(siloAccountId: string, siloItemId: string): Promise<SiloPostRecord | undefined>`
- `listSiloPosts(siloAccountId: string): Promise<SiloPostRecord[]>`
- `updateSiloPost(siloPost: SiloPostRecord): Promise<void>`

`listInteractions` and `findInteractionBySiloItem` return only interactions.
`InteractionRecord.type` is an `InteractionType` and never `'silo-post'`.
`PollResult.ownPosts` → `PollResult.siloPosts`. `created`, `updated`,
`unchanged`, `dropped` and `suppressed` keep their meaning; `created`,
`updated` and `unchanged` count interactions only, while `siloPosts` counts silo
posts.

`recordPoll` branches on classification `'silo-post'` and records or updates a
`SiloPostRecord` through the silo-post methods. A silo post still gets no source
page, no shared author record, no avatar job and no target. The interaction path
handles only the six types. Delete the old `own-post` escape hatches that
existed only to separate the two kinds: the `kind !== 'own-post'` filters in the
admin views, `authorHasLiveSourcePage` and `#refreshTargetsForExistingInteractions`,
and the own-post guards in source-page rendering. The memory and SQLite
repositories must both implement the split.

### Crawler and own-site domains

| Where | Before | After |
| --- | --- | --- |
| `src/core/own-sites.ts` | `OwnDomains`, `ownDomainsFrom`, parameter `ownDomains` | `OwnSiteDomains`, `ownSiteDomainsFrom`, parameter `ownSiteDomains` |
| `src/core/pipeline.ts` | `#ownDomains` | `#ownSiteDomains` |
| `src/core/targets.ts` | `ownDomains` parameter | `ownSiteDomains` |
| `src/crawler/discovery-crawler.ts` | `#ownDomains`, `successfulOwnDomains` | `#ownSiteDomains`, `successfulOwnSiteDomains` |
| `src/crawler/feed-parser.ts` | `FeedDocumentInput.permalink`, `ParsedFeedEntry.permalink` | `.ownSiteUrl` on both; rename the internal `permalink` / `requestedPermalink` locals to match |
| `src/crawler/discovery-crawler.ts` | `DiscoveryResult.permalinksFetched`, `examinePermalink`, local `permalink` | `ownSitePagesFetched`, `examineOwnSitePost`, `ownSiteUrl` |

`cleanSyndicationUrls` and `syndicationUrls` (the raw rel=syndication links a
parsed document carries) keep their names. `ownSiteUrl` stays. Feed-parser
tests assert the new entry field name.

### Code names that stay

`canonicalizeSiloUrl` (the extension method that maps a silo URL to a silo item
id), `siloItemId` / `silo_item_id`, `siloAccountId` / `silo_account_id`,
`authorIdentity`, `identity_account` / `identityAccount`, `sourceUrl`,
`targetUrl`, `opaqueId`, `classification`, `endpoint`, `syndication`,
`syndicationUrls`, `cleanSyndicationUrls`, raw extension item discriminants
such as `MastodonItem.kind`, `TelegramItem.kind` and the reference fixture's
`ReferenceItem.permalink`. `ownSites` and `/admin/own-sites` also stay.

## SQLite schema

All other tables and indexes are unchanged from the current fresh schema,
including `extension_registration_ledger`. The changed and new tables are:

```sql
CREATE TABLE silo_posts (
   id                  TEXT PRIMARY KEY,
   silo_account_id     TEXT NOT NULL REFERENCES silo_accounts(id) ON DELETE CASCADE,
   silo_item_id        TEXT NOT NULL,
   author_identity     TEXT NOT NULL,
   author_display_name TEXT,
   author_handle       TEXT,
   author_profile_url  TEXT,
   body                TEXT NOT NULL,
   silo_permalink      TEXT,
   published_at        INTEGER NOT NULL,
   links_json          TEXT NOT NULL,
   content_hash        TEXT NOT NULL,
   created_at          INTEGER NOT NULL,
   updated_at          INTEGER NOT NULL
 ) STRICT;
CREATE UNIQUE INDEX silo_posts_silo_item
   ON silo_posts (silo_account_id, silo_item_id);
CREATE INDEX silo_posts_account ON silo_posts (silo_account_id);

CREATE TABLE interactions (
   id                  TEXT PRIMARY KEY,
   silo_account_id     TEXT NOT NULL REFERENCES silo_accounts(id) ON DELETE CASCADE,
   silo_item_id        TEXT NOT NULL,
   type                TEXT NOT NULL CHECK (type IN (
                         'in-reply-to', 'like-of', 'repost-of',
                         'bookmark-of', 'mention-of', 'rsvp'
                       )),
   author_identity     TEXT NOT NULL,
   author_id           TEXT REFERENCES authors(id),
   author_display_name TEXT,
   author_handle       TEXT,
   author_profile_url  TEXT,
   author_avatar_url   TEXT,
   avatar_version      INTEGER NOT NULL DEFAULT 0,
   body                TEXT NOT NULL,
   silo_permalink      TEXT,
   published_at        INTEGER NOT NULL,
   links_json          TEXT NOT NULL,
   content_hash        TEXT NOT NULL,
   created_at          INTEGER NOT NULL,
   updated_at          INTEGER NOT NULL
 ) STRICT;
CREATE UNIQUE INDEX interactions_silo_item
   ON interactions (silo_account_id, silo_item_id);
CREATE INDEX interactions_account ON interactions (silo_account_id);
CREATE INDEX interactions_author ON interactions (author_id);

CREATE TABLE syndication_mappings (
   id            TEXT PRIMARY KEY,
   silo_copy_url TEXT NOT NULL,
   own_site_url  TEXT NOT NULL,
   manual        INTEGER NOT NULL CHECK (manual IN (0, 1)),
   discovered    INTEGER NOT NULL CHECK (discovered IN (0, 1)),
   created_at    INTEGER NOT NULL,
   updated_at    INTEGER NOT NULL
 ) STRICT;
CREATE UNIQUE INDEX syndication_mappings_pair
   ON syndication_mappings (silo_copy_url, own_site_url);
CREATE INDEX syndication_mappings_own_site
   ON syndication_mappings (own_site_url);
```

`silo_posts` has no `kind`, `author_id`, avatar columns or source-page
relationship. `author_id` on `interactions` stays nullable as before.

### Baseline 16, no migration

- Set `SCHEMA_BASELINE_VERSION = SCHEMA_VERSION = 16`. Delete the released
  14→15 migration entry and the migration chain; no 15→16 migration exists.
  An empty database is created directly at version 16. A database whose marker
  is anything other than 16 is refused without modification, with the existing
  "delete the data directory and connect silo accounts again" instruction.
- Replace `src/repository/schema-migration.test.ts` (the frozen v14 fixture and
  its upgrade tests) with baseline tests: a fresh database reports version 16
  and has `silo_posts`, the new `interactions` and `syndication_mappings`
  shapes; a v15 database is refused unchanged; a future version is refused
  unchanged; reopening a current database is idempotent.
- From version 16 onward, ADR-0026's rule resumes: a schema change increments
  the version and ships an explicit forward migration from the previous
  version.

## Extension contract, extensions and fixtures

- `src/extension/interface.ts`: `NormalizedItem` with `siloPermalink?: string`;
  `Classification` uses `'silo-post'`; update the comments that say "own posts"
  or "silo URL".
- `src/extensions/mastodon.ts`: return `'silo-post'` for the same top-level
  statuses as before; `NormalizedItem.siloPermalink` is still
  `statusUrl(item.status, instanceBase)` for every kind (for a favourite or
  repost that is the interacted post's address). Comments follow the new term.
- `src/extensions/telegram.ts`: channel posts still classify as `'silo-post'`;
  channel posts normalize `siloPermalink` to `channelPostUrl(post)` and
  comments to `messageUrl(message)`. Comments follow the new term.
- Fixtures: `src/fixtures/harness.ts` and `src/fixtures/hostile-extension.ts`
  use `siloPermalink`; `src/fixtures/reference-extension.ts` returns
  `'silo-post'` and `NormalizedItem.siloPermalink`; `src/demo/local-demo.ts`
  uses `siloPermalink` for its normalized like. Fixture raw-item fields that
  belong to the fake silo's own vocabulary (for example `ReferenceItem.permalink`)
  stay.
- `src/core/content-hash.ts`: `HashedInteraction.siloUrl` → `.siloPermalink`.
  Keep the interface name and its `kind: Classification` field.

## Admin, API, CLI and logs

- Interaction detail page label `Silo URL` → `Silo permalink`. The mapping
  table's `Own-site post` and `Silo copy` headings stay. The `Own sites` tab and
  `/admin/own-sites` stay. Admin views no longer need to skip `own-post` rows
  because `listInteractions` no longer returns silo posts.
- `GET /admin/api/mappings` serializes `SyndicationMappingRecord`, so its
  mapping objects carry `siloCopyUrl`.
- `POST /admin/api/mappings/import` accepts objects `{ siloCopyUrl, ownSiteUrl }`
  (whether the body is a bare array or `{ mappings: [...] }`). Update
  `MappingPair`, `parseMappingImportDocument` and every `MappingImportError`
  message/field name from `siloUrl` to `siloCopyUrl`. Old keys are rejected;
  there is no alias.
- `src/cli.ts` help text for importing mappings becomes
  `{siloCopyUrl, ownSiteUrl}`. CLI messages that name the old fields follow.
- Logs:
  - Event `item is an own post and produces no Webmention` → `item is a silo
    post and produces no Webmention`; its reason text becomes `a silo post is the
    subject interactions are found on`.
  - `poll finished` payload field `ownPosts` → `siloPosts`.
  - Interaction events: `siloUrl` → `siloPermalink`, `kind` → `type`.
  - Mapping events: `siloUrl` → `siloCopyUrl`; discovery reading events
    `siloUrls` → `siloCopyUrls`.
  - Any remaining log prose saying "own post" becomes "silo post".
- Admin HTML, log text and code comments all speak of silo posts. Error messages
  that mention a source page serving an own post can go away with the removed
  guards.

## Living docs to update

- `GLOSSARY.md` is already updated: `own post` is retired; **silo post**,
  **silo copy** and **own-site post** are defined; **silo permalink** names the
  reply/repost/like cases explicitly.
- `docs/adr/0029-silo-post-vocabulary-and-schema-baseline.md` is the accepted
  decision record. Leave every other accepted ADR and everything under
  `archive/` untouched; they are historical records and keep the old words.
- `docs/deployment.md`: update the mapping JSON example and field names, the
  logging section (new event text and field names), own-post prose, and the
  Data lifetime section (schema version 16 is the baseline; no v15 upgrade; v15
  or older and newer-than-16 are refused; forward migrations resume from 16).
- `docs/extension-author-guide.md`: `own-post` → `silo-post`, the normalized
  field `siloPermalink`, and "silo URL" prose that names the field.
- README.md and the example config need no vocabulary change: `ownSites` stays.
  Check them anyway for stray old terms.
- Search living code and docs for: `own-post`, `own post`, `ownPosts`, `siloUrl`,
  `siloUrls`, `ownDomains`, `OwnDomains`, `permalinksFetched`, `examinePermalink`.

## Must stay true

- Polling, classification outcomes, normalization data and source-page
  rendering behave as before, with only the names and literal changed. The
  silo permalink semantics are unchanged, including the like/repost case where
  it is the interacted post's address.
- `recordPoll` still updates a silo post across polls when its content changes
  (same edit detection through `contentHash`). Its `siloPosts` count is per
  poll; `created` / `updated` / `unchanged` count interactions only.
- Interactions keep their authors, avatars, source pages and targets exactly as
  before. Silo posts still have none of those.
- Stored URLs stay byte-identical; discovery, delivery, blocklist, author
  refresh and avatar work are untouched except for the renames listed here.
- No compatibility aliases, no legacy-key acceptance and no data migration.

## Acceptance checklist

- [ ] `npm run typecheck` and `npm test` pass.
- [ ] A fresh database is version 16 with `silo_posts`, `interactions.type` and
      `syndication_mappings.silo_copy_url`; a v15 database is refused unmodified.
- [ ] No occurrence of the retired names in living source, tests or living docs.
      Only accepted ADRs (which quote "before" values), `archive/` and this
      handoff may keep them.
- [ ] Mapping import accepts `{siloCopyUrl, ownSiteUrl}` and rejects the old
      `siloUrl` key; `/admin/api/mappings` returns `siloCopyUrl`.
- [ ] Interaction detail page says `Silo permalink`; logs carry the new event
      text and field names.
- [ ] `GLOSSARY.md` and ADR-0029 are the lasting record; delete this handoff and
      its `AGENTS.md` pointer.
