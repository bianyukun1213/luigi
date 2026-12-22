# ADR-0026: Migrate the schema from version 14 onward

## Status

Accepted. Amends ADR-0021's fresh-data policy.

Amended by ADR-0029 (baseline 16) and ADR-0040 (baseline 19; the forward
migration entries are removed).

## Decision

Schema version 14 is the migration baseline. From this version onward, every change to the database schema must increment `SCHEMA_VERSION` and ship an explicit forward migration script from the previous version. Startup applies the pending migrations to an existing database inside a transaction before using it; an empty data directory still initializes directly at the current version. Released migrations are append-only, so a correction ships as another migration.

A database older than version 14 or newer than the running build stays refused without modification. Deleting the data directory is the recovery for pre-baseline data only. An upgrade preserves the stored accounts, credentials, interactions, source pages, targets, mappings, account blocklist entries, avatar jobs, and delivery history.

## Why

Stored pre-release data is no longer disposable. From version 14 the operator keeps real accounts and history across releases, so a schema change that requires deleting the data directory is data loss. The removed pre-baseline migration chain does not need restoring: version 14 is the existing single-user schema and becomes the starting point.
