# ADR-0021: Author records, stable author identity and author refresh

## Status

Accepted. Amends ADR-0008 (adds the optional `fetchAuthorProfile` operation
to the extension contract) and ADR-0019 (the avatar job belongs to an author,
and the latest observed profile is shared while each interaction keeps the
snapshot its source page renders).

Amended by ADR-0023: the account blocklist is the sole author-level refusal;
admitted own-authored interactions receive ordinary author records, refresh and
avatar treatment, so author identity is not used for own-action detection.

For the pre-release phase this decision targets fresh data. A database written
before it is refused, and the operator deletes the data directory and connects
silo accounts again. There is no legacy compatibility path.

This fresh-data policy is temporary. Before a stable or production release,
`luigi` must have versioned schema migrations again, starting from that
release's baseline schema, so released data survives later upgrades. The
removed pre-release migration chain does not need to be restored.

## Context

ADR-0019 made a profile a per-interaction snapshot. Observing an interaction
updated its own page without staging redelivery. That kept presentation
separate from delivery, yet left no durable idea of an author. A later
observation of one interaction cannot update that author's other live pages,
and there is no way to ask a silo for a person's current profile without
finding and refetching every interaction they authored.

On Mastodon the comparable author key comes from `acct`, the username. A
rename therefore changes `authorIdentity`. That value enters `contentHash`
and favourite/boost item ids. After a rename, an existing reply can look
edited, an old reaction page can be reported deleted, and a fresh reaction
listing can create a second interaction. Blocklist entries saved under the
old handle also stop matching. Mastodon exposes a numeric account id that is
stable across renames; Telegram's numeric user id already is its author
identity.

The project is pre-release and the operator can discard its data. Supporting
databases written before this decision would add lazy adoption, alias
mapping, pinned channel keys and a backfill path for no present benefit.

## Decision

### One author record per extension-native id

An **author** is a durable record of a person or sender identity observed as
the author of a recorded non-own-post interaction. There is one record per
`(extensionId, author native id)`, shared by every silo account of that
extension. The native id is stable on the silo and unique within the
extension: Mastodon supplies the instance host together with the numeric
account id, and Telegram supplies the numeric user id. Extensions that do
not supply a native id keep per-interaction profiles and get no author
records.

Own posts and refused observations create no author record. Once all of an
author's source pages are tombstones the record remains, and neither
automatic nor manual refresh runs for it: refresh only writes presentation
into live snapshots and never revives a page.

Every interaction of that author refers to the author record. Each
interaction still stores its own profile snapshot, and source pages render
from that snapshot.

### Author identity comes from the native id

The canonical **author identity** is derived from the author native id, so a
handle change cannot change it. Mastodon's identity is
`mastodon:<instance host>:<account.id>`; Telegram keeps `telegram:<id>`.
Own-action detection, deduplication, link attribution, the re-send hash,
favourite/boost item ids, blocklist matching and Mastodon channel scopes all
use this stable key from the first observation. There are no legacy identity
shapes, aliases, or pinned pre-upgrade channel keys.

### One latest profile, per-interaction snapshots

An author record holds the latest observed profile, refresh state and the
author's avatar URL and version. Any successful observation — a poll item, a
source-page refetch, or an author refresh — updates the latest profile and
copies changed profile fields into every live interaction snapshot of that
author. Writes for one author are serialized. An unchanged profile writes
nothing.

The three text fields follow the existing absent-clears rules. A missing
avatar candidate never clears an already uploaded URL; a new valid candidate
replaces it. Profile-only changes update stored snapshots and rendered page
bytes, and never stage a target for Webmention redelivery. Tombstoned
interactions keep their last snapshot.

A permanent "author unavailable" answer marks the author unavailable and
keeps the last snapshots. Automatic refresh stops until a successful
observation or manual refresh clears the mark. A temporary failure only
retries with backoff.

### Avatars are author work

The durable avatar job belongs to the author. One job owns downloading,
validation, content-addressed upload and version advancement for that
author's current avatar. A new valid avatar becomes one public URL and a new
author version; that URL is copied into the snapshots of all live
interactions. A completion for a superseded author version is discarded. An
author with no live page runs no avatar work.

### Refresh is by author id, scheduled and on demand

The extension contract gains an optional `fetchAuthorProfile` operation,
given an author native id and the current account credential, returning the
current author profile or a permanent "unavailable" answer. Thrown errors
mean retryable failure. The first implementation covers Mastodon accounts
and Telegram users.

Authors are refreshed automatically about every 24 hours with ±10% jitter.
The due time is persisted. A transient failure backs off exponentially from
one minute up to a 24-hour cap, without an attempt limit. Each extension
account has at most one refresh request in flight, and extensions' retry
after hints are honoured. Any usable enabled account of the extension may
refresh the shared author record; the author pauses only when none is
usable.

There is also an explicit manual refresh. Only one refresh per author is in
flight; a manual request that meets a scheduled refresh shares its result.
The synchronous part writes the text profile and enqueues author-level
avatar work, then returns; upload continues in the background.

### Surfaces

The service exposes `GET /api/authors` and `POST /api/authors/refresh` on its
local admin API. The CLI is a client of that API and adds
`luigi authors list [--extension <id>]` and
`luigi authors refresh <extension> <author>`, where `<author>` accepts the
author native id, its canonical author identity, or the handle stored on the
current author record. Ambiguity reports candidates. The CLI prints how many
pages were updated, the avatar job outcome and any failure reason. No new
web admin view is added.

### Fresh data during pre-release

For now the build creates its schema from scratch. Startup accepts an empty
database or one already at the current schema version; any older or
unrecognised database is refused with a message telling the operator to delete
the data directory and reconnect accounts. There is no migration from the
previous single-user schema, no adoption of old interactions, no historical
alias table, no Telegram backfill and no old per-interaction avatar job to
move.

Before stable or production use, schema migrations must return. The restored
mechanism owns forward schema upgrades from the production baseline and
preserves released data through later versions. Pre-release databases need
not be included in that history.

Optional extension capabilities and optional profile fields remain because
they express what a silo or deployment provides: absent profile data falls
back to handle and then identity, avatar storage may be disabled, and a
silo extension may lack an optional operation. These are capability
differences, not compatibility with an older version of `luigi`.

## Consequences

Profile changes reach every live page of an author without refetching each
interaction, while delivery history stays untouched. Renaming a Mastodon
account no longer changes its identity. The cost is a new durable entity,
author-level avatar state, and schema resets during pre-release development.

Extensions that supply neither a native id nor `fetchAuthorProfile` remain
valid and keep per-interaction profiles. Refresh traffic is bounded by the
cadence and one request per author. Discarding data loses connected
credentials, mappings, blocklist entries and permanent source URLs; the
operator accepts that during pre-release development.

## Alternatives considered

**Keep per-interaction avatar jobs.** One refreshed author would still run
one download and one upload per interaction; content addressing only dedupes
stored objects.

**Backfill every historical Mastodon handle through the API.** The old
handle is not a valid lookup key after a rename or a handle reassignment, so
it could attach an old interaction to the wrong person, and upgrade would
depend on unbounded network work.

**Keep only per-interaction keys and add a refresh endpoint.** Without an
author record there is no place for one latest profile, one refresh
schedule, or one avatar job.

**Migrate pre-release data lazily.** Lazy adoption, legacy aliases and
pinned channel keys would preserve records the operator is willing to
discard. A clean schema and fresh observations are simpler and have one
identity shape.
