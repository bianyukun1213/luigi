# 03: configured-service

**What to build:** `luigi serve --config <path>` starts one process from a hand-written JSON configuration file and the encryption key. The file supplies `ownSites`, `publicUrl`, `dataDir`, `listen`, and `adminToken`. Invalid JSON, a missing required setting, an empty `ownSites`, or a listen address that is not a loopback address fails startup with a message naming the offending setting. Startup validates the key, takes an exclusive lock on the data directory (a second service process exits non-zero with a message saying the directory is in use; killing the first releases it), applies the schema, binds a single HTTP listener on the configured loopback address, and runs polling and delivery in that same process. The listener serves a source page at `/i/<opaqueId>` without any token, and the page's permanent URL is built from `publicUrl`. With a silo account already in the store, the running process polls it on the scheduler's cadence, records interactions, mints source pages that are then fetchable over HTTP, and attempts due deliveries. Configuration is read once; a change takes a restart.

**Blocked by:** 01 (single-user-core), 02 (credential-encryption)

**Status:** ready-for-agent

- [ ] Starting with a valid configuration starts one process that listens only on the configured loopback address.
- [ ] Invalid JSON, a missing required setting, an empty `ownSites`, and a non-loopback listen address each fail startup with a message naming the setting.
- [ ] A missing, malformed, or wrong-length encryption key fails startup naming `LUIGI_ENCRYPTION_KEY`.
- [ ] A second process on the same data directory exits non-zero with an "in use" message while the first keeps running; after the first is killed, a new process starts.
- [ ] A GET of `/i/<opaqueId>` returns the source page over the loopback listener with no token, and its URL is built from `publicUrl`.
- [ ] With an account in the store, the running service polls it, the new interaction's source page becomes fetchable over HTTP, and its target is delivered.
- [ ] HTTP serving, polling, and delivery all run in that one process.
- [ ] Editing the configuration file while the service runs changes nothing until the next restart.
- [ ] Schema migration is applied at startup, so an empty data directory becomes a usable database.
