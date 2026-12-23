# ADR-0040: Silo account identity is the connected account's author identity

## Status

Accepted. Amends ADR-0008's extension contract, ADR-0039's Telegram
silo-account identity rule, and ADR-0026 and ADR-0029's schema baseline.
Contract, implementation and test changes are separate follow-up work.

## Context

The two shipped extensions disagreed about what a silo account's identity is.
Mastodon derives `mastodon:<instance host>:<account.id>` through
`mastodonAuthorIdentity`, the same canonical author identity its normalization
produces for that account's items. Telegram derived
`telegram:<bot user id>` through `telegramAccountId`, a separate shape from the
bot's canonical author identity `telegram:private:<bot user id>`.

The silo account identity is not only displayed. It is the value that matches a
credential to an existing account on reconnect, it is part of the extension
registration ledger key used for Telegram's command-menu cleanup, and it is the
fallback channel-scope key for an extension that has no native channel key.
The same connected bot therefore had two comparable keys, while Mastodon had
one.

## Decision

### One comparable key for a connected account

For an extension whose connected **silo account** can appear as an author on its
silo, `SiloIdentity.accountId` equals that account's canonical **author
identity**. The invariant is part of the extension contract and applies to
future extensions with the same shape. An extension whose connected accounts
never author items keeps a stable account identity of its own choosing.
Equality is about the string value. An author record still arises only when an
interaction is recorded.

Mastodon already satisfies the invariant. Telegram satisfies it by deriving the
bot's account identity from the one shared typed-key builder:
`telegramAuthorKeys('private', user.id).authorIdentity`, which is
`telegram:private:<bot user id>`. The `telegramAccountId` helper is removed.
Authored items keep the four canonical author identities from ADR-0039:
`telegram:private:<user id>` for users and bots, `telegram:group:<dialog id>`,
`telegram:supergroup:<dialog id>` and `telegram:channel:<dialog id>`.

Telegram history preview uses the identity of the account that was selected
before preview creation. The bundle facts are classified with that
`SiloIdentity`, and the core preview runner uses the same bound account as the
commit. The static `PREVIEW_IDENTITY` placeholder is removed, so the preview
and commit paths carry the same identity.

### No legacy identity form

Only the account identity value and the persisted keys derived from it change.
Channel scopes keep their existing shape: Telegram still supplies a native
channel key, so its account identity stays out of its channel scopes.
Blocklist entries, author records, author identities and classification keep
their existing rules. The old `telegram:<numeric>` account identity is not
accepted as an input alias by the CLI or admin API.

### Clean schema baseline 19

`SCHEMA_VERSION` and `SCHEMA_BASELINE_VERSION` both become 19, and the existing
forward migration entries are removed. An empty data directory creates the
baseline schema directly. A database marked 16, 17 or 18 is refused with the
existing instruction to delete the data directory and connect the accounts
again, including deployments that have no Telegram account. Stored silo
accounts, credentials, interactions, source pages, targets, blocklist entries,
mappings and logs are not preserved by this change.

The project is pre-release and the stored account identity is a persisted key
that would otherwise need a one-off rewrite in two tables. A clean baseline
removes that rewrite and its compatibility surface, following the precedent of
ADR-0029. ADR-0026's forward-migration rule resumes from version 19: every
later schema change increments the version and ships an explicit forward
migration.

`GLOSSARY.md` defines **silo account identity**. The extension contract and
operator documentation use that term.

## Consequences

Connected accounts of both shipped extensions now have their canonical author
identity as their silo account identity. Generic code can compare the two
without knowing which silo an extension serves. Telegram reconnect lookup,
registration ledger keys and displayed/administered account identifiers use
`telegram:private:<bot user id>`. Databases from before baseline 19 must be
recreated. Tests, fixtures, the `SiloIdentity` documentation, the extension
author guide and the operator guide move to the new value with the
implementation.

## Alternatives considered

**Keep `telegram:<bot user id>` as the account identity.** Rejected because
the same connected bot would keep two comparable keys, and generic code would
need silo-specific knowledge to relate them.

**Add a second helper that formats the bot's author identity.** Rejected
because `telegramAuthorKeys` already derives the canonical typed key for live
observation, history import and author refresh. A second formatter would let
the account identity drift from the author identity.

**Rewrite Telegram account and ledger keys in a version 18 to 19 migration.**
Rejected in favour of a clean baseline. No migration is maintained for a
pre-release identity shape, and every pre-19 database is recreated from the
same rule.

**Keep a fabricated preview identity.** Rejected because preview creation
already selects the account. Passing that account's real identity removes the
placeholder and keeps every production `SiloIdentity` a connected account.

**Accept the old `telegram:<numeric>` identity as a legacy input alias.**
Rejected because the repository keeps no compatibility aliases for
pre-release identity forms, as ADR-0039 already records for older Telegram
author identities.
