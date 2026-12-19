# 02: Manage the blocklist from the CLI

**What to build:** Add the `blocklist add`, `blocklist remove` and `blocklist list` CLI commands on top of the running service's authenticated admin API. Accept canonical `<extensionId>:<channelKey>` scopes and author identities, support optional scope filtering for list, print deterministic readable results and confirmations, and preserve the existing admin-client behavior for config location, token, subdirectory base paths, service-unreachable errors and exit codes. Commands never edit SQLite directly; add/remove take effect in the running service immediately and survive restart.

**Blocked by:** channel-account-blocklist/01 — Channel-scoped account blocklist core and management API

**Status:** done

- [x] `blocklist add <scope> <authorIdentity>`, `blocklist remove <scope> <authorIdentity>` and `blocklist list [<scope>]` work against a running service using the canonical scope spelling.
- [x] List output is deterministic and empty-list/add/remove confirmations are clear; invalid scope/identity or API errors exit non-zero with useful messages.
- [x] CLI uses the existing admin client, token/config/base-path handling and service-not-running behavior.
- [x] End-to-end service/CLI tests prove dynamic loading without restart and persistence across service restart; no direct database writes are introduced.
- [x] Help text and deployment docs list the commands and examples.

