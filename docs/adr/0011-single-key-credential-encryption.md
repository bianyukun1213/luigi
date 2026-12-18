# ADR-0011: Credentials are encrypted with one key, without rotation

## Status

Accepted. Supersedes ADR-0006.

## Context

Silo account credentials are bearer tokens and are still encrypted at rest, so a copied database is not a credential disclosure. ADR-0006 paired that with a keyring: ciphertext carries a key version, several keys may be configured at once, and a background job re-encrypts records so a key can be retired without anyone re-authorizing.

A single user has at most a handful of accounts, all of them the operator's own. The keyring, its versions, and the rotation job are machinery in service of a fleet of users.

## Decision

Credentials are encrypted with AES-256-GCM under a single key read from one environment variable. Ciphertext does not carry a key version. There is no keyring, no second decryption-only key, and no background re-encryption.

The key is validated at startup: a missing or malformed key fails immediately with a message naming the environment variable. A stored credential that cannot be decrypted is an account-level fault: the account shows a clear "credential must be entered again" error and stops polling, while the other accounts keep working. Re-running the connect command writes a fresh credential under the current key.

## Consequences

Changing the key makes existing credentials undecryptable; the recovery is to re-enter those credentials. That is acceptable for one person's handful of accounts.

## Alternatives considered

**Plaintext in the data directory.** Rejected in this round: one encryption key is a small cost and still keeps a copied database from being a full credential disclosure.

**Keep the full versioned keyring and rotation.** Rejected as the complexity this direction change exists to remove.
